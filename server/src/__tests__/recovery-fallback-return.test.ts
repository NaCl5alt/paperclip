import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  companyMemberships,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  RECOVERY_FALLBACK_HANDOFF_EVENT_MESSAGE,
  RECOVERY_FALLBACK_RETURN_MIN_DWELL_MS,
  recoveryService,
} from "../services/recovery/service.ts";
import { RECOVERY_FALLBACK_HANDOFF_EVENT_MESSAGE as HEARTBEAT_HANDOFF_EVENT_MESSAGE } from "../services/heartbeat.ts";

const RETURN_SIGNAL_CAUSE = "recovery_fallback_return_available";
const RETURN_SIGNAL_KIND = "recovery_fallback_return_available";

// VANA-4706: the return scan re-declares the handoff run-event message locally to
// avoid a recovery→heartbeat import cycle. If the heartbeat source of truth ever
// changes, the scan would silently stop matching handoff episodes. Pin equality.
describe("recovery-fallback return signal: handoff event message", () => {
  it("stays byte-identical to the heartbeat source of truth", () => {
    expect(RECOVERY_FALLBACK_HANDOFF_EVENT_MESSAGE).toBe(HEARTBEAT_HANDOFF_EVENT_MESSAGE);
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("returnRecoveryFallbackHoldings (VANA-4706 / Path 1)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-fallback-return-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.execute("truncate table companies cascade");
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function recovery() {
    return recoveryService(db, {
      enqueueWakeup: async () => ({ id: randomUUID() } as unknown as typeof heartbeatRuns.$inferSelect),
    });
  }

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: randomUUID(),
      status: "active",
      membershipRole: "owner",
    });
    return companyId;
  }

  async function seedAgent(companyId: string, name: string, configDir: string) {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name,
      role: "engineer",
      status: "idle",
      adapterType: "claude_local",
      adapterConfig: { env: { CLAUDE_CONFIG_DIR: configDir } },
      runtimeConfig: {},
      permissions: {},
    });
    return agentId;
  }

  async function seedHeldIssue(input: {
    companyId: string;
    ownerAgentId: string;
    fallbackAgentId: string;
    status?: string;
  }) {
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: input.companyId,
      title: "Fallback-held work",
      status: input.status ?? "in_progress",
      priority: "medium",
      assigneeAgentId: input.fallbackAgentId,
      previousAssigneeAgentId: input.ownerAgentId,
    });
    return issueId;
  }

  // Record a recovery-fallback handoff episode: the run-event the failover writes,
  // whose payload `previousAssigneeAgentId` is the agent it displaced.
  async function seedHandoffEvent(input: {
    companyId: string;
    issueId: string;
    displacedAgentId: string;
    runnerAgentId: string;
    at: Date;
  }) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: input.companyId,
      agentId: input.runnerAgentId,
      status: "failed",
      finishedAt: input.at,
    });
    await db.insert(heartbeatRunEvents).values({
      companyId: input.companyId,
      runId,
      agentId: input.runnerAgentId,
      seq: 1,
      eventType: "lifecycle",
      stream: "system",
      level: "warn",
      message: RECOVERY_FALLBACK_HANDOFF_EVENT_MESSAGE,
      payload: { issueId: input.issueId, previousAssigneeAgentId: input.displacedAgentId },
      createdAt: input.at,
    });
    return runId;
  }

  async function seedRun(input: {
    companyId: string;
    agentId: string;
    status: string;
    finishedAt: Date;
    errorCode?: string | null;
    error?: string | null;
  }) {
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId: input.companyId,
      agentId: input.agentId,
      status: input.status,
      finishedAt: input.finishedAt,
      errorCode: input.errorCode ?? null,
      error: input.error ?? null,
    });
  }

  async function returnSignalsFor(companyId: string, issueId: string) {
    return db
      .select()
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.companyId, companyId),
          eq(issueRecoveryActions.sourceIssueId, issueId),
          eq(issueRecoveryActions.cause, RETURN_SIGNAL_CAUSE),
        ),
      );
  }

  async function readIssue(issueId: string) {
    return db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
  }

  // The seat recovered: a succeeded run on the original owner's account after the
  // handoff, dwell satisfied. All other guards pass by default.
  async function seedRecoveredScenario(overrides?: { dwellMs?: number }) {
    const companyId = await seedCompany();
    const ownerAgentId = await seedAgent(companyId, "Owner", "/acct/owner");
    const fallbackAgentId = await seedAgent(companyId, "Fallback", "/acct/fallback");
    const issueId = await seedHeldIssue({ companyId, ownerAgentId, fallbackAgentId });
    const dwellMs = overrides?.dwellMs ?? RECOVERY_FALLBACK_RETURN_MIN_DWELL_MS + 60 * 60 * 1000;
    const handoffAt = new Date(Date.now() - dwellMs);
    const handoffRunId = await seedHandoffEvent({
      companyId,
      issueId,
      displacedAgentId: ownerAgentId,
      runnerAgentId: ownerAgentId,
      at: handoffAt,
    });
    // Positive G2 evidence: owner's account succeeded after the handoff.
    await seedRun({
      companyId,
      agentId: ownerAgentId,
      status: "succeeded",
      finishedAt: new Date(handoffAt.getTime() + 30 * 60 * 1000),
    });
    return { companyId, ownerAgentId, fallbackAgentId, issueId, handoffRunId };
  }

  it("surfaces exactly one board-owned return signal and never mutates the issue", async () => {
    const { companyId, ownerAgentId, fallbackAgentId, issueId, handoffRunId } =
      await seedRecoveredScenario();

    const result = await recovery().returnRecoveryFallbackHoldings();
    expect(result.created).toBe(1);

    const signals = await returnSignalsFor(companyId, issueId);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({
      kind: RETURN_SIGNAL_KIND,
      status: "active",
      ownerType: "board",
      ownerAgentId: null,
      returnOwnerAgentId: ownerAgentId,
      fingerprint: handoffRunId,
    });

    // Path 1 invariant: no reassignment, no status change, original owner preserved.
    const issue = await readIssue(issueId);
    expect(issue.assigneeAgentId).toBe(fallbackAgentId);
    expect(issue.status).toBe("in_progress");
    expect(issue.previousAssigneeAgentId).toBe(ownerAgentId);
  });

  it("is idempotent across ticks (one signal per handoff episode)", async () => {
    const { companyId, issueId } = await seedRecoveredScenario();

    expect((await recovery().returnRecoveryFallbackHoldings()).created).toBe(1);
    const second = await recovery().returnRecoveryFallbackHoldings();
    expect(second.created).toBe(0);
    expect(await returnSignalsFor(companyId, issueId)).toHaveLength(1);
  });

  it("does not re-surface after the signal is resolved or rejected", async () => {
    const { companyId, issueId } = await seedRecoveredScenario();
    expect((await recovery().returnRecoveryFallbackHoldings()).created).toBe(1);

    // Board dismisses/resolves the signal.
    await db
      .update(issueRecoveryActions)
      .set({ status: "cancelled", outcome: "cancelled", resolvedAt: new Date() })
      .where(and(eq(issueRecoveryActions.sourceIssueId, issueId), eq(issueRecoveryActions.cause, RETURN_SIGNAL_CAUSE)));

    const again = await recovery().returnRecoveryFallbackHoldings();
    expect(again.created).toBe(0);
    // No new active row; the one cancelled row is all that exists for this episode.
    const signals = await returnSignalsFor(companyId, issueId);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.status).toBe("cancelled");
  });

  it("does not surface when G2 is absent (no succeeded run on the seat after the handoff)", async () => {
    const companyId = await seedCompany();
    const ownerAgentId = await seedAgent(companyId, "Owner", "/acct/owner");
    const fallbackAgentId = await seedAgent(companyId, "Fallback", "/acct/fallback");
    const issueId = await seedHeldIssue({ companyId, ownerAgentId, fallbackAgentId });
    const handoffAt = new Date(Date.now() - (RECOVERY_FALLBACK_RETURN_MIN_DWELL_MS + 60 * 60 * 1000));
    await seedHandoffEvent({
      companyId,
      issueId,
      displacedAgentId: ownerAgentId,
      runnerAgentId: ownerAgentId,
      at: handoffAt,
    });
    // Seat produced a succeeded run only BEFORE the handoff — not evidence of recovery.
    await seedRun({
      companyId,
      agentId: ownerAgentId,
      status: "succeeded",
      finishedAt: new Date(handoffAt.getTime() - 60 * 1000),
    });

    const result = await recovery().returnRecoveryFallbackHoldings();
    expect(result.created).toBe(0);
    expect(await returnSignalsFor(companyId, issueId)).toHaveLength(0);
  });

  it("does not surface immediately after the handoff (VANA-4491 dwell floor)", async () => {
    // Handoff 4 seconds ago — the exact too-eager shape the 3-minute loop had.
    const { companyId, issueId } = await seedRecoveredScenario({ dwellMs: 4_000 });

    const result = await recovery().returnRecoveryFallbackHoldings();
    expect(result.created).toBe(0);
    expect(await returnSignalsFor(companyId, issueId)).toHaveLength(0);
  });

  it("skips an issue with no recovery-fallback handoff event (guards the broad scan)", async () => {
    // `previous_assignee_agent_id` can be written by non-fallback paths too; without
    // a matching handoff event we cannot tie the issue to a fallback episode, so the
    // over-broad `issues` scan must not surface a signal.
    const companyId = await seedCompany();
    const ownerAgentId = await seedAgent(companyId, "Owner", "/acct/owner");
    const fallbackAgentId = await seedAgent(companyId, "Fallback", "/acct/fallback");
    const issueId = await seedHeldIssue({ companyId, ownerAgentId, fallbackAgentId });
    // Seat clearly "recovered", but there is NO handoff event at all.
    await seedRun({
      companyId,
      agentId: ownerAgentId,
      status: "succeeded",
      finishedAt: new Date(Date.now() - 30 * 60 * 1000),
    });

    const result = await recovery().returnRecoveryFallbackHoldings();
    expect(result.created).toBe(0);
    expect(await returnSignalsFor(companyId, issueId)).toHaveLength(0);
  });

  it("skips when the original owner is not invokable (G1)", async () => {
    const companyId = await seedCompany();
    const ownerAgentId = await seedAgent(companyId, "Owner", "/acct/owner");
    const fallbackAgentId = await seedAgent(companyId, "Fallback", "/acct/fallback");
    const issueId = await seedHeldIssue({ companyId, ownerAgentId, fallbackAgentId });
    const handoffAt = new Date(Date.now() - (RECOVERY_FALLBACK_RETURN_MIN_DWELL_MS + 60 * 60 * 1000));
    await seedHandoffEvent({ companyId, issueId, displacedAgentId: ownerAgentId, runnerAgentId: ownerAgentId, at: handoffAt });
    await seedRun({ companyId, agentId: ownerAgentId, status: "succeeded", finishedAt: new Date(handoffAt.getTime() + 30 * 60 * 1000) });
    // Original owner is paused → not invokable.
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, ownerAgentId));

    const result = await recovery().returnRecoveryFallbackHoldings();
    expect(result.created).toBe(0);
    expect(await returnSignalsFor(companyId, issueId)).toHaveLength(0);
  });

  it("skips while the fallback is actively executing the issue (G5)", async () => {
    const { companyId, fallbackAgentId, issueId } = await seedRecoveredScenario();
    // An in-flight run for this issue == active execution path.
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: fallbackAgentId,
      status: "running",
      contextSnapshot: { issueId },
    });

    const result = await recovery().returnRecoveryFallbackHoldings();
    expect(result.created).toBe(0);
    expect(await returnSignalsFor(companyId, issueId)).toHaveLength(0);
  });

  it("does not clobber an unrelated active recovery action", async () => {
    const { companyId, issueId } = await seedRecoveredScenario();
    // An unrelated active board escalation already exists for this issue.
    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: issueId,
      kind: "stranded_assigned_issue",
      status: "active",
      ownerType: "board",
      cause: "process_lost",
      fingerprint: "unrelated-fingerprint",
      nextAction: "Board operator: unrelated escalation.",
    });

    const result = await recovery().returnRecoveryFallbackHoldings();
    expect(result.created).toBe(0);
    // The return signal (distinct cause) must not have been created.
    expect(await returnSignalsFor(companyId, issueId)).toHaveLength(0);
    // The pre-existing active action must be left fully intact (not superseded,
    // re-fingerprinted, or re-owned). This is the real "no clobber" invariant —
    // the created-count alone is also backstopped by the active-source unique index.
    const all = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, issueId));
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      cause: "process_lost",
      fingerprint: "unrelated-fingerprint",
      status: "active",
    });
  });

  it("anchors the episode on the hop that displaced the original owner across multi-hop handoffs", async () => {
    const companyId = await seedCompany();
    const ownerAgentId = await seedAgent(companyId, "Owner", "/acct/owner");
    const intermediateAgentId = await seedAgent(companyId, "Intermediate", "/acct/intermediate");
    const fallbackAgentId = await seedAgent(companyId, "Fallback", "/acct/fallback");
    const issueId = await seedHeldIssue({ companyId, ownerAgentId, fallbackAgentId });
    // Earliest hop displaced the original owner; a later hop displaced an intermediate.
    const displacingAt = new Date(Date.now() - (RECOVERY_FALLBACK_RETURN_MIN_DWELL_MS + 2 * 60 * 60 * 1000));
    const displacingRunId = await seedHandoffEvent({
      companyId,
      issueId,
      displacedAgentId: ownerAgentId,
      runnerAgentId: ownerAgentId,
      at: displacingAt,
    });
    await seedHandoffEvent({
      companyId,
      issueId,
      displacedAgentId: intermediateAgentId,
      runnerAgentId: intermediateAgentId,
      at: new Date(displacingAt.getTime() + 60 * 60 * 1000),
    });
    await seedRun({ companyId, agentId: ownerAgentId, status: "succeeded", finishedAt: new Date(displacingAt.getTime() + 30 * 60 * 1000) });

    const result = await recovery().returnRecoveryFallbackHoldings();
    expect(result.created).toBe(1);
    const signals = await returnSignalsFor(companyId, issueId);
    expect(signals).toHaveLength(1);
    // Fingerprint == the owner-displacing hop's run id, not the later intermediate hop.
    expect(signals[0]!.fingerprint).toBe(displacingRunId);
    expect(signals[0]!.returnOwnerAgentId).toBe(ownerAgentId);
  });

  it("does not surface while the original owner's account is gated as credential-dead (G3)", async () => {
    const companyId = await seedCompany();
    const ownerAgentId = await seedAgent(companyId, "Owner", "/acct/owner");
    const fallbackAgentId = await seedAgent(companyId, "Fallback", "/acct/fallback");
    const issueId = await seedHeldIssue({ companyId, ownerAgentId, fallbackAgentId });
    const handoffAt = new Date(Date.now() - (RECOVERY_FALLBACK_RETURN_MIN_DWELL_MS + 2 * 60 * 60 * 1000));
    await seedHandoffEvent({
      companyId,
      issueId,
      displacedAgentId: ownerAgentId,
      runnerAgentId: ownerAgentId,
      at: handoffAt,
    });
    // G2 satisfied (succeeded well after handoff) ...
    await seedRun({
      companyId,
      agentId: ownerAgentId,
      status: "succeeded",
      finishedAt: new Date(handoffAt.getTime() + 30 * 60 * 1000),
    });
    // ... but the latest informative outcome on the account is a credential death.
    await seedRun({
      companyId,
      agentId: ownerAgentId,
      status: "failed",
      finishedAt: new Date(Date.now() - 20 * 60 * 1000),
      errorCode: "claude_auth_required",
      error: "Failed to authenticate: OAuth session expired and could not be refreshed",
    });

    const result = await recovery().returnRecoveryFallbackHoldings();
    expect(result.created).toBe(0);
    expect(await returnSignalsFor(companyId, issueId)).toHaveLength(0);
  });
});
