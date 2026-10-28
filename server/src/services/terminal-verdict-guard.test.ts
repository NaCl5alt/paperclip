import { describe, expect, it } from "vitest";

import {
  TERMINAL_VERDICT_GUARD_EXCERPT_CHARS,
  TERMINAL_VERDICT_GUARD_MAX_INLINED,
  evaluateTerminalVerdictGuard,
  isTerminalVerdictGuardedStatus,
  selectRequiredAcknowledgements,
  type PriorSelfComment,
} from "./terminal-verdict-guard.js";

function comment(
  id: string,
  createdByRunId: string | null,
  minutesAgo: number,
  body = `body of ${id}`,
): PriorSelfComment {
  return {
    id,
    createdByRunId,
    createdAt: new Date(Date.UTC(2026, 7, 9, 1, 0, 0) - minutesAgo * 60_000),
    body,
  };
}

// Newest-first, as the route query orders them.
const RUN1_VERDICT = comment("c-b1", "run-1", 10, "B1 blocking: sweeper terminal condition is wrong");
const RUN1_NOTE = comment("c-note", "run-1", 12, "scope note");
const RUN0_OLD = comment("c-old", "run-0", 60, "first pass review");

describe("isTerminalVerdictGuardedStatus", () => {
  it("guards done only", () => {
    expect(isTerminalVerdictGuardedStatus("done")).toBe(true);
    // cancelled is already rejected by the restore-flow gate before the guard runs.
    expect(isTerminalVerdictGuardedStatus("cancelled")).toBe(false);
    for (const status of ["todo", "in_progress", "in_review", "blocked", null, undefined]) {
      expect(isTerminalVerdictGuardedStatus(status)).toBe(false);
    }
  });
});

describe("selectRequiredAcknowledgements", () => {
  it("requires every comment from the newest other run and nothing older", () => {
    const required = selectRequiredAcknowledgements([RUN1_VERDICT, RUN1_NOTE, RUN0_OLD], "run-2");
    expect(required.map((c) => c.id)).toEqual(["c-b1", "c-note"]);
  });

  it("ignores comments the acting run wrote itself", () => {
    const mine = comment("c-mine", "run-2", 1);
    const required = selectRequiredAcknowledgements([mine, RUN1_VERDICT, RUN1_NOTE], "run-2");
    expect(required.map((c) => c.id)).toEqual(["c-b1", "c-note"]);
  });

  it("requires nothing when the acting run authored everything", () => {
    expect(selectRequiredAcknowledgements([comment("c-mine", "run-2", 1)], "run-2")).toEqual([]);
  });

  it("requires only the newest comment when the newest has no run attribution", () => {
    const orphan = comment("c-orphan", null, 5);
    const required = selectRequiredAcknowledgements([orphan, RUN1_VERDICT], "run-2");
    expect(required.map((c) => c.id)).toEqual(["c-orphan"]);
  });

  it("treats every prior comment as another run's when the actor has no run id", () => {
    const required = selectRequiredAcknowledgements([RUN1_VERDICT, RUN1_NOTE], null);
    expect(required.map((c) => c.id)).toEqual(["c-b1", "c-note"]);
  });
});

describe("evaluateTerminalVerdictGuard", () => {
  const base = {
    issueStatus: "done",
    actorType: "agent" as const,
    actorRunId: "run-2",
    selfComments: [RUN1_VERDICT, RUN1_NOTE, RUN0_OLD],
  };

  it("blocks an unacknowledged resume and inlines the prior verdict", () => {
    const decision = evaluateTerminalVerdictGuard({ ...base, supersedesCommentIds: undefined });
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    expect(decision.requiredCommentIds).toEqual(["c-b1", "c-note"]);
    expect(decision.unacknowledgedCommentIds).toEqual(["c-b1", "c-note"]);
    expect(decision.inlinedComments[0]).toMatchObject({
      commentId: "c-b1",
      createdByRunId: "run-1",
      excerpt: "B1 blocking: sweeper terminal condition is wrong",
      truncated: false,
    });
  });

  it("blocks a partial acknowledgement", () => {
    const decision = evaluateTerminalVerdictGuard({ ...base, supersedesCommentIds: ["c-b1"] });
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    expect(decision.unacknowledgedCommentIds).toEqual(["c-note"]);
  });

  it("allows a full acknowledgement and reports what was superseded", () => {
    const decision = evaluateTerminalVerdictGuard({
      ...base,
      supersedesCommentIds: ["c-b1", "c-note"],
    });
    expect(decision.allowed).toBe(true);
    if (!decision.allowed) return;
    expect(decision.acknowledgedCommentIds).toEqual(["c-b1", "c-note"]);
  });

  it("ignores acknowledgements of comments that are not required", () => {
    const decision = evaluateTerminalVerdictGuard({ ...base, supersedesCommentIds: ["c-old"] });
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    expect(decision.unacknowledgedCommentIds).toEqual(["c-b1", "c-note"]);
  });

  it("does not guard human actors", () => {
    const decision = evaluateTerminalVerdictGuard({
      ...base,
      actorType: "user",
      supersedesCommentIds: undefined,
    });
    expect(decision.allowed).toBe(true);
  });

  it("does not guard open issues", () => {
    for (const issueStatus of ["todo", "in_progress", "in_review", "blocked"]) {
      const decision = evaluateTerminalVerdictGuard({
        ...base,
        issueStatus,
        supersedesCommentIds: undefined,
      });
      expect(decision.allowed).toBe(true);
    }
  });

  it("does not guard a first resume with no prior comments", () => {
    const decision = evaluateTerminalVerdictGuard({
      ...base,
      selfComments: [],
      supersedesCommentIds: undefined,
    });
    expect(decision.allowed).toBe(true);
  });

  it("caps and marks inlined excerpts", () => {
    const long = "x".repeat(TERMINAL_VERDICT_GUARD_EXCERPT_CHARS + 10);
    const many = Array.from({ length: TERMINAL_VERDICT_GUARD_MAX_INLINED + 2 }, (_, index) =>
      comment(`c-${index}`, "run-1", index, long),
    );
    const decision = evaluateTerminalVerdictGuard({
      ...base,
      selfComments: many,
      supersedesCommentIds: undefined,
    });
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    expect(decision.requiredCommentIds).toHaveLength(TERMINAL_VERDICT_GUARD_MAX_INLINED + 2);
    expect(decision.inlinedComments).toHaveLength(TERMINAL_VERDICT_GUARD_MAX_INLINED);
    expect(decision.inlinedComments[0]?.truncated).toBe(true);
    expect(decision.inlinedComments[0]?.excerpt).toHaveLength(TERMINAL_VERDICT_GUARD_EXCERPT_CHARS);
  });
});
