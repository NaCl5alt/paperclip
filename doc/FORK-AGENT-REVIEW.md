# Fork agent review guide (NaCl5alt/paperclip)

Fork-local. It adds to `AGENTS.md`; it does not replace any upstream rule (PR template, Definition of Done, verification commands still apply).
Origin: perspectives distilled from a 86-commit AI-driven Android project (2026-11) where an implementer agent and separate reviewer agents looped until the reviewer reported no blocking findings.

## Roles
- **Implementer**: makes the smallest change that meets the issue's completion conditions. One issue = one branch = one PR. Tests go in the same PR. Decisions that are not obvious go in the plan/PR text with the source they rest on.
- **Reviewer**: a *different* agent, read-only. Reviews the diff against the perspectives below, and lists findings one per line as `blocking` or `non-blocking`.
- **Human**: checks the result, then pushes and opens the PR. Agents never push.

## Loop
1. The issue states completion conditions and scope. Do not add scope the issue did not ask for.
2. Implementer implements and runs the smallest relevant verification (`AGENTS.md` section 7).
3. Reviewer reviews the diff with the perspectives below.
4. Implementer answers every finding by name: `fixed` / `withdrawn as false positive` / `declined (reason)`. Fix at the commit where the problem originated, then restack.
5. The *same* reviewer re-reviews the diff and judges each earlier finding by name. Repeat until there are zero `blocking` findings.
6. Evidence is attached with the commit it was taken at (build, tests, lint, secret scan). Evidence and the PR draft are reviewed too.
7. Hand off to the human. In the PR body write "no blocking findings in the final review round" and what was cross-checked; do not write a review-round count (it cannot be verified).

## Review perspectives
General (apply to every change):
1. Every copied value has one source of truth; if there is no sync mechanism, do not copy it.
2. Before removing or disabling something, the official docs or the code that owns it were read. If nothing exists, the text says "none found" and where it looked.
3. For something broken, the correct form was considered before deleting it.
4. Plans, issue text, README and PR body agree with the implementation down to numbers, names and state. Fix at the originating commit.
5. Evidence summaries agree with the log files they point to.
6. "Remaining problems" in a plan were carried into follow-up issues.
7. After a rebase or restack, every branch tip was recounted.
8. After a bulk replace, the diff was read (bulk replace can rewrite recorded measurements).
9. The change does not touch files owned by another in-flight issue or worktree.
10. Nothing refers to something that does not exist at that commit (a later file, a migration added later).
11. Within one document, status and remaining problems do not contradict each other.
12. Before writing "none" / "not found", the places that were searched are written down.
13. Counts carry a unit, the time measured and the commit measured against.
14. A check was shown to fail on a deliberately bad input (a check that always passes proves nothing; a count of 0 where 0 is implausible is suspect).
15. No secret value appears in evidence, issue comments, PR text or internal IDs.

Paperclip-specific:
- P1. DB changes: `pnpm db:generate` was run; migration files, the journal and exports are consistent; migrations apply in order on a copy of production data before anything is deployed (a missing migration once caused a startup refusal in production).
- P2. Company scoping and the control-plane invariants in `AGENTS.md` section 5 still hold; contracts are synced across db / shared / server / ui.
- P3. Production is never edited or restarted from an implement or review issue. `prod/` is read-only for these issues.
- P4. `pnpm-lock.yaml` is not edited in a PR (CI owns it).
- P5. The PR description follows `.github/PULL_REQUEST_TEMPLATE.md`, including Model Used.

## Mistakes to suspect first (AI-typical)
- Writing "none found" without looking; a fix that introduces the next error; a bulk replace that corrupts records; describing an earlier commit with later knowledge.
- A check that errors every time yet reports "0 findings"; a derived count that is silently 0.
- Using a measurement from a different path or version as evidence; reading a wait as a failure (read the tool's help first); stating a guess as a measurement (mark estimates "estimate").
- Overstating: prefer claims that can be counted.

## What the human stops
- Whether the cited source really supports the decision.
- Whether anything leaves a trace outside this repo (references to other people's issues or repos).
- Whether the change does something nobody asked for.
