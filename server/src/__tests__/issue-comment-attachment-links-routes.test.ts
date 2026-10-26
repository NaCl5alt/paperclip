import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  assets,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueAttachments,
  issueComments,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

vi.hoisted(() => {
  process.env.PAPERCLIP_HOME = "/tmp/paperclip-test-home";
  process.env.PAPERCLIP_INSTANCE_ID = "vitest";
  process.env.PAPERCLIP_LOG_DIR = "/tmp/paperclip-test-home/logs";
  process.env.PAPERCLIP_IN_WORKTREE = "false";
});

vi.mock("../services/issue-assignment-wakeup.js", () => ({
  queueIssueAssignmentWakeup: vi.fn(),
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;

async function createApp(db: Db, actor: Express.Request["actor"]) {
  const { issueRoutes } = await import("../routes/issues.js");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", issueRoutes(db, {} as never));
  app.use((error: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.status ?? 500).json({ error: error.message ?? "Internal server error" });
  });
  return app;
}

describeEmbeddedPostgres("agent comments with attachment links", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-comment-attachment-links-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issueAttachments);
    await db.delete(assets);
    await db.delete(issueComments);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(companyMemberships);
    await db.delete(agents);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => tempDb?.cleanup());

  async function seed() {
    const company = await db.insert(companies).values({
      name: "Attachment Link Company",
      issuePrefix: `AL${randomUUID().replaceAll("-", "").slice(0, 6).toUpperCase()}`,
    }).returning().then((rows) => rows[0]!);
    const [actorAgent, targetAgent] = await db.insert(agents).values(["Actor", "Target"].map((name) => ({
      companyId: company.id,
      name,
      role: "engineer",
      status: "active" as const,
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
    }))).returning();
    const responsibleUserId = `responsible-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values({
      id: responsibleUserId,
      name: "Responsible User",
      email: `${responsibleUserId}@example.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId: company.id,
      principalType: "user",
      principalId: responsibleUserId,
      status: "active",
      membershipRole: "member",
    });
    const [sourceIssue, issue] = await db.insert(issues).values([
      {
        companyId: company.id,
        identifier: `${company.issuePrefix}-1`,
        title: "Source issue",
        status: "in_progress" as const,
        priority: "medium" as const,
        assigneeAgentId: actorAgent!.id,
      },
      {
        companyId: company.id,
        identifier: `${company.issuePrefix}-2`,
        title: "Target issue",
        status: "done" as const,
        priority: "medium" as const,
        assigneeAgentId: targetAgent!.id,
      },
    ]).returning();
    const run = await db.insert(heartbeatRuns).values({
      companyId: company.id,
      agentId: actorAgent!.id,
      status: "running",
      responsibleUserId,
      contextSnapshot: { issueId: sourceIssue!.id },
    }).returning().then((rows) => rows[0]!);
    const asset = await db.insert(assets).values({
      companyId: company.id,
      provider: "local_disk",
      objectKey: `issues/${issue!.id}/flow_before.png`,
      contentType: "image/png",
      byteSize: 4,
      sha256: `sha256-${randomUUID()}`,
      originalFilename: "flow_before.png",
      createdByAgentId: actorAgent!.id,
    }).returning().then((rows) => rows[0]!);
    const attachment = await db.insert(issueAttachments).values({
      companyId: company.id,
      issueId: issue!.id,
      assetId: asset.id,
    }).returning().then((rows) => rows[0]!);

    const actor: Express.Request["actor"] = {
      type: "agent",
      agentId: actorAgent!.id,
      companyId: company.id,
      runId: run.id,
      onBehalfOfUserId: responsibleUserId,
      onBehalfOfMemberships: [{ companyId: company.id, membershipRole: "member", status: "active" }],
      source: "agent_jwt",
    };
    return { issue: issue!, attachment, actor };
  }

  it("rejects the links a zsh `set -- $IDS` expansion produces and stores nothing", async () => {
    const fixture = await seed();
    const ids = `${fixture.attachment.id} ${randomUUID()}`;
    const response = await request(await createApp(db, fixture.actor))
      .post(`/api/issues/${fixture.issue.id}/comments`)
      .send({ body: `![Before](/api/attachments/ ${ids}/content)\n\n![After](/api/attachments//content)` });

    expect(response.status, JSON.stringify(response.body)).toBe(422);
    expect(response.body.code).toBe("comment_attachment_link_invalid");
    expect(response.body.details.brokenLinks).toEqual([
      { link: `/api/attachments/ ${ids}/content`, reason: "malformed" },
      { link: "/api/attachments//content", reason: "malformed" },
    ]);
    expect(await db.select().from(issueComments)).toHaveLength(0);
  }, 30_000);

  it("rejects a well-formed link to an attachment that does not exist", async () => {
    const fixture = await seed();
    const unknownId = randomUUID();
    const response = await request(await createApp(db, fixture.actor))
      .post(`/api/issues/${fixture.issue.id}/comments`)
      .send({ body: `![After](/api/attachments/${unknownId}/content)` });

    expect(response.status, JSON.stringify(response.body)).toBe(422);
    expect(response.body.details.brokenLinks).toEqual([
      { link: `/api/attachments/${unknownId}/content`, reason: "not_found" },
    ]);
    expect(await db.select().from(issueComments)).toHaveLength(0);
  }, 30_000);

  it("posts a comment whose image links resolve", async () => {
    const fixture = await seed();
    const body = `![Before](/api/attachments/${fixture.attachment.id}/content)`;
    const response = await request(await createApp(db, fixture.actor))
      .post(`/api/issues/${fixture.issue.id}/comments`)
      .send({ body });

    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(response.body.body).toBe(body);
  }, 30_000);

  it("rejects an issue PATCH whose comment has a broken link without applying the update", async () => {
    const fixture = await seed();
    const response = await request(await createApp(db, fixture.actor))
      .patch(`/api/issues/${fixture.issue.id}`)
      .send({ priority: "high", comment: "![After](/api/attachments//content)" });

    expect(response.status, JSON.stringify(response.body)).toBe(422);
    const stored = await db.select().from(issues).where(eq(issues.id, fixture.issue.id)).then((rows) => rows[0]!);
    expect(stored.priority).toBe("medium");
    expect(await db.select().from(issueComments)).toHaveLength(0);
  }, 30_000);
});
