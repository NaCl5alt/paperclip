import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { accessRoutes } from "../routes/access.js";
import { errorHandler } from "../middleware/index.js";

const accessServiceMock = vi.hoisted(() => ({
  isInstanceAdmin: vi.fn(),
  canUser: vi.fn(),
  hasPermission: vi.fn(),
  ensureMembership: vi.fn(),
  setPrincipalGrants: vi.fn(),
}));
const agentCreateMock = vi.hoisted(() => vi.fn());

vi.mock("../services/index.js", () => ({
  accessService: () => accessServiceMock,
  agentService: () => ({
    getById: vi.fn(),
    list: vi.fn(async () => []),
    create: agentCreateMock,
  }),
  boardAuthService: () => ({
    createChallenge: vi.fn(),
    resolveBoardAccess: vi.fn(),
    assertCurrentBoardKey: vi.fn(),
    revokeBoardApiKey: vi.fn(),
  }),
  deduplicateAgentName: vi.fn(),
  logActivity: vi.fn(),
  notifyHireApproved: vi.fn(),
}));

// Every select resolves to no rows: an agent actor must be refused before any
// join request lookup, and a board actor reaches the lookup and gets 404.
const db = {
  select() {
    return { from: () => ({ where: () => Promise.resolve([]) }) };
  },
};

function createApp(actor: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use(
    "/api",
    accessRoutes(db as any, {
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      bindHost: "127.0.0.1",
      allowedHostnames: [],
    }),
  );
  app.use(errorHandler);
  return app;
}

describe("join request approval actor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    accessServiceMock.canUser.mockResolvedValue(true);
    accessServiceMock.hasPermission.mockResolvedValue(true);
  });

  it("rejects an agent actor with 403 even when it holds joins:approve", async () => {
    const app = createApp({
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
      source: "agent_key",
    });
    const res = await request(app).post("/api/companies/company-1/join-requests/jr-1/approve").send({});
    expect(res.status).toBe(403);
    expect(res.body.error).toContain("Only board users");
    expect(agentCreateMock).not.toHaveBeenCalled();
  });

  it("lets a board actor past the actor guard", async () => {
    const app = createApp({
      type: "board",
      source: "session",
      userId: "user-1",
      companyIds: ["company-1"],
      memberships: [{ companyId: "company-1", membershipRole: "owner", status: "active" }],
    });
    const res = await request(app).post("/api/companies/company-1/join-requests/jr-1/approve").send({});
    expect(res.status).toBe(404);
  });
});
