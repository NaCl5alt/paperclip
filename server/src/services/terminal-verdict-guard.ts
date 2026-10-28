/**
 * Terminal-verdict guard.
 *
 * A run that finishes a `done` issue releases its execution checkout, because checkout is a
 * liveness lock. A *later* run of the same agent can therefore resume that issue and post a fresh
 * terminal verdict without ever having seen the verdict its own earlier run left behind — no 409,
 * no authz failure, and (when the later run was woken for a *different* issue) no inlined thread
 * context either. That is how a review issue's blocking findings get silently overwritten.
 *
 * The guard closes the window at the write path: an agent resuming a `done` issue that already
 * carries comments from its own previous run must name that run's comments in
 * `supersedesCommentIds`. Until it does, the request is rejected and the rejection payload inlines
 * those comments, so the acknowledgement cannot be produced without receiving their text.
 */

export const TERMINAL_VERDICT_GUARD_ERROR_CODE = "resume_requires_prior_comment_supersede";

/** Max number of prior comments inlined into the rejection payload. */
export const TERMINAL_VERDICT_GUARD_MAX_INLINED = 5;
/** Max characters of each inlined comment body. */
export const TERMINAL_VERDICT_GUARD_EXCERPT_CHARS = 4000;

export type PriorSelfComment = {
  id: string;
  createdAt: Date | string;
  createdByRunId: string | null;
  body: string;
};

export type InlinedPriorComment = {
  commentId: string;
  createdAt: string;
  createdByRunId: string | null;
  excerpt: string;
  truncated: boolean;
};

export type TerminalVerdictGuardDecision =
  | { allowed: true; acknowledgedCommentIds: string[] }
  | {
      allowed: false;
      unacknowledgedCommentIds: string[];
      requiredCommentIds: string[];
      inlinedComments: InlinedPriorComment[];
    };

export function isTerminalVerdictGuardedStatus(status: string | null | undefined) {
  // `cancelled` is rejected outright by the restore-flow gate before this guard runs, so `done` is
  // the only closed status a resume can reach.
  return status === "done";
}

export function excerptPriorComment(comment: PriorSelfComment): InlinedPriorComment {
  const body = comment.body ?? "";
  const truncated = body.length > TERMINAL_VERDICT_GUARD_EXCERPT_CHARS;
  return {
    commentId: comment.id,
    createdAt: new Date(comment.createdAt).toISOString(),
    createdByRunId: comment.createdByRunId,
    excerpt: truncated ? body.slice(0, TERMINAL_VERDICT_GUARD_EXCERPT_CHARS) : body,
    truncated,
  };
}

/**
 * Comments the resuming agent must acknowledge: everything the newest *other* run left on the
 * issue. Comments written by the acting run are already in its own context, and anything older than
 * the newest other run was already superseded by that run.
 *
 * `selfComments` must be newest-first.
 */
export function selectRequiredAcknowledgements(
  selfComments: PriorSelfComment[],
  actorRunId: string | null,
): PriorSelfComment[] {
  const priorComments = actorRunId
    ? selfComments.filter((comment) => comment.createdByRunId !== actorRunId)
    : selfComments;
  const newest = priorComments[0];
  if (!newest) return [];
  if (!newest.createdByRunId) return [newest];
  return priorComments.filter((comment) => comment.createdByRunId === newest.createdByRunId);
}

export function evaluateTerminalVerdictGuard(input: {
  issueStatus: string | null | undefined;
  actorType: "agent" | "user";
  actorRunId: string | null;
  selfComments: PriorSelfComment[];
  supersedesCommentIds: string[] | null | undefined;
}): TerminalVerdictGuardDecision {
  const allowedWithNothing = { allowed: true as const, acknowledgedCommentIds: [] };
  if (input.actorType !== "agent") return allowedWithNothing;
  if (!isTerminalVerdictGuardedStatus(input.issueStatus)) return allowedWithNothing;

  const required = selectRequiredAcknowledgements(input.selfComments, input.actorRunId);
  if (required.length === 0) return allowedWithNothing;

  const acknowledged = new Set((input.supersedesCommentIds ?? []).filter((id) => !!id));
  const unacknowledged = required.filter((comment) => !acknowledged.has(comment.id));
  if (unacknowledged.length === 0) {
    return { allowed: true, acknowledgedCommentIds: required.map((comment) => comment.id) };
  }

  return {
    allowed: false,
    unacknowledgedCommentIds: unacknowledged.map((comment) => comment.id),
    requiredCommentIds: required.map((comment) => comment.id),
    inlinedComments: unacknowledged
      .slice(0, TERMINAL_VERDICT_GUARD_MAX_INLINED)
      .map(excerptPriorComment),
  };
}
