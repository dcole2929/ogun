import { and, eq, isNull, sql } from 'drizzle-orm'
import { schema } from '@ogun/core/db'
import type { Db } from '@ogun/core/db'
import { cycleDefinitionSchema, nodesWithDependents } from '@ogun/core'
import type { CoverageOutcome, JobState, RunOutcome, RunReport } from '@ogun/core'
import { projectPolicies } from './policies.ts'
import { finalizeCycleIfDone, markCoverage, releaseDependents } from './cycles.ts'
import { decideSuppression } from './suppression.ts'
import type { LapseOutcome, SuppressionOutcome } from './suppression.ts'

const {
  artifacts,
  breakers,
  changes,
  coverage,
  cycleRuns,
  cycles,
  findings,
  jobs,
  runs,
  stagedFindings,
} = schema

export type FinalizeResult = {
  ok: true
  /**
   * This call found the run already terminal and wrote nothing. Everything else in the
   * result then describes what the *first* writer recorded, not what this caller
   * reported — a late report is answered with the truth, not with its own claim.
   */
  alreadyFinalized?: true
  /** Findings reported but withheld from the inbox because triage will consolidate them. */
  staged: number
  /** The outcome as derived, which may differ from what the runner reported. */
  outcome: RunOutcome
  jobState: JobState
  findingsWritten: number
  coverage: CoverageOutcome
  /** One entry per verdict on a pre-existing finding, applied or refused with a reason. */
  adjudicated: AdjudicationOutcome[]
  /**
   * What this run reported and was not allowed to say, because somebody had already
   * dismissed it (§4.11). Separate from `lapsed` on purpose: these are two opposite
   * things a dismissal can do to a night, and one list carrying both would make "we
   * stayed quiet" and "we stopped staying quiet" the same fact.
   */
  suppressed: SuppressionOutcome[]
  /** Dismissals this run found no longer applied, and therefore stopped honouring. */
  lapsed: LapseOutcome[]
}

/**
 * The end of a run, as one transaction (§5.1), and only ever once.
 *
 * Coverage is derived from the outcome rather than trusted from the runner for the
 * cases the runner can't know, so "gate failed" can never be filed as "clean".
 *
 * Two callers race for the same run: the runner reporting, and `sweepStaleClaims`
 * marking a run whose claim went quiet. A runner that was slow rather than dead then
 * reports afterwards, and the second write used to win — flipping a run recorded as
 * failed back to succeeded, publishing its findings, bumping `seen_count` a second
 * time, and resetting the failure breaker the sweep had just moved. Coverage's upsert
 * hid half of it, which is why it went unnoticed for so long.
 *
 * So the run's terminal state is claimed, not assigned: whichever caller flips
 * `outcome` from null wins, and the loser applies nothing (see the update below).
 */
export async function finalizeRun(db: Db, report: RunReport): Promise<FinalizeResult> {
  const run = await db.query.runs.findFirst({ where: eq(runs.id, report.runId) })
  if (!run) throw new Error(`no such run: ${report.runId}`)
  const job = await db.query.jobs.findFirst({ where: eq(jobs.id, run.jobId) })
  if (!job) throw new Error(`run ${report.runId} has no job`)

  /**
   * The project's breaker threshold, read here beside the run and the job rather than
   * inside the transaction, and read from the project rather than from a constant.
   *
   * It used to be `DEFAULT_LIMITS.failureBreakerThreshold` — a machine-scoped constant
   * standing in for a project policy that `.ogun/config.yaml` declares, sync posts and
   * nothing stored. `failureBreakerThreshold: 5` latched at three, and the only way to
   * discover that was to read this line.
   *
   * Outside the transaction because it is a fact about the project, not about this run's
   * writes: the value cannot be made more correct by being read under the same lock, and a
   * sync landing between here and the upsert would only mean the breaker counted with the
   * threshold that was current when the run ended, which is the honest answer either way.
   */
  const { policies } = await projectPolicies(db, job.projectId)

  const failedGates = report.gates.filter((g) => !g.passed)
  const gateFailed = failedGates.length > 0

  /**
   * Did the gate reach a verdict on this work at all, or did it only fail to answer?
   *
   * `every` rather than `some`, and the quantifier is the whole of it. One lens saying "I
   * could not run" alongside a red suite is a run whose patch is broken *and* unreviewed,
   * and the broken patch is the fact a person has to act on — so this claims inconclusive
   * only when *nothing* that failed reached a verdict. The gate short-circuits on the
   * first failure today, so the list is one long in practice; writing it this way means
   * the derivation does not quietly depend on that and cannot be made wrong by a gate that
   * stops short-circuiting.
   *
   * Read off the gates rather than from a field of its own, and never from a lens name.
   * `change.testsRun` is documented as the reason: "reading a lens by name here would make
   * the control plane responsible for knowing which gate happens to be the test one, and a
   * renamed lens would silently start writing nulls". A gate that says `ran: false` about
   * itself needs this function to know nothing about which lens it is.
   */
  const inconclusive = gateFailed && failedGates.every((g) => g.ran === false)

  /**
   * The outcome is derived here, not taken on trust. A runner that reports `approved`
   * alongside a failed gate is describing what the agent did, not what the gate
   * decided — and the gate decides. A reviewer whose output keeps failing the schema or
   * grounding check is malfunctioning, so this also feeds the breaker (§4.3): three
   * consecutive gate failures stop the worker being dispatched at all.
   *
   * `dispatched` is overruled for the same reason and it matters more there. It means
   * "there is a patch waiting to be published", and the modifier gate is the one that
   * runs the project's tests (§9) — so a `dispatched` that survived a failed gate is an
   * instruction to open a pull request from work whose suite is red. The patch is still
   * recorded below; what the gate withdraws is the claim that it is ready.
   *
   * `declined` is overruled on the same grounds, and it is worth saying why rather than
   * leaving it to the list. A verdict travels in the same document the gate reads, so a
   * declined run whose gate failed is a run whose *verdict* is the thing that failed the
   * gate — an unparseable document, a hallucinated citation. Letting it stand would mean
   * the one output that stops the rest of a pipeline is the one output nothing checked.
   * The derived `changes-requested` also blocks the dependents, so the safe direction and
   * the honest one agree here.
   *
   * **Which refusal it derives to is the one choice this expression makes about blame.**
   * `changes-requested` is a verdict on the work and sends a person to read a diff;
   * `unproved` says the gate never reached one and sends them to look at the gate. The run
   * that forced the split had thirty-five turns of real review in it, then a dropped
   * connection, then no verdict file — and the ledger told its operator their patch needed
   * work over a suite that was green. Both still block, so this is not a weakening: it is
   * the same refusal with the cause attached, and the cause is what decides whether
   * anybody should be reading code this morning.
   */
  const outcome: RunOutcome =
    gateFailed &&
    (report.outcome === 'approved' ||
      report.outcome === 'dispatched' ||
      report.outcome === 'declined')
      ? inconclusive
        ? 'unproved'
        : 'changes-requested'
      : report.outcome

  /**
   * Whether this run's findings reach the inbox, or only the staging area.
   *
   * Triage is the only thing that writes to the findings table (§4.12). A reviewer that
   * feeds one must stage only — otherwise the inbox shows the raw findings *and* the
   * consolidated ones, which is worse than having no triage at all.
   *
   * Decided from the graph rather than from a flag on the worker: the same reviewer can
   * be a standalone one-node cycle on Monday and feed triage on Tuesday, and it should
   * publish in the first case without being reconfigured.
   *
   * `destinationOf` withholds when it cannot read that graph, so the two things this
   * branch must never confuse — "nothing depends on this node" and "I could not tell" —
   * do not arrive here wearing the same value.
   */
  const destination = await destinationOf(db, job.cycleRunId, job.nodeKey)
  let adjudicated: AdjudicationOutcome[] = []
  let suppressed: SuppressionOutcome[] = []
  let lapsed: LapseOutcome[] = []
  let written = 0

  /**
   * What the runner read off the disk for each finding, keyed by fingerprint (§4.11).
   *
   * The last write wins for a repeated fingerprint, which cannot arise from one document
   * that passed the schema gate and is harmless if it ever does — the two excerpts are of
   * the same citation in the same tree.
   */
  const evidenceOf = new Map((report.evidence ?? []).map((e) => [e.fingerprint, e]))
  /**
   * `dispatched` as well as `approved`, so a modifier can report what it noticed.
   *
   * A modifier that fixes one bug and spots another had its findings silently discarded:
   * this read `outcome === 'approved'`, and a modifier's terminal outcome is
   * `dispatched`. The patch survived, the observation did not, and nothing said so.
   *
   * They become ordinary findings rather than a second kind of record. A thing a
   * modifier noticed is the same *sort* of thing a reviewer files — it wants a
   * fingerprint, dedupe against the inbox, triage, and eventually adjudication — and a
   * parallel channel would need all of that again, worse. Real ticketing is phase 4's
   * Linear intake; until then the inbox is where a person reads what the factory found.
   *
   * `changes-requested` stays excluded, and that is the point of listing outcomes rather
   * than negating the failures: it is what a gate failure derives to, and findings from a
   * run whose own output failed the gate have not earned the inbox.
   *
   * `unproved` stays excluded too, and it is the one of the six where that is a judgement
   * rather than a reading. Nothing found this run's output wanting — the gate never
   * reached a verdict on it — so a case could be made for letting what it noticed through.
   * It is not made here, and the reason is that this list also decides what is *staged*:
   * letting an unjudged run publish would be the inbox's first entries from a run nothing
   * checked, and keeping the behaviour it had as `changes-requested` is the smaller claim.
   * What survives either way is the run's own note, which is not gated on the outcome, and
   * the patch, which is on disk — so the night is re-runnable rather than recorded and
   * forgotten.
   *
   * `declined` is listed for the same reason `dispatched` had to be added: the verdict
   * decides what happens to the *cycle*, not what the node was allowed to have noticed.
   * A scope evaluator is told to file none — its subject is a ticket, and a finding filed
   * from a scope pass has none of a reviewer's evidence behind it — but "told to" and
   * "silently discarded" are different, and this list is where the second one gets made
   * by accident.
   */
  const reported =
    outcome === 'approved' || outcome === 'dispatched' || outcome === 'declined'
      ? (report.findings?.findings ?? [])
      : []
  const raw = destination.withheld ? [] : reported

  /**
   * The node's own account of the pass, kept whatever else this run did.
   *
   * Not gated on `outcome` the way findings are, and not withheld from a staged run.
   * Staging decides what reaches the *inbox*; a note is output of the run and is read
   * with it. And the run that most needs to explain itself is the one that ended badly —
   * discarding the note there would repeat the loss this column exists to stop.
   *
   * Blank is treated as absent, so an agent emitting `""` does not put an empty block in
   * front of a reader.
   */
  const notes = report.findings?.notes?.trim()

  /**
   * `declined` lands on `skipped`, and the reason it is not a state of its own is that
   * `jobs.state` is a *scheduling* concept: it answers "may a runner claim this" and "is
   * this terminal", and it already has one value meaning "terminal, and the work this node
   * was for did not happen". Which of the ways that came about belongs to `runs.outcome`
   * and the coverage row, both of which say `declined` here, and `coverage.ran` separates
   * a decline (an agent ran) from an admission refusal (none did). A fourth job state
   * would put the same distinction in a third place, where the foreman's release walk
   * would have to keep agreeing with the other two.
   *
   * What it buys is the behaviour the verdict is *for*: a dependent edged `block` sees a
   * dependency that did not succeed and is skipped rather than queued, so the plan and
   * implement nodes of a ticket pipeline never start on a ticket that was declined.
   *
   * `unproved` lands on `failed` with everything else, which is deliberate and is the
   * reason the breaker below needs an arm of its own. As *scheduling*, an unjudged run is
   * a node that did not succeed: nothing may be published from it and nothing downstream
   * may proceed as though something had been. `failed` is also what makes it re-runnable —
   * `rerunVerdict` offers the button on any terminal job whose work was never published,
   * and running it again is the actual repair for a reviewer that dropped a connection.
   * What `failed` must not drag along with it is the conclusion that this worker is
   * malfunctioning, and that conclusion is drawn from `jobState` in exactly one place.
   */
  const jobState: JobState =
    outcome === 'approved' || outcome === 'dispatched'
      ? 'succeeded'
      : outcome === 'skipped' || outcome === 'declined'
        ? 'skipped'
        : 'failed'

  /**
   * An `unproved` run is still `gate-failed` here, and that is a scope line rather than a
   * claim that the two are the same thing. `gate-failed` reads "produced output the verify
   * gate rejected", which is not what happened — but the coverage ledger is a second
   * vocabulary with a second page's remedy table keyed on it, and the sentence that says
   * which it was already travels in `coverage.reason`, written from the gate's own detail
   * just below. The ledger's question is "which surface did nobody look at last night",
   * and both values answer it the same way: this one produced nothing anybody can use.
   * When a reader needs the distinction *on that page*, it is one value in
   * `COVERAGE_OUTCOMES` and one arm here.
   */
  const coverageOutcome: CoverageOutcome = gateFailed
    ? 'gate-failed'
    : outcome === 'error'
      ? 'errored'
      : outcome === 'skipped'
        ? 'refused'
        : // Ran, judged the work it was handed, and refused it. Never `clean`: that value
          // says a surface is covered, and a decline filed under it makes a declined
          // ticket read as an examined one (§4.13).
          outcome === 'declined'
          ? 'declined'
          : // A modifier reports no findings at all, so the finding count cannot separate
            // "wrote a patch" from "read the code and left it alone". Without this the two
            // nights are both `clean`, and the ledger stops being able to answer the only
            // question anyone asks of a modifier.
            outcome === 'dispatched'
            ? 'changed'
            : // What the run reported, not what reached the inbox. A reviewer feeding
              // triage still found what it found; the ledger recording `clean` would be a
              // lie that makes the coverage picture depend on whether triage has run yet.
              reported.length > 0
              ? 'found'
              : 'clean'

  /**
   * Why the ledger row reads the way it does — and, when the graph could not be read,
   * that the empty inbox is this control plane's doing rather than triage's.
   *
   * Recorded here rather than returned to the caller, because the caller may never get an
   * answer: `releaseDependents` walks the same definition with a strict parse a few lines
   * below, so a run whose graph is unreadable throws *after* this transaction commits.
   * The coverage row survives that, and is where a person goes to ask why a night looks
   * empty anyway.
   */
  const reason = coverageReason(report, gateFailed, destination.blind)

  let already: FinalizeResult | undefined

  await db.transaction(async (tx) => {
    /**
     * The claim, and the first write in the transaction. `outcome` is null until a run
     * is finalized and is set here together with `endedAt`, so `is null` is exactly
     * "not yet terminal" — and a conditional update returning no row is the whole
     * guard: a concurrent finalize blocks on this row until it commits, at which point
     * the predicate no longer holds and this caller comes away empty-handed.
     *
     * Nothing else has been written yet at this point, so returning here leaves the
     * transaction with nothing to undo.
     */
    const [claimed] = await tx
      .update(runs)
      .set({
        outcome,
        detail: report.detail ?? gateSummary(report),
        endedAt: new Date(),
        ...(notes ? { notes } : {}),
        /**
         * Copied, never derived. `gates` carries the last round's verdict only, so
         * nothing in this transaction could work out that there was an earlier one — and
         * a run retried into a pass would be indistinguishable from one that passed
         * first time (principle 6). Absent stays null: a runner predating the retry loop
         * reported no count, which is not a claim that it ran once.
         */
        ...(report.rounds !== undefined ? { rounds: report.rounds } : {}),
        ...(report.durationMs !== undefined ? { durationMs: report.durationMs } : {}),
        ...(report.usage?.inputTokens !== undefined ? { inputTokens: report.usage.inputTokens } : {}),
        ...(report.usage?.outputTokens !== undefined
          ? { outputTokens: report.usage.outputTokens }
          : {}),
        ...(report.usage?.costCents !== undefined ? { costCents: report.usage.costCents } : {}),
      })
      .where(and(eq(runs.id, report.runId), isNull(runs.outcome)))
      .returning()

    if (!claimed) {
      already = await recordedResult(tx, report.runId, job)
      return
    }

    await tx.update(jobs).set({ state: jobState }).where(eq(jobs.id, job.id))

    if (report.artifacts.length > 0) {
      await tx.insert(artifacts).values(
        report.artifacts.map((a) => ({
          runId: report.runId,
          kind: a.kind,
          ref: a.ref,
          ...(a.bytes !== undefined ? { bytes: a.bytes } : {}),
        })),
      )
    }

    /**
     * What a modifier did to the tree, kept whatever the run's outcome turned out to be.
     *
     * This is an artifact record, not a work queue (§4.4) — which is the distinction the
     * publisher has to respect: it must select on the *run's* terminal outcome, because a
     * row exists for a gate-failed run, for a run whose patch was too large to extract,
     * and for a run that changed nothing. Reading "there is a changes row" as "open a
     * pull request" would publish all three.
     *
     * Written inside the claim, so a report that lost the race to a stale-claim sweep
     * adds nothing: a second row would double-count a modifier's night in every query
     * that goes near this table, and there is no unique key to catch it.
     */
    if (report.change) {
      await tx.insert(changes).values({
        runId: report.runId,
        baseSha: report.change.baseSha,
        filesChanged: report.change.filesChanged,
        ...(report.change.patchRef ? { patchRef: report.change.patchRef } : {}),
        /**
         * The two columns that had been on this table since it was created with nothing
         * writing them (§9). Copied rather than derived from `report.gates`: reading a
         * lens by name here would make the control plane responsible for knowing which
         * gate happens to be the test one, and a renamed lens would silently start
         * writing nulls.
         *
         * Left null when the runner reported neither, which is not the same as false. A
         * run recorded before this gate existed, and one whose patch could not be
         * extracted, both say nothing about tests — and a publisher that read null as
         * "did not pass" would be refusing on the absence of evidence rather than on
         * evidence (principle 6).
         */
        ...(report.change.testsRun !== undefined ? { testsRun: report.change.testsRun } : {}),
        ...(report.change.testsPassed !== undefined
          ? { testsPassed: report.change.testsPassed }
          : {}),
      })
    }

    /**
     * What this run is allowed to say, decided before anything is written (§4.11).
     *
     * Only over `raw`, never over `reported`: a reviewer feeding triage stages everything
     * it found and suppresses nothing, because suppression is one implementation at the
     * one node that publishes rather than N drifting copies inside each reviewer (§4.12).
     * The staged rows below stay complete either way — triage has to see what was
     * dismissed in order to merge tonight's rephrasing into it.
     */
    const decisions =
      raw.length > 0
        ? decideSuppression({
            reported: raw,
            known: await tx
              .select({
                fingerprint: findings.fingerprint,
                status: findings.status,
                duplicateOf: findings.duplicateOf,
                severity: findings.severity,
                dismissedAt: findings.dismissedAt,
                dismissedBasis: findings.dismissedBasis,
                dismissedSeverity: findings.dismissedSeverity,
              })
              .from(findings)
              .where(eq(findings.projectId, job.projectId)),
            checks: report.dismissalChecks ?? [],
          })
        : []
    const silenced = new Map(
      decisions
        .filter((d) => d.kind === 'suppress')
        .map((d) => [d.outcome.fingerprint, d.outcome as SuppressionOutcome]),
    )
    suppressed = [...silenced.values()]
    lapsed = decisions.filter((d) => d.kind === 'lapse').map((d) => d.outcome as LapseOutcome)
    // What actually reached the inbox, which is no longer the same as what was reported.
    // A lapse counts: the row it reopened is live and in front of a reader again.
    written = decisions.filter((d) => d.kind !== 'suppress').length

    /**
     * Reviewers write to staging; only triage promotes to `findings` (§4.12). Phase 1
     * has no triage node, so a reviewer's output is promoted directly — but it goes
     * through staging first regardless, so wiring triage in phase 2 changes who reads
     * staging rather than who writes it.
     */
    // Staged regardless of whether they are promoted — this is what triage reads, and
    // what makes a discarded finding recoverable rather than gone. A suppressed one is
    // annotated here rather than dropped: the staged row plus its reason is the whole
    // answer to "what did tonight's review stay silent about, and on whose authority".
    if (reported.length > 0) {
      await tx.insert(stagedFindings).values(
        reported.map((f) => {
          const hushed = silenced.get(f.fingerprint)
          return {
            runId: report.runId,
            workerId: job.workerId,
            workerName: job.workerName,
            raw: f as unknown as Record<string, unknown>,
            ...(hushed
              ? { suppressedBy: hushed.dismissal, suppressionReason: hushed.reason }
              : {}),
          }
        }),
      )
    }

    for (const decision of decisions) {
      /**
       * Two rows, and which is which is the whole of what this loop has to get right.
       *
       * A sighting that arrives through a `duplicate-of` pointer touches the dismissal
       * that holds the authority *and* the alias it was reported under, and for an
       * unaliased sighting those are one row — so code that reaches for "the finding"
       * works, passes, and starts writing to the wrong row the first night triage merges
       * a rephrasing. `decideSuppression` therefore hands over `dismissal` and `alias`
       * rather than a reported finding, and nothing below re-derives either.
       */
      if (decision.kind === 'suppress') {
        /**
         * The count and the last-seen run still move, and nothing else does — and they
         * move on the **dismissal**, which is not the row that was reported when the
         * sighting came in under an alias.
         *
         * The pressure has to stay visible — "you dismissed this and four reviewers have
         * re-found it eleven times" is the signal that a dismissal was wrong, and it is
         * the reader's call to make, not a timer's. That signal is what ADR-0011 rejected
         * time-boxed expiry *with*, so it is the compensating control for making dismissal
         * permanent, and it is only worth anything on the row a person opens. This used to
         * bump the reported fingerprint, so a dismissal re-reported under twenty phrasings
         * showed `seen_count: 1` and twenty quiet duplicates each showed 1 — the pressure
         * existed and was spread across rows nobody reads. The aliased case is not the
         * corner either: it is the case the duplicate-of hop was invented for.
         *
         * But the title, body and severity are deliberately *not* rewritten, which they
         * were before this existed: a dismissal's `status_reason` is a person's answer to
         * a specific write-up, and letting a later reviewer replace the write-up underneath
         * it leaves the answer attached to a question nobody asked.
         */
        // Host-read, never agent-authored (§4.11) — and looked up under the *dismissal's*
        // own fingerprint, never the sighting's. An alias cites its own code, and code
        // cited by a different finding is not what the person dismissed; see below.
        const anchor = evidenceOf.get(decision.dismissal)
        await tx
          .update(findings)
          .set({
            lastSeenRun: report.runId,
            seenCount: sql`${findings.seenCount} + 1`,
            /**
             * Filled, never overwritten — `coalesce` is doing the whole job.
             *
             * A dismissal made before this mechanism existed has no snippet to have been
             * anchored to, and a suppressed sighting is the only chance it will ever get
             * to acquire one: the row is quiet, so nothing else writes to it again. This
             * gives a person something to re-affirm against. Overwriting an existing
             * snippet would be the opposite thing — silently re-anchoring a decision onto
             * code the person who made it never saw.
             *
             * An alias's snippet must never become that anchor, which is why the lookup
             * above is by the dismissal's fingerprint and not the sighting's: the anchor
             * is the one input to a dismissal's fate that no agent may influence (ADR-0011),
             * and an alias exists precisely because an agent said two findings were the
             * same issue. Let a rephrasing's citation land here and a `wontfix` starts
             * being checked against code the person never read — which would lapse it, or
             * hold it, for reasons that have nothing to do with what they decided. An
             * unanchored dismissal stays unanchored until it is re-reported under its own
             * fingerprint, or a person re-affirms it.
             */
            ...(anchor ? { snippet: sql`coalesce(${findings.snippet}, ${anchor.snippet})` } : {}),
            updatedAt: new Date(),
          })
          .where(
            and(eq(findings.projectId, job.projectId), eq(findings.fingerprint, decision.dismissal)),
          )

        /**
         * The alias is a real row that was really reported tonight, so it keeps its own
         * books — symmetric with the lapse branch below, and for the same reason: "how
         * often has this phrasing been reported" is its own fact, and making it depend on
         * whether the dismissal it merges into happened to hold would leave a number that
         * means one thing on the nights the code was intact and another on the rest.
         *
         * It gets the count and nothing else. It is a pointer, not a place a reader is
         * sent, and it never needs an anchor because it is not what suppresses.
         */
        if (decision.alias) {
          await tx
            .update(findings)
            .set({
              lastSeenRun: report.runId,
              seenCount: sql`${findings.seenCount} + 1`,
              updatedAt: new Date(),
            })
            .where(
              and(eq(findings.projectId, job.projectId), eq(findings.fingerprint, decision.alias)),
            )
        }
        continue
      }

      if (decision.kind === 'lapse') {
        // Present only on the variant entitled to use it: the sighting *is* the dismissed
        // finding. An aliased lapse has no write-up to copy rather than a rule against
        // copying one — copying it would replace the text the person read with text about
        // the rephrasing.
        const sighting = decision.alias === null ? decision.sighting : undefined
        const evidence = sighting ? evidenceOf.get(sighting.fingerprint) : undefined
        const line = sighting?.citations[0]?.line

        /**
         * The dismissal is spent, so it is emptied as well as reopened. Leaving the basis
         * behind would re-arm the suppression the moment anyone set the status back, on
         * evidence that has already been shown not to hold.
         *
         * The count and the last-seen run move whichever fingerprint the sighting arrived
         * under: the reader is sent to this row (ADR-0011), so it is this row that has to
         * say it was re-found tonight. Only the *write-up* is withheld for an alias.
         */
        await tx
          .update(findings)
          .set({
            status: 'open',
            statusReason: decision.outcome.reason,
            statusRun: report.runId,
            dismissedAt: null,
            dismissedBasis: null,
            dismissedBasisPath: null,
            dismissedSeverity: null,
            lastSeenRun: report.runId,
            seenCount: sql`${findings.seenCount} + 1`,
            updatedAt: new Date(),
            ...(sighting
              ? {
                  severity: sighting.severity,
                  title: sighting.title,
                  body: sighting.body,
                  ...(evidence ? { path: evidence.path, snippet: evidence.snippet } : {}),
                  ...(line ? { line } : {}),
                }
              : {}),
          })
          .where(
            and(eq(findings.projectId, job.projectId), eq(findings.fingerprint, decision.dismissal)),
          )

        // The alias keeps its `duplicate` status and its pointer: the reader belongs at
        // the finding it merges into, which is the row that just reopened.
        if (decision.alias) {
          await tx
            .update(findings)
            .set({
              lastSeenRun: report.runId,
              seenCount: sql`${findings.seenCount} + 1`,
              updatedAt: new Date(),
            })
            .where(
              and(eq(findings.projectId, job.projectId), eq(findings.fingerprint, decision.alias)),
            )
        }
        continue
      }

      const f = decision.finding
      const primary = f.citations[0]
      // Host-read, never agent-authored (§4.11). Absent when the runner could not take a
      // usable excerpt, and absent is left alone rather than nulled: a finding that had a
      // basis last night keeps it tonight rather than losing one because one read failed.
      const evidence = evidenceOf.get(f.fingerprint)

      await tx
        .insert(findings)
        .values({
          projectId: job.projectId,
          workerId: job.workerId,
          fingerprint: f.fingerprint,
          ...(primary?.path ? { path: primary.path } : {}),
          ...(primary?.line ? { line: primary.line } : {}),
          ...(evidence ? { path: evidence.path, snippet: evidence.snippet } : {}),
          severity: f.severity,
          ...(f.confidence !== undefined ? { confidence: Math.round(f.confidence * 100) } : {}),
          title: f.title,
          body: f.body,
          status: 'open',
          ...(f.revisitOf ? { revisitOf: f.revisitOf } : {}),
          ...(f.revisitReason ? { revisitReason: f.revisitReason } : {}),
          firstSeenRun: report.runId,
          lastSeenRun: report.runId,
          seenCount: 1,
        })
        // Seeing the same fingerprint again is not a new finding — it bumps the count
        // and the last-seen run. Without this, night two regenerates every row from
        // night one and "I already dismissed this" is unrepresentable (§4.11).
        .onConflictDoUpdate({
          target: [findings.projectId, findings.fingerprint],
          set: {
            lastSeenRun: report.runId,
            seenCount: sql`${findings.seenCount} + 1`,
            severity: f.severity,
            title: f.title,
            body: f.body,
            ...(evidence ? { path: evidence.path, snippet: evidence.snippet } : {}),
            ...(f.revisitOf ? { revisitOf: f.revisitOf } : {}),
            ...(f.revisitReason ? { revisitReason: f.revisitReason } : {}),
            status: reopenClause,
            statusReason: reopenReasonClause,
            updatedAt: new Date(),
          },
        })
    }

    /**
     * Re-adjudication (§4.11): verdicts on findings nobody re-reported this run.
     *
     * Applied under exactly the same gate as findings — only a node that publishes may
     * change the inbox, read off the graph rather than declared (§4.12). A reviewer
     * feeding triage stages its verdicts along with everything else and triage decides.
     */
    adjudicated = destination.withheld ? [] : await applyAdjudications(tx, job.projectId, report)

    await markCoverage(tx, job.cycleRunId, job, {
      outcome: coverageOutcome,
      ran: outcome !== 'skipped',
      runId: report.runId,
      // What it reported, not what was promoted. A reviewer feeding triage found what it
      // found; the ledger should say so rather than showing zero because triage has not
      // run yet.
      findingCount: reported.length,
      ...(reason ? { reason } : {}),
    })

    /**
     * The breaker is live state about a worker that still exists, not history — so it
     * keeps its cascade, and there is nothing to record when the worker is already gone.
     * A run can outlive its worker now; a breaker cannot.
     */
    const threshold = policies.failureBreakerThreshold
    if (job.workerId === null) {
      // nothing to latch
    } else if (outcome === 'unproved') {
      /**
       * **A gate that did not answer is not a worker that failed, and this arm is where
       * that is decided.** The run landed on `jobs.state = 'failed'`, which would
       * otherwise increment the count below — so the question has to be asked here or it
       * gets answered by accident.
       *
       * The case for counting it is real and worth stating, because it is about money. A
       * worker whose gate never reaches a verdict produces nothing publishable, night
       * after night, at the price of a modifier round plus a review round each time. The
       * breaker exists to stop exactly that bleed, and it is deliberately coarse — it
       * counts runs that did not succeed rather than trying to apportion blame, on the
       * grounds that a control plane at 3am is bad at apportioning blame.
       *
       * It loses to two things. The first is what the breaker *means*: it is live state
       * about one worker, its remedy is a person clearing a latch on the Workers page, and
       * it says "this one is malfunctioning". A reviewer outage is not a fact about a
       * worker at all — it is a fact about a model provider, and it is fleet-wide, so a
       * bad hour latches off every worker whose `verify.expectations` names a review and
       * leaves somebody clearing N latches the next morning for an outage that ended
       * overnight. That is the `withheld` argument from `COVERAGE_OUTCOMES` almost word for
       * word: a value that "sends a reader to the Workers page to clear a latch that in
       * this case is not set".
       *
       * The second is that latching would *hide* the fault. A permanently broken review
       * seam — a runner that cannot invoke a runtime, a model name that does not resolve —
       * is diagnosed from the run rows that keep saying the gate never answered. Switch the
       * worker off after three of them and the rows stop arriving, the symptom disappears,
       * and what is left is a disabled worker whose latch is not the problem. Breakers are
       * good at stopping a bleed and bad at reporting a cause; this failure needs the cause
       * reported.
       *
       * So the count is left exactly where it stands: not incremented, because this run
       * learned nothing about the worker, and not reset either, because that would let a
       * genuinely failing worker launder two real failures with one outage. That is the
       * same place an admission refusal leaves it, and for the same reason — `skipped`
       * takes neither arm because nothing that happened was about the worker.
       */
    } else if (jobState === 'failed') {
      await tx
        .insert(breakers)
        .values({ workerId: job.workerId, consecutiveFailures: 1 })
        .onConflictDoUpdate({
          target: breakers.workerId,
          set: {
            consecutiveFailures: sql`${breakers.consecutiveFailures} + 1`,
            updatedAt: new Date(),
            openedAt: sql`case when ${breakers.consecutiveFailures} + 1 >= ${threshold}
                               then coalesce(${breakers.openedAt}, now()) else ${breakers.openedAt} end`,
          },
        })
    } else if (jobState === 'succeeded' || outcome === 'declined') {
      /**
       * A decline resets the breaker, and reading that off `outcome` rather than
       * `jobState` is the whole reason this arm is not just `succeeded`.
       *
       * A declined run lands on `jobs.state = 'skipped'`, which takes neither branch —
       * right for an admission refusal, where nothing ran and there is nothing to learn
       * about the worker, and wrong here. This worker *did* run and did exactly what it
       * exists to do. Leaving the count where it was means two errors in March and a
       * fortnight of correct declines still latch the breaker on the next hiccup, and the
       * evaluator stops being dispatched for a reason that is two months stale.
       *
       * The other direction is the one that would really hurt: counting a decline as a
       * failure would open the breaker after three badly-written tickets in a row, so a
       * team having a bad week at ticket-writing silently switches its own pipeline off.
       */
      await tx
        .insert(breakers)
        .values({ workerId: job.workerId, consecutiveFailures: 0 })
        .onConflictDoUpdate({
          target: breakers.workerId,
          set: { consecutiveFailures: 0, openedAt: null, updatedAt: new Date() },
        })
    }
  })

  // The dependents were released by whoever won the claim; a second report has nothing
  // left to move, and re-running the graph walk would only widen the window in which
  // two callers are stepping over the same cycle run.
  if (already) return already

  await releaseDependents(db, job.cycleRunId)
  await finalizeCycleIfDone(db, job.cycleRunId)

  return {
    ok: true,
    outcome,
    jobState,
    findingsWritten: written,
    adjudicated,
    suppressed,
    lapsed,
    /** Reported but held for triage rather than published. */
    staged: destination.withheld ? reported.length : 0,
    coverage: coverageOutcome,
  }
}

/**
 * What a caller that lost the claim is told: the state on record, with nothing of its
 * own in it.
 *
 * A second report is not an error to throw back — a slow machine reporting after the
 * sweep gave up on it did nothing wrong — so it gets an answer of the same shape as a
 * first one, and the runner learns the outcome that actually stands rather than the one
 * it proposed. Zeroes are literal: this call wrote no finding, staged none, and
 * adjudicated nothing.
 */
async function recordedResult(
  tx: Db,
  runId: string,
  job: { id: string; cycleRunId: string; workerName: string },
): Promise<FinalizeResult> {
  const run = await tx.query.runs.findFirst({ where: eq(runs.id, runId) })
  // Losing the claim usually means someone else finalized it, but it also covers the run
  // having been deleted underneath us — same answer as the check before the transaction.
  if (!run) throw new Error(`no such run: ${runId}`)
  const current = await tx.query.jobs.findFirst({ where: eq(jobs.id, job.id) })

  const [ledger] = await tx
    .select({ outcome: coverage.outcome })
    .from(coverage)
    .where(and(eq(coverage.cycleRunId, job.cycleRunId), eq(coverage.workerName, job.workerName)))

  return {
    ok: true,
    alreadyFinalized: true,
    outcome: run.outcome as RunOutcome,
    jobState: (current?.state ?? 'failed') as JobState,
    findingsWritten: 0,
    staged: 0,
    adjudicated: [],
    suppressed: [],
    lapsed: [],
    // `abandoned` is what the sweep already calls a job that ended without the ledger
    // being told (§4.11), so a missing row is reported as that rather than guessed at.
    coverage: (ledger?.outcome ?? 'abandoned') as CoverageOutcome,
  }
}

/**
 * A re-sighting is not always just a repeat, and the difference matters per status:
 *
 *   fixed              -> reopen. The fix did not hold, or the bug regressed. Leaving it
 *                         `fixed` hides a confirmed-broken row from the one query the
 *                         review protocol tells every reviewer to run first.
 *   gated | overflow   -> reopen. Those mean triage set it aside, not that anyone
 *                         decided anything. A fresh sighting is new evidence.
 *   duplicate          -> hold. Somebody decided this row is another row's problem, and
 *                         a reviewer re-reporting it does not overrule that. The seen
 *                         count still bumps, so the pressure is visible without the row
 *                         nagging.
 *   open | triaged     -> unchanged.
 *
 * Found by ogun's own adversarial-review worker on its first real run.
 *
 * `wontfix` is no longer reachable here at all: a sighting of a dismissed finding is
 * decided by `decideSuppression` before this runs, and never arrives at the upsert. It
 * used to be held by this clause — which was right about the status and wrong about
 * everything else, because the same statement rewrote the row's title, body and severity
 * from tonight's report. A person's `status_reason` then answered a write-up that had
 * been silently replaced, and nothing anywhere recorded that a finding had been silenced.
 */
const reopenClause = sql`case
  when ${findings.status} in ('fixed', 'gated', 'overflow') then 'open'
  else ${findings.status}
end`

const reopenReasonClause = sql`case
  when ${findings.status} = 'fixed'
    then 'reopened: reported again after being marked fixed'
  when ${findings.status} in ('gated', 'overflow')
    then 'reopened: reported again after being set aside by triage'
  else ${findings.statusReason}
end`

/** Where a run's findings go, and — when it is not the graph's doing — why. */
type Destination = {
  /** True when the findings are kept out of the inbox and left in staging. */
  withheld: boolean
  /**
   * Set only when the withholding is this control plane's ignorance rather than the
   * graph's instruction: nothing is known to be coming to consolidate what was staged,
   * and the ledger has to say so rather than let the night read as a normal fan-in.
   */
  blind?: string
}

/**
 * Does anything downstream in this cycle run depend on this node? Read from the
 * definition rather than from the jobs, so it is true even before the dependent has been
 * released.
 *
 * From the run's frozen copy, not the live `cycles` row. This decides whether a
 * reviewer stages or publishes, and it is the more dangerous of the two live reads: drop
 * a reviewer from the cycle's `workers:` list while it is running, sync, and the run that
 * started as a staged input finishes as a direct publish — putting raw findings in the
 * inbox alongside whatever triage later consolidates, which is the exact outcome the
 * fan-in exists to prevent.
 *
 * Which is why not-knowing is answered with `withheld` and not with the default. This
 * returned a bare boolean, and every way of failing to read the graph came back `false` —
 * the same value a genuine standalone node gets, and `false` means publish. The guard was
 * choosing the one outcome it exists to prevent, in precisely the case where it had least
 * ground to. The two mistakes are not symmetric: withholding leaves the findings in
 * staging, which §4.12 keeps so that nothing a run reported is ever lost, and they can be
 * promoted once the graph is readable again; publishing puts raw findings in the inbox
 * beside triage's consolidated ones with nothing to tell them apart, and no later run
 * undoes that.
 */
async function destinationOf(db: Db, cycleRunId: string, nodeKey: string): Promise<Destination> {
  const cycleRun = await db.query.cycleRuns.findFirst({ where: eq(cycleRuns.id, cycleRunId) })
  /**
   * Not the same fact as an unreadable graph, and not answered as one.
   *
   * `jobs.cycle_run_id` is not null and cascades, so a job whose cycle run is gone cannot
   * exist, and neither can that job's run — `finalizeRun` would have thrown `no such run`
   * before reaching here. Missing therefore means the row went away between two reads in
   * one call, and every write below is about to fail on that same foreign key regardless.
   * So it joins the preconditions at the top of `finalizeRun` and names the invariant that
   * broke, instead of being quietly reinterpreted as a statement about the graph.
   */
  if (!cycleRun) throw new Error(`job's cycle run is gone: ${cycleRunId}`)

  const definition = cycleDefinitionSchema.safeParse(cycleRun.definition)
  if (!definition.success) {
    /**
     * Withheld — and the run still succeeds, which is the deliberate half.
     *
     * Failing the run instead would file it as `errored`, and in the coverage ledger that
     * already means "the reviewer produced nothing". This reviewer produced three
     * findings and they are in staging; giving those two nights the same name is the
     * collapse principle 6 exists to forbid, in the table whose entire job is keeping
     * "didn't run", "ran and found nothing" and "found something that was filtered"
     * apart. Failing would also discard the staged output and the run's note on the way
     * past, and latch the failure breaker against a worker that did nothing wrong — three
     * such nights and it stops being dispatched at all.
     *
     * So the run reports what it did, and the ledger carries the fault: `found`, with the
     * count, plus a reason separating a night withheld *for* triage from a night withheld
     * because nobody could read the graph. Never silent, and never published.
     */
    return {
      withheld: true,
      blind:
        `withheld from the inbox: this run's frozen cycle definition does not parse, so ` +
        `whether anything consumes ${nodeKey} could not be determined`,
    }
  }
  return { withheld: nodesWithDependents(definition.data).has(nodeKey) }
}

const gateSummary = (report: RunReport): string | undefined => {
  const failed = report.gates.filter((g) => !g.passed)
  if (failed.length === 0) return undefined
  return failed.map((g) => `${g.name}: ${g.detail ?? 'failed'}`).join('; ')
}

/**
 * `blind` is appended rather than substituted: both are true of the same row, and the
 * run's own account of itself is the one a reader came for.
 */
const coverageReason = (
  report: RunReport,
  gateFailed: boolean,
  blind?: string,
): string | undefined => {
  const own = gateFailed ? gateSummary(report) : (report.coverage.reason ?? report.detail)
  const parts = [own, blind].filter((p): p is string => Boolean(p))
  return parts.length > 0 ? parts.join('; ') : undefined
}


/**
 * What happened to one verdict. Refusals are returned rather than thrown: a single bad
 * adjudication must not discard a night's real work, and "triage tried to close
 * something that does not exist" is a fact about triage worth surfacing.
 */
export type AdjudicationOutcome = {
  fingerprint: string
  verdict: string
  applied: boolean
  /** Present when `applied` is false. */
  refused?: string
}

/**
 * Statuses a verdict may move a finding *to*.
 *
 * `wontfix` is not reachable from here and must not become so. It means a person looked
 * at a real problem and accepted it, and nothing that runs unattended at 3am should be
 * able to write that down on their behalf.
 */
const VERDICT_STATUS: Record<string, string> = {
  'still-applies': 'open',
  fixed: 'fixed',
  'no-longer-applicable': 'obsolete',
  'duplicate-of': 'duplicate',
}

async function applyAdjudications(
  tx: Db,
  projectId: string,
  report: RunReport,
): Promise<AdjudicationOutcome[]> {
  const verdicts = report.findings?.adjudications ?? []
  if (verdicts.length === 0) return []

  const known = await tx
    .select({ fingerprint: findings.fingerprint, status: findings.status })
    .from(findings)
    .where(eq(findings.projectId, projectId))
  const statusOf = new Map(known.map((f) => [f.fingerprint, f.status]))

  const out: AdjudicationOutcome[] = []
  for (const a of verdicts) {
    const refuse = (why: string): void => {
      out.push({ fingerprint: a.fingerprint, verdict: a.verdict, applied: false, refused: why })
    }

    const current = statusOf.get(a.fingerprint)
    if (current === undefined) {
      // The adjudicator was handed this inbox; naming something absent from it means it
      // invented the fingerprint, which is the same class of error as a hallucinated
      // citation and gets the same treatment.
      refuse('no such finding in this project')
      continue
    }

    /**
     * A `wontfix` is a decision a person made. Re-opening it, closing it, or merging it
     * away are all forms of overruling them, and the skills already say to treat it like
     * an ADR. Enforced here rather than only in prose.
     */
    if (current === 'wontfix') {
      refuse('wontfix is a human decision and is not adjudicable')
      continue
    }

    if (a.verdict === 'duplicate-of') {
      if (a.duplicateOf === a.fingerprint) {
        refuse('a finding cannot be a duplicate of itself')
        continue
      }
      const target = statusOf.get(a.duplicateOf)
      if (target === undefined) {
        refuse(`merge target ${a.duplicateOf} is not a finding in this project`)
        continue
      }
      // Otherwise a chain of merges can end nowhere, and the row a reader is sent to is
      // itself pointing somewhere else.
      if (target === 'duplicate') {
        refuse(`merge target ${a.duplicateOf} is itself a duplicate`)
        continue
      }
    }

    await tx
      .update(findings)
      .set({
        status: VERDICT_STATUS[a.verdict]!,
        statusReason: `${a.verdict}: ${a.reason}`,
        statusRun: report.runId,
        ...(a.verdict === 'duplicate-of' ? { duplicateOf: a.duplicateOf } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(findings.projectId, projectId), eq(findings.fingerprint, a.fingerprint)))

    // Keep the local view current, so two verdicts in one document that disagree about
    // the same finding cannot both look valid.
    statusOf.set(a.fingerprint, VERDICT_STATUS[a.verdict]!)
    out.push({ fingerprint: a.fingerprint, verdict: a.verdict, applied: true })
  }
  return out
}
