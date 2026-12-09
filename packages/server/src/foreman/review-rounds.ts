import { and, eq, inArray, sql } from 'drizzle-orm'
import { schema } from '@ogun/core/db'
import type { Db } from '@ogun/core/db'

const { sourceEmissions } = schema

/**
 * How many times Ogun has already reviewed each of these pull requests — the counted half
 * of the termination bound (`ReviewBudget` in `sources/change-request.ts`).
 *
 * The one place this question is answered, for the reason `recordedBranches` is the one
 * place "is this branch ours?" is answered: a second implementation of the count is a
 * second opinion about when the reviewer stops, and the one that is wrong is whichever one
 * nobody reads during an incident.
 *
 * ### Why it is a count of rows and not a column
 *
 * The obvious alternative is a `review_rounds` table, or a counter on something. Both are
 * a second record of a fact `source_emissions` already holds: a row per emitted round,
 * written *before* the cycle run is created, under a unique index that is the claim. A
 * counter beside it is a number that can disagree with the rows, and the failure of
 * disagreement here is either a reviewer that stops early for no visible reason or one
 * that never stops.
 *
 * It also means the bound needs no migration and no new state to go wrong.
 *
 * The escape hatch is deliberately *not* `ogun reconsider`, which refuses a change-request
 * row for exactly this reason: it releases a claim by stamping `forgotten_at`, this count
 * does not read that column, and a reviewer's budget is a termination bound rather than a
 * judgement somebody disagrees with. Lifting it is still a hand-written delete, which is
 * the right amount of friction for the one knob that decides when the reviewer stops.
 *
 * ### What the `where` is made of, clause by clause
 *
 * `projectId` scopes it, because `source_emissions` is keyed on `(project, external id)`
 * and a review round belongs to the project whose reviewer spent it.
 *
 * `externalKey in (…)` is `owner/repo#473` — **the pull request, not the branch and not
 * the commit**. That is what makes the bound survive a force-push: a push moves the head
 * sha and can move the branch, and neither is in this query. A closed-and-reopened pull
 * request keeps its number and therefore its spent budget; a genuinely new pull request
 * has a new number and a fresh one.
 *
 * `intent = 'review'` separates the two things that write rows with this same
 * `externalKey`. A revise-mode source emits for the same pull request under the same
 * handle, and counting those would make the reviewer go quiet because somebody asked for a
 * revision — two bounds entangled, which is the conflation this whole feature is built to
 * avoid. Rows written before the key existed have no `intent` and are therefore revisions,
 * which is what they are.
 *
 * Deliberately **not** scoped to the source. The ledger's identity is `(project, external
 * id)` precisely so that "renaming or deleting a source in config.yaml does not re-emit
 * its whole backlog", and a budget scoped to `source_name` would reset on the day somebody
 * tidies their yaml — the same hole in a smaller hat.
 *
 * `outcome = 'emitted'` leaves out the rows where `startCycleRun` threw, which means no
 * agent ever ran. Charging for those would let one unparseable cycle definition silently
 * consume a pull request's whole budget, and they cannot spin: that round's key is already
 * claimed. A round that started and then *crashed* does count — see `ReviewBudget` for why
 * that direction is the honest one.
 *
 * One query for the whole poll, like `recordedBranches`, so every pull request in one poll
 * is counted against the same snapshot. Fifty round trips would let a row land halfway
 * down and give a poll whose decisions disagree about the same number.
 *
 * Returns only the pull requests that have a count. A caller holds the list it asked
 * about, so the zeroes are its own input and need not be sent back to it.
 */
export async function reviewRoundsSpent(
  db: Db,
  input: {
    projectId: string
    /** `owner/repo#473`, as `requestLabel` spells it. */
    pullRequests: string[]
  },
): Promise<Map<string, number>> {
  if (input.pullRequests.length === 0) return new Map()

  const rows = await db
    .select({
      pullRequest: sourceEmissions.externalKey,
      /**
       * `count(*)` as text, which is what postgres returns for `bigint` and what the
       * driver hands back. Parsed below rather than cast in SQL, because a cast to `int`
       * would be a silent lie at 2^31 and `Number` on a string that long is at least
       * visibly wrong.
       */
      rounds: sql<string>`count(*)`,
    })
    .from(sourceEmissions)
    .where(
      and(
        eq(sourceEmissions.projectId, input.projectId),
        inArray(sourceEmissions.externalKey, input.pullRequests),
        eq(sourceEmissions.outcome, 'emitted'),
        sql`${sourceEmissions.changeRequest} ->> 'intent' = 'review'`,
      ),
    )
    .groupBy(sourceEmissions.externalKey)

  return new Map(rows.map((r) => [r.pullRequest, Number(r.rounds)]))
}
