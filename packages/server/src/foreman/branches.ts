import { and, eq, inArray } from 'drizzle-orm'
import { schema } from '@ogun/core/db'
import type { Db } from '@ogun/core/db'

const { changes, jobs, runs } = schema

/**
 * Which of these branches Ogun recorded publishing, for this project.
 *
 * The one place the question "is this branch ours?" is answered, and it is answered the
 * only way that cannot be faked from outside: by reading what the publisher wrote down.
 * `changes.branch` is filled by `POST /api/runs/:id/published` after a push succeeded
 * (ADR-0005) and by nothing else, so a row here means this project's runner put that
 * branch on a remote. A person who names a branch `ogun/looks-real` produces no row.
 *
 * ### Why both callers come here rather than each writing the join
 *
 * Two decisions used to be made by `startsWith('ogun/')` and now need this: the revision
 * source filter (`pollGithub`, which is in-process and calls this directly) and the open
 * pull request cap (`publishPatch`, which is on a runner holding the credential and
 * reaches it over `POST /api/runs/:id/branches`). They must not drift: a cap that counts
 * a branch the revision filter will not touch, or the reverse, is two different opinions
 * about which pull requests are Ogun's, and the one that is wrong is whichever one nobody
 * reads during an incident.
 *
 * ### The join, and the column that is not in it
 *
 * `changes` → `runs` → `jobs`, scoped on `jobs.project_id`. The scope is the load-bearing
 * part: without it, a branch recorded by *any* project on this control plane would admit
 * a revision on *this* project's repository, which is a smaller hole than a branch name
 * but is still a hole. `projects` is not joined because `jobs.project_id` is the same
 * value one table earlier — reaching the row only to confirm its own id exists costs a
 * join for nothing.
 *
 * Returned as a `Set` of the branches that matched, not as a count and not as a map of
 * every branch to a boolean. A count cannot answer the revision filter's question, which
 * is about one named branch; and the caller already holds the list it asked about, so the
 * negatives are its own input and need not be sent back to it.
 *
 * `branches` empty short-circuits: `inArray` with an empty list is a `where false` in
 * drizzle, which is correct, but a round trip to learn nothing is still a round trip, and
 * both callers have a legitimate empty case (a repository with no open pull requests).
 */
export async function recordedBranches(
  db: Db,
  input: { projectId: string; branches: string[] },
): Promise<Set<string>> {
  if (input.branches.length === 0) return new Set()

  const rows = await db
    .selectDistinct({ branch: changes.branch })
    .from(changes)
    .innerJoin(runs, eq(runs.id, changes.runId))
    .innerJoin(jobs, eq(jobs.id, runs.jobId))
    .where(
      and(eq(jobs.projectId, input.projectId), inArray(changes.branch, input.branches)),
    )

  /**
   * `changes.branch` is nullable — a row exists for every run that produced a patch,
   * published or not (§4.4) — so the null case is filtered rather than asserted away.
   * `inArray` already excludes nulls in SQL; this is the type system being told so.
   */
  return new Set(rows.map((r) => r.branch).filter((b): b is string => b !== null))
}
