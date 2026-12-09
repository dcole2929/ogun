import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { schema } from '@ogun/core/db'
import type { Database } from '@ogun/core/db'
import { isTerminal, type JobState } from '@ogun/core'

const { changes, cycleRuns, jobs, runs, sourceEmissions, sources } = schema

/**
 * Let the factory look at a ticket again — the one way out of the emission ledger.
 *
 * ### The gap this fills
 *
 * `source_emissions` is unique on `(project, external id)` and the insert is the claim, so
 * a ticket is emitted at most once ever (see `emit` in sources.ts, which argues the case).
 * Nothing about that is wrong: a five-minute poll against a ticket Ogun writes nothing back
 * to would otherwise re-dispatch every open card forever.
 *
 * What the ledger had no answer for is a claim spent on nothing. On the machine this was
 * written against, of thirty-three tickets emitted in one day, six had their scope job
 * refused at admission and three had it crash — nine tickets that never received a
 * judgement and could never receive one, because the row saying they had been dealt with
 * outlived every attempt to deal with them. Thirteen more were declined by an evaluator
 * whose skill, severity threshold and write-back behaviour have all since changed; the
 * ledger cannot tell that the "no" it is enforcing was given by a worker that no longer
 * exists in that form.
 *
 * ### Why this is not `ogun rerun`, and cannot be folded into it
 *
 * `rerun` moves one *job* back to `queued` inside the cycle run it was created in, with
 * the prompt and the ticket it was created with, and deliberately writes nothing to this
 * ledger — "one ticket, one emission, one cycle run". It is the remedy for a run that
 * failed: a missing image, a lapsed token, a machine that went away.
 *
 * This is the remedy for the opposite shape — there is nothing to repeat. A claim that
 * failed has no cycle run at all; a scope job refused at admission has no run to re-queue;
 * a decline is a finished, successful cycle whose answer somebody now disagrees with.
 * Re-queueing a declined evaluator inside the old cycle run would also be wrong on its own
 * terms: the cycle was graded `declined`, the nodes behind it were never created from the
 * current definition, and the ticket's own text has since moved on. So this releases the
 * claim and lets the ordinary machinery do the ordinary thing — the next poll reads Linear
 * live, applies the current filter, and emits a fresh cycle run from the current cycle.
 *
 * ### Why the claim is released rather than deleted
 *
 * `forgotten_at` is stamped; the row stays. A delete would take the only link between a
 * cycle run and the ticket it was about with it, and that link is read by the Runs page and
 * by the claim route. The thing being withdrawn is a judgement — "this ticket is spent" —
 * not the evidence that it was emitted, what it cost, and what came of it. See the schema
 * note on the column and the partial unique index that makes it possible.
 *
 * ### Why it is not a retry loop
 *
 * The same structural argument `rerun.ts` makes, and it holds here for the same reasons:
 * nothing in this process calls it. The poller does not, the scheduler does not, the
 * sweeps do not. Its only callers are an admin-scoped HTTP route and the CLI command that
 * posts to it, there is no cadence and nowhere to put one, and a dry run is what you get
 * unless you ask for the write. A thing that retries has a schedule; this has an operator.
 */

/**
 * What became of one emission — the sentence a person needs before deciding to spend money
 * on it again.
 *
 * Derived from the jobs and runs under the cycle run rather than stored, for the reason
 * `cycle_runs.state` is derived: a column recording "this emission came to nothing" would
 * be a second answer able to disagree with the runs beside it. The six values are kept
 * apart because the decision differs for each — three of them are the class worth
 * re-queueing in bulk, two are refusals, and one is work that was done and is cheaper to
 * repair with `ogun rerun` than to pay for twice.
 */
export type EmissionFate =
  /** The claim was kept and `startCycleRun` threw: no cycle run, no job, no agent. */
  | 'claim-failed'
  /** A cycle run exists and produced no run at all — admission refused every node. */
  | 'never-started'
  /** Runs exist and not one of them judged anything: every outcome was `error` or `skipped`. */
  | 'crashed'
  /** A worker ran, the gate passed, and its answer was no (§4.13). */
  | 'declined'
  /** Something judged it: approved, dispatched, gate-rejected or unproved. */
  | 'answered'
  /** Still going — a cycle run that is running, or a job that has not finished. */
  | 'in-flight'

/** The three fates nothing ever judged, which is the class a changed skill is about. */
const UNJUDGED: readonly EmissionFate[] = ['claim-failed', 'never-started', 'crashed']

/**
 * An outcome that means the ticket got an answer, whatever the answer was.
 *
 * `skipped` and `error` are deliberately out: admission refusing a job and a harness
 * crashing are the two ways money is spent and nothing is learned. `unproved` is
 * deliberately *in*, because a patch exists and was not judged — that run's remedy is
 * `ogun rerun`, which publishes the work that is already there rather than paying an agent
 * to produce it a second time.
 */
const JUDGED = ['approved', 'changes-requested', 'unproved', 'dispatched', 'declined'] as const

/** How a caller says which emissions it means. Never "all of them": there is no such word. */
export type EmissionSelection =
  /** These exact tickets, by the human key (`ENG-123`), matched case-insensitively. */
  | { kind: 'tickets'; tickets: string[] }
  /**
   * A class, and the dangerous half of this command. `unjudged` is every emission nothing
   * ever judged; `declined` is every one a worker judged and refused — the selection to
   * make after a skill or a threshold changes, and the one that can queue a night's work
   * in one keystroke, which is why `apply` is opt-in.
   */
  | { kind: 'class'; fate: 'unjudged' | 'declined' }

/** Whether a claim may be released, and the sentence to show when it may not. */
export type ForgetVerdict = { allowed: true } | { allowed: false; reason: string }

export type EmissionCandidate = {
  id: string
  externalKey: string
  externalId: string
  sourceName: string
  emittedAt: string
  fate: EmissionFate
  /** The one-line account of what happened, built from the jobs and runs under it. */
  story: string
  cycleRunId: string | null
  cycleState: string | null
  /** Every run under this emission, in the order they started. */
  runs: Array<{ nodeKey: string; workerName: string; outcome: string | null; costCents: number | null }>
  /** What the attempt cost, in cents, or null when no run recorded a cost. */
  spentCents: number | null
  /** The pull request or branch this emission produced, which is the hard refusal. */
  publishedAs: string | null
  /** Set once this emission has been released; a second release is refused, not re-stamped. */
  forgottenAt: string | null
  /**
   * Whether a poll will actually look again, and why not.
   *
   * Releasing the claim is necessary and not sufficient: the ticket also has to still pass
   * a live source's filter. A source that is disabled, or gone from config.yaml, means the
   * claim is released into a silence — worth saying *before* somebody waits a day for a
   * ticket to come back.
   */
  willBePolled: { source: string; pollMinutes: number } | null
  verdict: ForgetVerdict
}

export type ReconsiderResult = {
  applied: boolean
  /** The emissions that may be released, and were if `apply`. */
  candidates: EmissionCandidate[]
  /** The ones that matched the selection and are refused, with the reason each. */
  refused: EmissionCandidate[]
  /**
   * Ticket keys that matched nothing live — only possible for a named selection.
   *
   * Not an error. "Never emitted" is a real and common answer (the filter does not admit
   * it, or no poll has run), and it is also what a second `ogun reconsider ENG-1` sees. The
   * caller says which of those it was; this only reports that the ledger holds no claim.
   */
  missing: string[]
}

/**
 * The line, drawn once, where the route, the CLI and the UI all read it.
 *
 * Four refusals, and each is here because the alternative is a mistake nothing inside Ogun
 * can undo:
 *
 *  - **It produced a pull request.** This is the expensive one. Releasing the claim starts
 *    a second cycle run for the same ticket, which does the work again and publishes it
 *    again — a second pull request for work that already exists, landing on a reviewer who
 *    has already read the first. Refused whether the pull request is a draft or not, which
 *    is deliberately stricter than `rerunVerdict`: a re-run is the same job updating the
 *    branch it owns under a lease, while this is a *different* job that owns nothing and
 *    would open its own.
 *  - **It is still going.** Forgetting a live emission is how you get two agents on one
 *    ticket: the cycle run in flight keeps going, and the next poll starts another beside
 *    it. Wait for it, or cancel it, and then decide.
 *  - **It is already forgotten.** The claim is released and the next poll is the thing that
 *    has not happened yet. Re-stamping would move the instant a reader uses to work out
 *    whether that poll has had time to come round.
 *  - **It is not a ticket.** A change-request row is a round of review or revision on a
 *    pull request, keyed by its head commit; a new commit emits a new round by itself, and
 *    the bound on how many is `reviewRoundsSpent`, which deliberately does not read
 *    `forgotten_at`. Releasing one of these would look like it lifted that bound and would
 *    not, which is worse than refusing.
 */
export function forgetVerdict(input: {
  fate: EmissionFate
  publishedAs: string | null
  forgottenAt: string | null
  isChangeRequest: boolean
  externalKey: string
}): ForgetVerdict {
  if (input.isChangeRequest) {
    return {
      allowed: false,
      reason:
        `${input.externalKey} is a round of review or revision on a pull request, not a ` +
        'ticket. A new commit emits a new round on its own, and the budget that stops it ' +
        'is counted from these rows — so releasing this one would look like it lifted ' +
        'that budget and would not.',
    }
  }
  if (input.forgottenAt !== null) {
    return {
      allowed: false,
      reason:
        `${input.externalKey} was already reconsidered at ${input.forgottenAt}. The claim ` +
        'is released; what has not happened yet is the poll. `ogun sources --ticket ' +
        `${input.externalKey}\` says whether it has come back.`,
    }
  }
  if (input.publishedAs !== null) {
    return {
      allowed: false,
      reason:
        `the work for ${input.externalKey} was published as ${input.publishedAs}. ` +
        'Re-emitting it would start a second cycle run, do the work again and open a ' +
        'second pull request for work that already exists — so it is refused. Ask for ' +
        'another revision on the pull request itself, which is what the revision source ' +
        'is for, or `ogun rerun <run>` to repeat a node inside the run that produced it.',
    }
  }
  if (input.fate === 'in-flight') {
    return {
      allowed: false,
      reason:
        `${input.externalKey} is being worked on right now. Releasing the claim would let ` +
        'the next poll start a second cycle run beside the one in flight — two agents on ' +
        'one ticket. Wait for it, or cancel it, and then decide.',
    }
  }
  return { allowed: true }
}

/**
 * Read the ledger, classify each emission, and — only when asked — release the claims.
 *
 * The preview and the write are one function on purpose. A dry run that reads the ledger
 * and an apply that reads it again by a different route is two implementations of the
 * selection, and the one that is wrong is whichever ran second. So `apply` changes exactly
 * one thing: whether the update statement at the end runs. Everything a caller is shown is
 * what the write will be computed from — and it is recomputed on the apply, so a ticket
 * that acquired a pull request between the preview and the press is refused rather than
 * released.
 *
 * Four queries however many rows match: the emissions, the jobs, the runs with their
 * published changes, and the live sources. The ledger holds a few hundred rows per project
 * and a class selection reads all of them, so the shape that matters is "no query per
 * emission" rather than a narrower `where`.
 */
export async function reconsiderEmissions(
  db: Database,
  input: {
    projectId: string
    selection: EmissionSelection
    apply?: boolean
    now?: Date
  },
): Promise<ReconsiderResult> {
  const now = input.now ?? new Date()
  const wanted =
    input.selection.kind === 'tickets'
      ? input.selection.tickets.map((t) => t.trim()).filter(Boolean)
      : []

  /**
   * Live rows only, and that is not merely a filter — a forgotten row is a claim that has
   * already been released, so including them would make a class selection re-stamp its own
   * previous work every time it is run.
   *
   * A named selection is the exception and reads everything, because "ENG-1 was already
   * reconsidered an hour ago" is a better answer to a typed command than "no such ticket".
   */
  const emissions = await db
    .select({ emission: sourceEmissions, cycleRun: { state: cycleRuns.state } })
    .from(sourceEmissions)
    .leftJoin(cycleRuns, eq(cycleRuns.id, sourceEmissions.cycleRunId))
    .where(
      and(
        eq(sourceEmissions.projectId, input.projectId),
        wanted.length > 0
          ? // The human key, matched case-insensitively: `ENG-123` is what gets pasted out
            // of Linear and out of Slack, and it is not the identity — the identity is a
            // uuid nobody types. The same rule `recentEmissions` matches on.
            inArray(
              sql`lower(${sourceEmissions.externalKey})`,
              wanted.map((t) => t.toLowerCase()),
            )
          : isNull(sourceEmissions.forgottenAt),
      ),
    )
    .orderBy(desc(sourceEmissions.createdAt))

  const cycleRunIds = emissions.flatMap((e) => (e.emission.cycleRunId ? [e.emission.cycleRunId] : []))

  /** Every job of every matched cycle run, so a fate can be decided without a query each. */
  const jobRows = cycleRunIds.length
    ? await db
        .select({
          id: jobs.id,
          cycleRunId: jobs.cycleRunId,
          nodeKey: jobs.nodeKey,
          workerName: jobs.workerName,
          state: jobs.state,
        })
        .from(jobs)
        .where(inArray(jobs.cycleRunId, cycleRunIds))
    : []

  /**
   * Every run of those jobs, with what it published.
   *
   * `leftJoin` on `changes` rather than a second query because the only question asked of
   * it is "is there a branch", and a run with no change row has to come back all the same —
   * it is the overwhelming majority of them.
   */
  const runRows = jobRows.length
    ? await db
        .select({
          jobId: runs.jobId,
          outcome: runs.outcome,
          costCents: runs.costCents,
          startedAt: runs.startedAt,
          branch: changes.branch,
          prUrl: changes.prUrl,
        })
        .from(runs)
        .leftJoin(changes, eq(changes.runId, runs.id))
        .where(inArray(runs.jobId, jobRows.map((j) => j.id)))
        .orderBy(runs.startedAt)
    : []

  /**
   * Which sources are still live, so a release can say whether anything will look again.
   *
   * Matched by name rather than by `source_id`, because the id is set to null when a source
   * leaves config.yaml while the snapshotted name survives it (§4.4) — and a source removed
   * and re-added under the same name is, for this question, the same source.
   */
  const liveSources = await db
    .select({ name: sources.name, enabled: sources.enabled, config: sources.config })
    .from(sources)
    .where(eq(sources.projectId, input.projectId))
  const pollingByName = new Map(
    liveSources
      .filter((s) => s.enabled)
      .map((s) => [
        s.name,
        {
          source: s.name,
          // The stored shape is validated elsewhere; a cadence this build cannot read is
          // reported as the schema default rather than as a hole in the sentence.
          pollMinutes:
            typeof (s.config as { pollMinutes?: unknown })?.pollMinutes === 'number'
              ? ((s.config as { pollMinutes: number }).pollMinutes)
              : 5,
        },
      ]),
  )

  const jobsByRun = new Map<string, typeof jobRows>()
  for (const job of jobRows) {
    const list = jobsByRun.get(job.cycleRunId) ?? []
    list.push(job)
    jobsByRun.set(job.cycleRunId, list)
  }
  const runsByJob = new Map<string, typeof runRows>()
  for (const run of runRows) {
    const list = runsByJob.get(run.jobId) ?? []
    list.push(run)
    runsByJob.set(run.jobId, list)
  }

  const described = emissions.map(({ emission, cycleRun }) => {
    const ownJobs = emission.cycleRunId ? (jobsByRun.get(emission.cycleRunId) ?? []) : []
    const ownRuns = ownJobs.flatMap((job) =>
      (runsByJob.get(job.id) ?? []).map((run) => ({ ...run, job })),
    )

    const published = ownRuns.find((r) => r.branch !== null)
    const spent = ownRuns.reduce<number | null>(
      (total, r) => (r.costCents === null ? total : (total ?? 0) + r.costCents),
      null,
    )
    const fate = fateOf({
      emissionOutcome: emission.outcome,
      cycleState: cycleRun?.state ?? null,
      jobStates: ownJobs.map((j) => j.state),
      runOutcomes: ownRuns.map((r) => r.outcome),
    })

    const candidate: EmissionCandidate = {
      id: emission.id,
      externalKey: emission.externalKey,
      externalId: emission.externalId,
      sourceName: emission.sourceName,
      emittedAt: emission.createdAt.toISOString(),
      fate,
      story: storyOf(fate, {
        detail: emission.detail,
        jobs: ownJobs.map((j) => ({ nodeKey: j.nodeKey, state: j.state })),
        runs: ownRuns.map((r) => ({ nodeKey: r.job.nodeKey, workerName: r.job.workerName, outcome: r.outcome })),
      }),
      cycleRunId: emission.cycleRunId,
      cycleState: cycleRun?.state ?? null,
      runs: ownRuns.map((r) => ({
        nodeKey: r.job.nodeKey,
        workerName: r.job.workerName,
        outcome: r.outcome,
        costCents: r.costCents,
      })),
      spentCents: spent,
      publishedAs: published ? (published.prUrl ?? published.branch) : null,
      forgottenAt: emission.forgottenAt?.toISOString() ?? null,
      willBePolled: pollingByName.get(emission.sourceName) ?? null,
      verdict: { allowed: true },
    }
    candidate.verdict = forgetVerdict({
      fate,
      publishedAs: candidate.publishedAs,
      forgottenAt: candidate.forgottenAt,
      isChangeRequest: emission.changeRequest !== null,
      externalKey: emission.externalKey,
    })
    return { candidate, isChangeRequest: emission.changeRequest !== null }
  })

  /**
   * The class selection, applied *after* the fate is decided and never as a `where`.
   *
   * A SQL predicate for "nothing ever judged this" would be a second definition of the
   * taxonomy, in a dialect that cannot read `RUN_OUTCOMES` — and the first thing it would
   * get wrong is the emission with no cycle run at all, which has no runs to match on.
   */
  const matched: EmissionCandidate[] =
    input.selection.kind === 'tickets'
      ? // The latest row per ticket, because a named selection reads the history too — and
        // a ticket that was reconsidered *and has since come back* would otherwise be
        // answered twice: once about the row from November, which is refused as "already
        // reconsidered", and once about the live one. The row that is current is the one
        // the question is about. `described` is ordered newest first.
        described
          .filter(
            (row, i) =>
              described.findIndex((o) => o.candidate.externalId === row.candidate.externalId) === i,
          )
          .map((row) => row.candidate)
      : described
          /**
           * A class never reaches a change-request row at all, where a *named* one reaches
           * it and refuses it with a sentence. The refusal is written for somebody who
           * typed `acme/ogun#473` and deserves to know why it is not a ticket; sending the
           * same paragraph back twenty times, once per round of review a github source has
           * emitted, would bury the tickets the selection is actually about.
           */
          .filter((row) => !row.isChangeRequest)
          .filter((row) =>
            input.selection.kind === 'class' && input.selection.fate === 'declined'
              ? row.candidate.fate === 'declined'
              : UNJUDGED.includes(row.candidate.fate),
          )
          .map((row) => row.candidate)

  const candidates = matched.filter((c) => c.verdict.allowed)
  const refused = matched.filter((c) => !c.verdict.allowed)
  const seen = new Set(described.map((row) => row.candidate.externalKey.toLowerCase()))
  const missing = wanted.filter((t) => !seen.has(t.toLowerCase()))

  if (input.apply && candidates.length > 0) {
    /**
     * Guarded on `forgotten_at is null` as well as on the ids, so two operators pressing
     * at once release each row once and the second one's result says it released nothing
     * — rather than moving an instant somebody is already reading.
     */
    await db
      .update(sourceEmissions)
      .set({ forgottenAt: now })
      .where(
        and(
          inArray(sourceEmissions.id, candidates.map((c) => c.id)),
          isNull(sourceEmissions.forgottenAt),
        ),
      )
    for (const candidate of candidates) candidate.forgottenAt = now.toISOString()
  }

  return { applied: input.apply === true, candidates, refused, missing }
}

/**
 * What became of one emission, decided in the order the questions matter.
 *
 * "Still going" is asked first for the reason `sourceHealth` asks "nothing is looking"
 * first: every other value describes a finished attempt, and a half-finished cycle has an
 * `error` run in it as often as not. Calling that `crashed` would put a ticket whose
 * implement node is running into the bulk class that re-queues it.
 */
export function fateOf(input: {
  emissionOutcome: string
  cycleState: string | null
  jobStates: string[]
  runOutcomes: Array<string | null>
}): EmissionFate {
  /**
   * The claim that was kept after `startCycleRun` threw. Checked before the cycle state,
   * because such a row has no cycle run to have a state — and a `failed` emission that
   * somehow has one is still a claim that produced nothing anybody can repeat.
   */
  if (input.emissionOutcome === 'failed') return 'claim-failed'
  if (input.cycleState === 'running') return 'in-flight'
  if (input.jobStates.some((s) => !isTerminal(s as JobState))) return 'in-flight'
  if (input.runOutcomes.some((o) => o === 'declined')) return 'declined'
  if (input.runOutcomes.some((o) => o !== null && JUDGED.includes(o as (typeof JUDGED)[number]))) {
    return 'answered'
  }
  // No run at all and no run that judged anything are different facts with the same
  // remedy, and they are kept apart because they send a reader to different places: one to
  // admission, the other to a harness log.
  return input.runOutcomes.length === 0 ? 'never-started' : 'crashed'
}

/**
 * The one line that says what happened, built from the rows rather than from the fate
 * alone.
 *
 * "nothing ever judged this" is true of a ticket admission refused and of one whose
 * evaluator crashed on its third turn, and a person deciding whether to spend the money
 * again needs to know which — the first means a worker was disabled or a breaker was open,
 * and the ticket is fine; the second means the ticket may be the problem.
 */
function storyOf(
  fate: EmissionFate,
  rows: {
    detail: string | null
    jobs: Array<{ nodeKey: string; state: string }>
    runs: Array<{ nodeKey: string; workerName: string; outcome: string | null }>
  },
): string {
  const named = (outcome: string): string => {
    const hit = rows.runs.find((r) => r.outcome === outcome)
    return hit ? `${hit.workerName} (${hit.nodeKey})` : 'a worker'
  }
  switch (fate) {
    case 'claim-failed':
      return `claimed, and its cycle run could not be started: ${rows.detail ?? 'no reason recorded'}`
    case 'never-started': {
      const skipped = rows.jobs.filter((j) => j.state === 'skipped').map((j) => j.nodeKey)
      return skipped.length > 0
        ? `no agent ran: ${skipped.join(', ')} ${skipped.length === 1 ? 'was' : 'were'} skipped before starting`
        : 'a cycle run was created and no agent ever ran'
    }
    case 'crashed': {
      const errored = rows.runs.filter((r) => r.outcome === 'error')
      return errored.length > 0
        ? `${named('error')} failed, and nothing judged the ticket`
        : 'every run ended without judging the ticket'
    }
    case 'declined':
      return `${named('declined')} judged it and declined`
    case 'answered': {
      const hit = rows.runs.find(
        (r) => r.outcome !== null && JUDGED.includes(r.outcome as (typeof JUDGED)[number]),
      )
      return `${hit?.workerName ?? 'a worker'} (${hit?.nodeKey ?? '?'}) answered: ${hit?.outcome}`
    }
    case 'in-flight': {
      const live = rows.jobs.find((j) => !isTerminal(j.state as JobState))
      return live ? `still going: ${live.nodeKey} is ${live.state}` : 'still going'
    }
  }
}
