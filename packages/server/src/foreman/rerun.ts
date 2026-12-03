import { and, eq, inArray, isNotNull } from 'drizzle-orm'
import { schema } from '@ogun/core/db'
import type { Database, Db } from '@ogun/core/db'
import { cycleDefinitionSchema, isTerminal, type JobState } from '@ogun/core'
import { fleetCredentials } from './admission.ts'
import { admitWorker, markCoverage, probeReadiness } from './cycles.ts'
import { projectPolicies } from './policies.ts'

const { changes, coverage, cycleRuns, jobs, runs, workers } = schema

/**
 * Run one node of a cycle run again, on purpose, because a person said so.
 *
 * ### Why this is not a new cycle run
 *
 * The obvious shape was "emit again": take the ticket the first attempt was about and
 * start a second cycle run from it. It cannot be built, and the reason it cannot is the
 * reason this exists at all. `source_emissions` has a unique index on
 * `(project, external id)` and the insert *is* the claim — one ticket becomes one row
 * becomes one cycle run, at most once, ever (see `emit` in sources.ts). A second cycle run
 * for the same ticket would need either a second emission row, which postgres refuses, or
 * a second `cycleRunId` on the one row, which there is no column for and which would
 * break every reader that joins on it: `routes/jobs.ts` finds a revision's pull request by
 * `where cycleRunId = …` and takes the single row, and the Runs page finds a run's ticket
 * the same way.
 *
 * So a re-run creates nothing. It moves a job that has already been created back to
 * `queued`, inside the cycle run it was created in, with the prompt it was created with.
 * The ticket context survives because it was never anywhere else: `jobs.prompt` is the
 * resolved prompt and the ticket brief concatenated at creation (§5.1), and the emission's
 * `changeRequest` is still reached through `jobs.cycleRunId`, which does not move. The
 * ledger is not written to at all — not a row, not a column. One ticket, one emission, one
 * cycle run, and now two runs of one of its nodes, which is exactly what `runs` is keyed
 * to hold.
 *
 * ### Why this is not the retry loop the ledger refuses
 *
 * `emit` argues that a claim is never retried because "a row marked `failed` with the
 * error on it is a fact somebody can act on; a loop at 3am is not". That argument is about
 * *who*, and it survives here structurally rather than by intention:
 *
 *   - nothing in this process calls it. The poller does not, `scheduler.tick` does not,
 *     and the three sweeps in `sweep.ts` do not — `sweepStaleClaims` is explicit that a
 *     stale claim is "never silently retried". The only callers are an HTTP route and the
 *     CLI command that posts to it.
 *   - that route is admin-scoped (`scopeForPath` in auth.ts), so a runner's own token
 *     cannot reach it. A machine cannot re-run its own failure.
 *   - it takes no cadence, no count and no backoff, and there is nowhere to put one. A
 *     thing that retries has a schedule; this has an operator.
 *
 * The distinction the ledger comment draws is between a fact somebody acted on and a loop.
 * This is the acting.
 */

/** Whether a finished run may be run again, and the sentence to show when it may not. */
export type RerunVerdict = { allowed: true } | { allowed: false; reason: string }

/**
 * The line, drawn once, where both the UI that offers the button and the route that
 * honours it read it.
 *
 * Two rules, and between them they are the whole policy:
 *
 *   - **Not while it is still going.** A job that is queued, blocked, claimed or running
 *     has not finished, so there is no attempt to repeat — and re-queueing a claimed job
 *     would hand the same work to a second runner while the first is still inside it.
 *   - **Not once it has been handed over.** A `changes` row with a branch on it means a
 *     branch exists on the remote and, usually, a pull request pointing at it (ADR-0005).
 *     Running that job again produces a second patch, and that patch would land on a pull
 *     request somebody has already been asked to read. That is the one thing a re-run can
 *     do that cannot be undone from inside Ogun, so it is the one thing refused.
 *
 * **A draft is not a handover, which is the one case this rule had to give back.** The
 * publisher now opens a modifier's pull request while the gate is still judging it and
 * marks it ready only when the gate is satisfied (ADR-0009), so a `changes` row with a
 * branch is no longer evidence that anybody was told. Refusing on it would withdraw the
 * button from exactly the runs whose remedy it is: an `unproved` run is a reviewer that
 * lost its connection, "running the job again is usually the whole repair", and under the
 * old reading every one of them would now arrive here with a branch and be refused.
 *
 * What makes it safe is that the publisher already handles its own branch rather than
 * duplicating it: `collisionVerdict` recognises a branch this job published and still owns
 * — proven against `changes.head_sha` — and updates it in place under a lease, which is
 * the same thing a second round of one run does. So a re-run of a job whose draft was
 * never handed over moves that draft forward. If a person has pushed to it since, the
 * lease refuses and nothing is lost.
 *
 * Note what else is deliberately *not* refused. A `dispatched` run whose `changes` row has
 * no branch is work that was done and that nobody can see — the publisher refused, or
 * never ran — and `runPublishedSchema` already calls that "exactly the state a retry
 * starts from". A `declined` run is not refused either: declining is a result, and nothing
 * outside Ogun was told about it, so asking the worker again after the ticket was rewritten
 * is an ordinary thing to want. And an `approved` reviewer may run again, because findings
 * are keyed by fingerprint and a second sighting increments a count rather than filing a
 * duplicate.
 *
 * Asked of the *job* rather than of the run, which is why `publishedAs` is the published
 * change of **any** run of it. Run one fails, the re-run publishes: the first run's row
 * still says `error`, and offering a button on it would open the second pull request this
 * function exists to prevent.
 */
export function rerunVerdict(input: {
  jobState: string
  /**
   * What any run of this job was published as, or null for a job that published nothing.
   *
   * `draft` is what decides it, and it is a fact about the *run* that published rather
   * than about the row: a pull request is a draft exactly while its run is not recorded
   * `dispatched`, because that is the outcome `markReady` waits for. A column saying so
   * would be a second answer to one question, able to disagree with the outcome beside
   * it.
   */
  publishedAs: { ref: string; draft: boolean } | null
}): RerunVerdict {
  if (!isTerminal(input.jobState as JobState)) {
    return {
      allowed: false,
      reason:
        `this job is ${input.jobState}, so it has not finished — there is nothing to do ` +
        'again yet. Cancel it, or wait for it.',
    }
  }
  if (input.publishedAs !== null && !input.publishedAs.draft) {
    return {
      allowed: false,
      reason:
        `this work was published as ${input.publishedAs.ref}. Running it again would ` +
        'produce a second patch for one piece of work, landing on a pull request somebody ' +
        'has already been asked to read — so it is refused. Ask for another revision on ' +
        'the pull request itself, which is what the revision source is for.',
    }
  }
  return { allowed: true }
}

/**
 * What each of these jobs has already been published as, and whether anybody was handed
 * it.
 *
 * Keyed by job and not by run, because the rule is about the job — see `rerunVerdict`. One
 * query for a page of rows rather than one per row, the same way the runs list reads
 * findings counts and the fleet.
 *
 * The publishing run's `outcome` comes back with it, because "is it still a draft" is that
 * outcome and nothing else: `markReady` runs only on a `dispatched` one. A job with two
 * published runs — a first attempt that was refused and a re-run that was accepted —
 * resolves to the handed-over one whichever order the rows arrive in, because that is the
 * one that forbids a third attempt.
 */
export async function publishedByJob(
  db: Db,
  jobIds: string[],
): Promise<Map<string, { ref: string; draft: boolean }>> {
  if (jobIds.length === 0) return new Map()
  const rows = await db
    .select({
      jobId: runs.jobId,
      outcome: runs.outcome,
      branch: changes.branch,
      prUrl: changes.prUrl,
    })
    .from(changes)
    .innerJoin(runs, eq(runs.id, changes.runId))
    .where(and(inArray(runs.jobId, jobIds), isNotNull(changes.branch)))

  const byJob = new Map<string, { ref: string; draft: boolean }>()
  for (const r of rows) {
    // The pull request where there is one, because that is the thing a person can go and
    // look at; the branch is the fact underneath it and is what `isNotNull` filtered on.
    const found = { ref: r.prUrl ?? r.branch ?? 'a branch', draft: r.outcome !== 'dispatched' }
    const existing = byJob.get(r.jobId)
    if (existing && !existing.draft) continue
    byJob.set(r.jobId, found)
  }
  return byJob
}

export type RerunResult =
  | {
      ok: true
      runId: string
      jobId: string
      cycleRunId: string
      nodeKey: string
      workerName: string
      /**
       * The nodes behind this one that were put back to `blocked`, so the caller can say
       * what else is going to happen. Empty for a leaf, and for a node whose dependents
       * were skipped for some other reason.
       */
      reopened: string[]
    }
  | { ok: false; status: 404 | 409; reason: string }

/**
 * Queue the job that produced `runId` again.
 *
 * The run is the handle rather than the job because a run is what a person is looking at
 * when they decide to do this — it is the page that said *"this run failed before
 * producing anything"* — and because a job with no run has nothing to repeat.
 *
 * **One node, not the cycle.** A `ticket` cycle is scope → plan → implement, and when
 * `implement` fails the two nodes in front of it succeeded: re-running them spends an
 * agent's time and the project's money to produce a plan that is already in the database,
 * and `implement` would read the new one rather than the one it was about to build. The
 * node is the unit of work, so the node is the unit of repetition. What a re-run of the
 * whole graph would be good for — a cycle whose shape or prompts have changed since —
 * `ogun trigger` already does, and a fresh cycle run is the honest thing to call it.
 *
 * The nodes *behind* the failed one are a different matter and are handled here: a
 * dependent the release pass skipped because this node did not succeed goes back to
 * `blocked`, so a successful retry releases it. Without that, re-running `scope` on a
 * ticket pipeline succeeds and nothing happens, which is the most surprising outcome
 * available. Only the ones the ledger says were blocked *by a dependency* — a node
 * admission refused is refused for a reason this changes nothing about.
 */
export async function rerunRun(db: Database, runId: string): Promise<RerunResult> {
  const [row] = await db
    .select({ run: runs, job: jobs, cycleRun: cycleRuns })
    .from(runs)
    .innerJoin(jobs, eq(jobs.id, runs.jobId))
    .innerJoin(cycleRuns, eq(cycleRuns.id, jobs.cycleRunId))
    .where(eq(runs.id, runId))
    .limit(1)
  if (!row) return { ok: false, status: 404, reason: `no such run: ${runId}` }

  const published = await publishedByJob(db, [row.job.id])
  const verdict = rerunVerdict({
    jobState: row.job.state,
    publishedAs: published.get(row.job.id) ?? null,
  })
  if (!verdict.allowed) return { ok: false, status: 409, reason: verdict.reason }

  /**
   * The worker row, which is nullable on a job on purpose: `workers.id` is set to null
   * when that worker leaves config.yaml, so history stays readable (§4.4). A job in that
   * state cannot be claimed either — the claim query inner-joins `workers` — so saying so
   * beats queueing something nothing will ever pick up.
   */
  const worker = row.job.workerId
    ? await db.query.workers.findFirst({ where: eq(workers.id, row.job.workerId) })
    : undefined
  if (!worker) {
    return {
      ok: false,
      status: 409,
      reason:
        `"${row.job.workerName}" is no longer a worker of this project, so there is ` +
        'nothing to run. Put it back in .ogun/config.yaml and `ogun project sync`, then ' +
        'trigger it — the old job cannot be revived into a worker that does not exist.',
    }
  }

  /**
   * Admission, again, on the terms the cycle run itself passed — `admitWorker` is the
   * function `startCycleRun` uses and the comment there says why it is shared. A re-run
   * that skipped it would be a second path into the queue: an open failure breaker, a
   * worker somebody has since disabled, or a fleet whose tokens have all lapsed would each
   * be bypassed by a button.
   *
   * A refusal is returned rather than recorded. The ordinary admission refusal writes a
   * `skipped` job and a `refused` coverage row because nobody is watching at 3am; here
   * somebody is, and they get the sentence immediately. Overwriting the recorded `failed`
   * with `skipped` would also destroy the fact that this job ran and crashed, in exchange
   * for one the caller has just been told.
   */
  const { policies } = await projectPolicies(db, row.job.projectId)
  const readiness =
    worker.permissions === 'modifier'
      ? await probeReadiness(db, row.job.projectId)
      : undefined
  const admitted = await admitWorker(
    db,
    worker,
    policies,
    readiness,
    await fleetCredentials(db),
  )
  if (!admitted.allowed) {
    return {
      ok: false,
      status: 409,
      reason: `admission refuses this job: ${admitted.reason}`,
    }
  }

  const definition = cycleDefinitionSchema.parse(row.cycleRun.definition)
  const downstream = descendants(definition, row.job.nodeKey)

  const reopened = await db.transaction(async (tx) => {
    /**
     * The cycle run first, and inside the transaction with the job.
     *
     * A cycle run that ended was graded by `finalizeCycleIfDone`, whose write is guarded
     * by `where state = 'running'` — so a cycle left on `failed` would keep that grade
     * forever however the retry went, and the Runs page would show a succeeded node inside
     * a failed batch. Reopening it is not erasing a fact: the grade is *derived* from its
     * jobs every time it is computed, and the attempt that failed keeps its own `runs` row
     * with its outcome and its error on it. What is being undone is a conclusion, not
     * evidence.
     *
     * Both writes in one transaction because `reconcileStalledCycles` runs every minute
     * and would re-close a cycle it found reopened with nothing in flight — a window of
     * one statement, in which the retry would end up inside a `failed` batch again.
     */
    if (row.cycleRun.state !== 'running') {
      await tx
        .update(cycleRuns)
        .set({ state: 'running', endedAt: null })
        .where(eq(cycleRuns.id, row.cycleRun.id))
    }

    await tx
      .update(jobs)
      .set({
        state: 'queued',
        availableAt: new Date(),
        /**
         * Cleared, both of them. They are the record of the claim that failed, and a
         * queued job carrying the name of the machine that last held it is a job the
         * stale-claim sweep reads as claimed — `sweepStaleClaims` selects on `claimedAt`
         * and would fail this one again the moment it is older than the timeout.
         *
         * `attempts` is deliberately *not* reset: it counts claims of this job by a
         * runner, which is a number that only ever goes up, and the retry is one more.
         */
        claimedBy: null,
        claimedAt: null,
      })
      .where(eq(jobs.id, row.job.id))

    await markCoverage(tx, row.cycleRun.id, row.job, {
      outcome: 'pending',
      reason: 'queued again by hand after the first attempt failed',
    })

    /**
     * The dependents, read as the ledger has them rather than inferred.
     *
     * `jobs.state` cannot answer the first question on its own: an admission refusal and a
     * dependency that did not succeed both land on `skipped`, and only one of them is
     * something a successful retry ought to unblock. `coverage.outcome` is where the two
     * were kept apart on the way in — `refused` against `blocked` — which is the coverage
     * ledger being read for exactly what it was built for. A node with no coverage row at
     * all is left alone: nothing is known about why it did not run, and guessing in the
     * releasing direction is the direction that runs work somebody stopped.
     */
    if (downstream.length === 0) return []
    const all = await tx
      .select({ job: jobs, outcome: coverage.outcome })
      .from(jobs)
      .leftJoin(
        coverage,
        and(eq(coverage.cycleRunId, row.cycleRun.id), eq(coverage.workerName, jobs.workerName)),
      )
      .where(eq(jobs.cycleRunId, row.cycleRun.id))
    const byNode = new Map(all.map((r) => [r.job.nodeKey, r]))

    /**
     * To a fixed point, and only for a dependent whose *every* dependency this re-run
     * actually answers for — which is either the node being run again, a node being
     * reopened with it, or one that already succeeded.
     *
     * The first draft reopened everything downstream, and it was wrong in the shape that
     * is hardest to see: on scope → plan → implement with `plan` refused at admission,
     * re-running `scope` would put `implement` back to `blocked` even though `plan` is
     * never going to run. The next release pass re-skips it, so the node flaps, and in
     * between it reads as "waiting on plan — already finished" on the Runs page. A node
     * this re-run cannot reach must simply be left where the first attempt left it.
     *
     * The bound is the node count, for `releaseDependents`' reason: each pass adds at
     * least one node or stops, and anything past that many passes means a pass is
     * reporting work it did not do.
     */
    const reopening = new Set<string>([row.job.nodeKey])
    for (let pass = 0; pass < all.length; pass++) {
      let added = false
      for (const nodeKey of downstream) {
        if (reopening.has(nodeKey)) continue
        const candidate = byNode.get(nodeKey)
        if (!candidate || candidate.job.state !== 'skipped') continue
        if (candidate.outcome !== 'blocked') continue
        const answered = definition.edges
          .filter((e) => e.to === nodeKey)
          .every(
            (e) => reopening.has(e.from) || byNode.get(e.from)?.job.state === 'succeeded',
          )
        if (!answered) continue
        reopening.add(nodeKey)
        added = true
      }
      if (!added) break
    }

    const moved: string[] = []
    for (const nodeKey of downstream) {
      if (!reopening.has(nodeKey)) continue
      const dependent = byNode.get(nodeKey)!
      await tx.update(jobs).set({ state: 'blocked' }).where(eq(jobs.id, dependent.job.id))
      await markCoverage(tx, row.cycleRun.id, dependent.job, {
        outcome: 'pending',
        reason: `waiting on ${row.job.nodeKey} again, which is being run a second time`,
      })
      moved.push(nodeKey)
    }
    return moved
  })

  return {
    ok: true,
    runId,
    jobId: row.job.id,
    cycleRunId: row.cycleRun.id,
    nodeKey: row.job.nodeKey,
    workerName: row.job.workerName,
    reopened,
  }
}

/**
 * Every node this one reaches, however far, in the graph this run was created from.
 *
 * The frozen `cycle_runs.definition` and never the live `cycles` row, for the reason
 * `releasePass` gives: `ogun project sync` rewrites the live one, and reopening a node
 * that this run never had a job for would queue nothing and report that it had.
 *
 * Breadth-first with a seen set rather than a recursive walk, because `cycleSugarSchema`
 * does not promise the graph is acyclic and a cycle in it would otherwise be a stack
 * overflow inside the request that re-runs a job.
 */
function descendants(
  definition: { edges: Array<{ from: string; to: string }> },
  from: string,
): string[] {
  const seen = new Set<string>()
  const queue = [from]
  while (queue.length > 0) {
    const node = queue.shift()!
    for (const edge of definition.edges) {
      if (edge.from !== node) continue
      if (seen.has(edge.to) || edge.to === from) continue
      seen.add(edge.to)
      queue.push(edge.to)
    }
  }
  return [...seen]
}
