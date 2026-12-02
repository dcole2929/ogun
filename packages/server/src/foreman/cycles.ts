import { and, eq, inArray } from 'drizzle-orm'
import { schema } from '@ogun/core/db'
import type { Db } from '@ogun/core/db'
import {
  cycleDefinitionSchema,
  isTerminal,
  workerRequirements,
  type ControlPlanePolicies,
  type CycleDefinition,
  type JobState,
  type WorkerConfig,
} from '@ogun/core'
import {
  admit,
  modifierReadiness,
  probeProject,
  type AdmissionVerdict,
  type FleetCredentials,
  type ModifierReadiness,
} from './admission.ts'
import { projectPolicies } from './policies.ts'
import {
  announceWithheld,
  queueBrake,
  type QueueBrake,
  type WithheldNotice,
} from './backpressure.ts'

const { coverage, cycleRuns, cycles, jobs, projects, runs, skills, workers } = schema

export type StartCycleRunInput = {
  cycleId: string
  trigger: string
  /** Per-node prompt override, keyed by node key. Used by a manual trigger. */
  promptOverrides?: Record<string, string>
  /**
   * Per-node text *appended* to whatever the prompt layers resolved to, keyed by node key.
   * What a source hands the entry node: the ticket (§4.13, ADR-0013).
   *
   * §5.1 says a source "may override" the prompt, and this is the one place the
   * implementation deliberately does not do what that sentence says. The resolved prompt
   * is the sentence naming the skill — *"Use the scope-evaluation skill."* — and replacing
   * it with ticket text leaves the agent holding a feature request and no idea what it has
   * been asked to do about it. Rebuilding that sentence inside the source would put a
   * second copy of the layering rule somewhere it can drift from this one.
   *
   * So the layers decide *what to do* and this decides *what to do it to*, and the job's
   * prompt is the two concatenated. A manual trigger still overrides outright, which is
   * what a person typing a prompt means.
   */
  promptContext?: Record<string, string>
  /**
   * What the project can offer a modifier (§4.3). Established by this function from the
   * disk when omitted; a seam, because a test that has to lay out a real repository to
   * assert an admission rule is a test about filesystems.
   */
  modifierReadiness?: ModifierReadiness
  /**
   * What the fleet's runners last reported about their own credentials (§4.3), for the
   * preflight that refuses a job no live machine could authenticate.
   *
   * Established by the caller and — unlike `modifierReadiness` — deliberately *not*
   * established here when it is missing. Every trigger passes through this function,
   * including the twenty-odd tests that call it directly; those tests are about graph
   * shape and admission arithmetic, and a default would make each of their outcomes
   * depend on which rows happen to be in `runners`. That was a sharper edge when this read
   * a file — green on a laptop somebody used this morning, red on CI — and it is a milder
   * one now, but the reason holds: a test that has to stand up a live runner with a fresh
   * credential report to assert something about edges is a test about fixtures.
   *
   * The two production callers — `scheduler.ts` for cron and `routes/trigger.ts` for a
   * manual run — pass it. Omitting it means the credential guard does not run, which is
   * the documented open case: the gateway's `502 no_credential` and the provider's 401
   * are still there behind it.
   */
  credentials?: FleetCredentials
  /**
   * A person is waiting for this one, so the enqueue brake does not apply to it.
   *
   * `ogun trigger` and the UI's run button are the callers that set it, and the exemption
   * is the whole reason the flag exists rather than being read off `trigger`. Somebody who
   * has just built the missing image and wants to see a job move is the one caller whose
   * work is *not* another copy of what is already queued — they are testing whether the fix
   * took — and a brake that answers them "withheld" is a brake they will go and remove. A
   * person is also bounded by their own patience, which is exactly the property cron and a
   * source poll lack: those two can repeat the same unservable batch every night for a
   * month, which is the accumulation `queueBrake` exists to stop.
   *
   * Explicit rather than inferred from the trigger string. `trigger` is a label for the
   * ledger — `cron`, `cron:missed`, `source:<name>`, `manual` — and a guard that switched
   * itself off by matching one of those values would be one `rerun` or `replay` away from
   * silently exempting an automated path. Defaulting to braked is the direction to be wrong
   * in: a missing flag means a halt that somebody notices, not an unbounded queue nobody
   * does.
   */
  byHand?: boolean
}

/**
 * Create a CycleRun and its jobs. Entry nodes (no incoming edges) go straight to
 * `queued`; everything else starts `blocked` and is released as its dependencies go
 * terminal.
 *
 * Admission runs here, before a job is ever queued. A refused node still gets a job row
 * in `skipped` and a coverage row saying why — principle 6: "didn't run" must be a
 * recorded fact, not an absence.
 *
 * The enqueue brake runs here too, after admission and for the same reason in the same
 * place: a node withheld because this project's queue is already `WITHHOLD_AFTER_BATCHES`
 * deep in work nothing can claim is written `skipped` with a `withheld` coverage row,
 * rather than becoming one more copy of a job that cannot start (§4.3, `queueBrake`).
 */
export async function startCycleRun(
  db: Db,
  input: StartCycleRunInput,
): Promise<{ cycleRunId: string; jobIds: string[] }> {
  const cycle = await db.query.cycles.findFirst({ where: eq(cycles.id, input.cycleId) })
  if (!cycle) throw new Error(`no such cycle: ${input.cycleId}`)

  const definition = cycleDefinitionSchema.parse(cycle.definition)
  const byName = await resolveWorkers(db, cycle.projectId, definition)
  const skillPrompts = await resolveSkillPrompts(db, cycle.projectId)

  /**
   * The slug, because a modifier's requirements name this project's image
   * (`projectImageLabel`) and the slug is the only key both ends can see — the control
   * plane stores it, the runner advertises it, and neither has a filesystem opinion in
   * common (see `projectImage`).
   *
   * A throw rather than a fallback. Every other read here is keyed on the same
   * `projectId`, so a cycle whose project has gone is a graph that cannot be run at all;
   * defaulting the slug would quietly stamp a requirement no machine could ever match.
   */
  const project = await db.query.projects.findFirst({ where: eq(projects.id, cycle.projectId) })
  if (!project) throw new Error(`cycle ${cycle.id} belongs to no project`)

  /**
   * Established once, here, and only when the graph actually contains a modifier.
   *
   * Once because it is a property of the project rather than of a node, and here because
   * it reads the disk — a probe inside the transaction below would hold a write
   * transaction open across filesystem I/O, and would repeat it per node for an answer
   * that cannot differ between them.
   */
  const readiness = [...byName.values()].some((w) => w.permissions === 'modifier')
    ? (input.modifierReadiness ?? (await probeReadiness(db, cycle.projectId)))
    : undefined

  /**
   * The project's own policies, read once for the same reason readiness is: they are a
   * property of the project, not of a node, and every node in this graph belongs to one
   * project. Read outside the transaction so a write transaction is not held open across
   * a lookup none of the writes depend on.
   *
   * Control-plane half only — `ControlPlanePolicies`, not `Policies`. The publisher's
   * `maxOpenPullRequests` and the sandbox's `allowSandboxDowngrade` are read by the runner
   * from the git blob at the pinned base, because a modifier can write to its checkout
   * (§4.6, ADR-0009); admission has no business holding a second copy of either, and the
   * type is what stops one appearing here later.
   */
  const { policies } = await projectPolicies(db, cycle.projectId)

  /**
   * The queue this project has already been handed, read once and outside the transaction
   * on the same terms as readiness and policies above: it is a property of the project
   * rather than of a node, every node here belongs to one project, and a brake re-read per
   * node would let a claim landing mid-graph produce a run whose nodes disagree about the
   * same backlog.
   *
   * Outside *and before* the transaction is also what keeps a wide cycle from tripping
   * itself — the nodes about to be inserted are not in the snapshot, so four modifiers
   * waiting on one image count as the one occasion they are.
   */
  const brake = input.byHand ? undefined : await queueBrake(db, cycle.projectId)
  const withheld: WithheldNotice['nodes'] = []

  const created = await db.transaction(async (tx) => {
    const [cycleRun] = await tx
      .insert(cycleRuns)
      .values({
        cycleId: cycle.id,
        // Frozen here, so everything downstream reads the graph this run began with
        // rather than a `cycles` row that `ogun project sync` can rewrite mid-flight.
        cycleName: cycle.name,
        definition,
        trigger: input.trigger,
        state: 'running',
      })
      .returning()
    if (!cycleRun) throw new Error('failed to create cycle run')

    const jobIds: string[] = []
    for (const node of definition.nodes) {
      const worker = byName.get(node.worker)
      /**
       * `reindexProject` refuses a definition naming a worker the file does not define,
       * so by the time a cycle is stored this cannot be a typo anyone can go and fix.
       * Reaching it means a graph written before that check existed, or a worker row that
       * went missing some other way — a fault of ours, and it stays a 500. Kept because
       * the alternative is a run whose jobs reference nothing.
       */
      if (!worker) throw new Error(`cycle references unknown worker: ${node.worker}`)

      const dependsOn = definition.edges.filter((e) => e.to === node.key).map((e) => e.from)
      const verdict = await admitWorker(tx, worker, policies, readiness, input.credentials)

      /**
       * What a machine would have to advertise to claim this node, computed before the
       * insert rather than inside it because the brake is a question about it. See the
       * `requires` column below for why it is snapshotted onto the job at all.
       */
      const requires = workerRequirements(
        {
          runtime: worker.runtime as WorkerConfig['runtime'],
          sandbox: worker.sandbox as WorkerConfig['sandbox'],
          /**
           * `permissions` and `bootstrap:` are here because a modifier that runs in the
           * project's image requires a machine that has built it, and those two are what
           * decide whether this worker is one (`needsProjectImage`). Both come from the
           * same places admission reads them from, so the queue and the refusal cannot
           * disagree about what kind of worker this is.
           */
          permissions: worker.permissions as WorkerConfig['permissions'],
          ...bootstrapOf(worker.config),
          ...requiresOf(worker.config),
        },
        project.slug,
      )

      /**
       * The brake, asked **after** admission, only of a node admission allowed, and only of
       * a node that would be enqueued *now*.
       *
       * After admission because several refusals can be true at once and the order decides
       * which sentence a person is left holding — the same reasoning the modifier gates
       * above are ordered by. A worker whose breaker is open or whose credential has lapsed
       * has a problem of its own, and telling that reader about a backed-up queue would send
       * them to a machine to install a capability the worker could still not use.
       *
       * Not folded *into* `admit`, though it ends in the same job state. `admit` answers
       * "may this worker run at all", from the worker, the project's policies and the
       * fleet's credentials; this answers "should Ogun make more of this", from the queue and
       * the job's own requirements — which `admit` has never been given and would have to
       * grow a parameter and a scope to hold.
       *
       * And only entry nodes, because a node with dependencies is not being enqueued here:
       * it is written `blocked`, and whether it is ever handed to the queue is decided hours
       * later by `releasePass`, which asks the brake itself. Judging it now would be judging
       * it on a fleet and a queue that have nothing to do with the moment it is released —
       * and it would overwrite the sentence that matters when its dependency *declines*,
       * which is a fact that has not happened yet. A ticket pipeline whose evaluator refuses
       * the work has to read "dependency scope declined the work" on the nodes behind it, not
       * "the queue is backed up".
       */
      const braked =
        verdict.allowed && dependsOn.length === 0 ? brake?.verdict(requires) : undefined
      if (braked) withheld.push({ worker: worker.name, ...braked })

      const state: JobState =
        !verdict.allowed || braked ? 'skipped' : dependsOn.length ? 'blocked' : 'queued'
      /**
       * The prompt layers, most specific first (§5.1). The skill's own `default_prompt`
       * from its agents/*.yaml is the base — it was being stored by sync and then never
       * read, so a skill that declared anything other than the obvious one-liner had it
       * silently ignored.
       */
      const resolved =
        input.promptOverrides?.[node.key] ??
        node.prompt ??
        (worker.config as { prompt?: string }).prompt ??
        skillPrompts.get(worker.skillRef) ??
        `Use the ${worker.skillRef} skill.`
      // Appended, never substituted — see `promptContext`. Blank line between, because the
      // two halves are written by different authors and run together they read as one
      // sentence that trails off.
      const context = input.promptContext?.[node.key]
      const prompt = context ? `${resolved}\n\n${context}` : resolved

      const [job] = await tx
        .insert(jobs)
        .values({
          cycleRunId: cycleRun.id,
          workerId: worker.id,
          workerName: worker.name,
          projectId: cycle.projectId,
          nodeKey: node.key,
          prompt,
          dependsOn,
          /**
           * The columns *and* the stored config. `workerRequirements` used to live in
           * this file and take only `{runtime, sandbox}`, so a worker's `requires:` — a
           * field the schema documents, sync stores, the API returns and the UI is
           * careful to preserve through a PATCH — reached the queue as nothing at all.
           *
           * Snapshotted onto the job rather than looked up at claim time for the same
           * reason `prompt` and `workerName` are: the claim query is a single statement
           * against `jobs`, and a run's requirements must be the ones it was created
           * with rather than whatever `ogun project sync` wrote since.
           *
           * Stored even on a node the brake withheld, which never reaches a claim query:
           * the row is the record of what this node *would* have needed, and it is what
           * makes "three batches waiting on this label" readable off the queue later.
           *
           * Computed once above rather than here, because the brake asks a question about
           * this same list before the insert happens — two call sites would be two
           * answers one edit apart.
           */
          requires,
          state,
        })
        .returning()
      if (!job) throw new Error('failed to create job')
      jobIds.push(job.id)

      await tx.insert(coverage).values({
        cycleRunId: cycleRun.id,
        workerId: worker.id,
        workerName: worker.name,
        selected: true,
        ran: false,
        // `pending`, not `not-selected`: this worker *was* selected. The row exists
        // from the moment the batch does so a crashed run leaves evidence it was
        // supposed to happen, but calling it not-selected would be a false entry in
        // the one table whose entire job is to be true (principle 6).
        //
        // `withheld` is kept apart from `refused` because the two send a reader to
        // different places: `refused` is a verdict about this worker and its remedy is on
        // the Workers page, while a withheld node has nothing wrong with it and the remedy
        // is a capability on a machine. This is also the only evidence the batch that did
        // not happen leaves behind — the jobs it would have duplicated are at least
        // visible on the Runs page; a cycle that quietly enqueued nothing is not.
        outcome: braked ? 'withheld' : verdict.allowed ? 'pending' : 'refused',
        ...(braked ? { reason: braked.reason } : verdict.allowed ? {} : { reason: verdict.reason }),
      })
    }

    return { cycleRunId: cycleRun.id, jobIds }
  })

  /**
   * The sweep that `finalize` does after a job ends, done once here for the jobs that
   * ended before they began.
   *
   * Admission runs above — and the brake beside it — and a node that either of them stops
   * is written straight to `skipped`: a terminal state, reached without any job ever
   * finishing. `releaseDependents` is called
   * from exactly one place, `finalizeRun`, and that place is only reached by a job that
   * *ran*. So a cycle whose entry node was refused left every node behind it on `blocked`
   * with nothing in the system that would ever look at them again, and the cycle run
   * itself on `running` with no end. That is what the three oldest stuck runs on this
   * machine are: September, a credential that had lapsed, `scope` refused at admission,
   * and `plan` waiting on it ever since.
   *
   * Outside the transaction deliberately. These two read and write the same rows the
   * transaction just created, and they are idempotent — re-running them on an already
   * swept cycle moves nothing — so the cost of doing them after the commit is a window in
   * which a refused cycle looks briefly unresolved, against holding a write transaction
   * open across a second graph walk. A crash inside that window leaves exactly the state
   * this function exists to repair, which the boot-time reconciliation then picks up.
   */
  await releaseDependents(db, created.cycleRunId)
  await finalizeCycleIfDone(db, created.cycleRunId)

  /**
   * Say it out loud, once per batch rather than once per node, on the one seam a channel
   * can be put behind later (`announceWithheld`).
   *
   * After the commit and never inside the transaction: the coverage rows are the durable
   * record and the message is a courtesy, so a notifier that throws or blocks must not be
   * able to roll back a cycle run. Guarded here for the same reason — a cycle that ran is
   * not undone by failing to talk about it.
   *
   * The project is looked up only on this path. Every other caller of this function needs
   * the id and not the slug, and a query on the happy path to label a message that is
   * usually not sent is a query for nothing.
   */
  if (withheld.length > 0) {
    try {
      const project = await db.query.projects.findFirst({
        where: eq(projects.id, cycle.projectId),
        columns: { slug: true },
      })
      announceWithheld({
        project: project?.slug ?? cycle.projectId,
        cycle: cycle.name,
        nodes: withheld,
      })
    } catch (err) {
      console.error('[foreman] could not report withheld nodes', err)
    }
  }
  return created
}

/**
 * Admission for one stored worker — the question every path into the queue has to ask in
 * the same words.
 *
 * It was the body of the loop above and is now a function because `rerunRun` asks it
 * too. §4.13's claim that there is no second path into the queue holds only while the two
 * callers ask *identically*: a re-run admitted on easier terms than the cycle run it
 * belongs to would be a way to get an open breaker, a disabled worker or a project with
 * no image past the guard, by hand, with no record of having done so.
 *
 * Everything it reads apart from `enabled` comes out of `workers.config`, which is the
 * whole parsed worker — so the two guarded spreads below are the single place that
 * decides what a field a worker never declared means. A second copy of them is where the
 * two paths would start disagreeing about a modifier's timeout.
 */
export async function admitWorker(
  db: Db,
  worker: typeof workers.$inferSelect,
  policies: ControlPlanePolicies,
  readiness: ModifierReadiness | undefined,
  credentials: FleetCredentials | undefined,
): Promise<AdmissionVerdict> {
  // Not a reason `admit` could give: a disabled worker is a declaration in config.yaml
  // rather than a judgement about this minute, and it is checked before the queries.
  if (!worker.enabled) return { allowed: false, reason: 'worker disabled' }
  return admit(
    db,
    {
      id: worker.id,
      permissions: worker.permissions,
      // The runtime decides *which* credential has to be alive, and the timeout decides
      // for how long — a worker permitted to run for two hours needs more of a token left
      // than one capped at ten minutes.
      runtime: worker.runtime,
      ...timeoutOf(worker.config),
      // The exemption from `modifierReadiness`, out of the stored config for the same
      // reason `timeoutMs` is: `workers.config` is the whole parsed worker, so a worker
      // indexed before this field existed simply has none — which is also what every
      // ordinary worker has, and is the direction that refuses.
      ...bootstrapOf(worker.config),
    },
    policies,
    readiness,
    credentials,
  )
}

/**
 * The nodes of this cycle run whose worker judged the work and refused it (§4.13).
 *
 * Read from `runs` rather than inferred from `jobs`, because `jobs.state` deliberately does
 * not carry it: a declined job is `skipped`, the same value an admission refusal gets, and
 * which of the two it was lives on the run (see `finalizeRun`). One join is the price of
 * not putting a scheduling state machine in charge of explaining why a worker said no.
 */
async function declinedNodes(db: Db, cycleRunId: string): Promise<Set<string>> {
  const rows = await db
    .select({ nodeKey: jobs.nodeKey })
    .from(runs)
    .innerJoin(jobs, eq(runs.jobId, jobs.id))
    .where(and(eq(jobs.cycleRunId, cycleRunId), eq(runs.outcome, 'declined')))
  return new Set(rows.map((r) => r.nodeKey))
}

/**
 * Release is per-node, not per-stage: a node unlocks as soon as *its* dependencies are
 * terminal, not when the whole preceding stage finishes. Otherwise a slow reviewer
 * stalls everything behind it (§5.1).
 *
 * **A decline blocks its dependents whatever the edge says, and `degrade` does not
 * override it.** `degrade` answers one question — *what if this node broke?* — and triage
 * running over three of four reviewers is the answer it was written for. A scope evaluator
 * refusing a ticket did not break; it produced the result it exists to produce, and that
 * result is an instruction about the rest of the graph. "Carry on without them" and "carry
 * on against them" are not the same permission.
 *
 * Left to the edge, this would be silent and unrecoverable in the one direction that
 * matters. `cycleSugarSchema` defaults `onDepFailure` to `degrade` — right for the fan-in
 * it was written for — so the obvious ticket pipeline, `workers: [scope-a-ticket], then:
 * plan`, would plan and implement a ticket its own evaluator had just refused, and open a
 * draft pull request with the decline sitting in the ledger saying it should not exist.
 * Nobody writing that config would see the bug in it.
 */
/**
 * **To a fixed point, because one pass only ever resolves one layer.**
 *
 * `releasePass` reads the jobs table once and then walks that snapshot, so a node whose
 * dependency the same pass has just marked terminal still looks blocked to it. With two
 * nodes nothing notices. With three it strands the tail every time, and the shape it
 * strands in is the worst one available: `implement` sitting on `blocked` forever, which
 * the Runs page renders as "waiting on a dependency" — the same sentence it shows for a
 * job that is about to run.
 *
 * Found in production on a ticket pipeline. `scope` declined a ticket, the pass released
 * from `scope` and correctly skipped `plan`, and `implement` — one edge further out —
 * was never looked at again, because the only thing that calls this is a *job finishing*
 * and no job was ever going to finish. Eleven jobs and twenty-seven cycle runs had
 * accumulated like that, the oldest from two months earlier, every one of them reported
 * as still running.
 *
 * The bound is the job count rather than `while (changed)`: each pass moves at least one
 * job out of `blocked` or stops, and a graph has finitely many nodes, so anything beyond
 * that many passes means a pass is reporting work it did not do. Looping forever on that
 * would hang the request that finalized a job; stopping leaves the cycle in exactly the
 * state this function was called to fix, which is at least the state it was already in.
 */
export async function releaseDependents(db: Db, cycleRunId: string): Promise<string[]> {
  const released: string[] = []
  const bound = await db.$count(jobs, eq(jobs.cycleRunId, cycleRunId))
  /**
   * **Release is the other moment a job is enqueued, so it is the other place the brake is
   * asked** (§4.3, `queueBrake`). `startCycleRun` only ever hands the queue a graph's entry
   * nodes; every other node arrives here, hours later, when its dependencies have gone
   * terminal — and for a ticket pipeline that is where the work with the hard requirements
   * is. `implement` needs the project image; `scope` and `plan` do not. Braking only at
   * creation would therefore leave the pipeline that actually accumulates untouched: scope
   * and plan would succeed every night, spending two agent runs each time, and queue one
   * more `implement` that nothing can claim.
   *
   * One snapshot for every pass, not one per pass, for the same reason `startCycleRun`
   * takes one per run: a graph released in three layers against three readings of the fleet
   * could withhold the second layer and admit the third.
   */
  const brake = await releaseBrake(db, cycleRunId)
  for (let pass = 0; pass < bound; pass++) {
    const moved = await releasePass(db, cycleRunId, brake)
    released.push(...moved.queued)
    if (!moved.queued.length && !moved.skipped.length) break
  }
  return released
}

/**
 * The brake for a release, or `undefined` when this run is one a person asked for.
 *
 * The exemption is the same one `StartCycleRunInput.byHand` carries and it has to be
 * re-derived here, because the caller at this point is `finalizeRun` — a job reporting, with
 * no idea who started the batch three hours ago. `cycle_runs.trigger` is the frozen record
 * of that, written when the run was created and never rewritten, so it is the only witness
 * left. Matching `manual` against it is the string comparison `byHand` exists to avoid at
 * the creation site, and it is the honest cost of asking the question at a moment the asker
 * is gone: **a new by-hand trigger value — a rerun, a replay — has to be added here too, or
 * it silently becomes a braked path.**
 *
 * A missing cycle run brakes rather than exempts: it is a row that was deleted mid-release,
 * and the direction to be wrong in is the one that holds work back rather than the one that
 * fills a queue nothing can drain.
 */
async function releaseBrake(db: Db, cycleRunId: string): Promise<QueueBrake | undefined> {
  const run = await db.query.cycleRuns.findFirst({
    where: eq(cycleRuns.id, cycleRunId),
    columns: { trigger: true },
  })
  if (run?.trigger === 'manual') return undefined
  // From a job rather than from the cycle run, which carries a `cycleId` and not a project.
  // Every job of a run belongs to the same project, so the first one is the project.
  const [job] = await db
    .select({ projectId: jobs.projectId })
    .from(jobs)
    .where(eq(jobs.cycleRunId, cycleRunId))
    .limit(1)
  return job ? await queueBrake(db, job.projectId) : undefined
}

/**
 * One walk of the graph: every blocked job whose dependencies have all gone terminal is
 * either queued or skipped. Returns both, because the caller needs "did anything move" to
 * decide whether to walk again and "what was queued" to hand back to its own caller.
 */
async function releasePass(
  db: Db,
  cycleRunId: string,
  /** Absent for a run a person asked for, and for a run with no jobs — see `releaseBrake`. */
  brake?: QueueBrake,
): Promise<{ queued: string[]; skipped: string[] }> {
  const skipped: string[] = []
  const all = await db.select().from(jobs).where(eq(jobs.cycleRunId, cycleRunId))
  const byNode = new Map(all.map((j) => [j.nodeKey, j]))
  const cycleRun = await db.query.cycleRuns.findFirst({ where: eq(cycleRuns.id, cycleRunId) })
  if (!cycleRun) return { queued: [], skipped: [] }
  /**
   * The run's own frozen graph, not the `cycles` row.
   *
   * Re-reading the live row meant `ogun project sync` — an edit the docs actively
   * encourage — could change a running cycle's shape underneath it: an edge dropped
   * mid-flight leaves a dependent blocked on something that no longer points at it, and
   * `jobs.dependsOn` (snapshotted at creation) and this graph would disagree about the
   * same run.
   */
  const definition = cycleDefinitionSchema.parse(cycleRun.definition)
  const declined = await declinedNodes(db, cycleRunId)

  const released: string[] = []
  for (const job of all) {
    if (job.state !== 'blocked') continue
    const incoming = definition.edges.filter((e) => e.to === job.nodeKey)
    const deps = incoming.map((e) => ({ edge: e, dep: byNode.get(e.from) }))
    if (!deps.every(({ dep }) => dep && isTerminal(dep.state as JobState))) continue

    const blockedBy = deps.filter(
      ({ edge, dep }) =>
        dep?.state !== 'succeeded' && (edge.onDepFailure === 'block' || declined.has(edge.from)),
    )
    if (blockedBy.length > 0) {
      await db
        .update(jobs)
        .set({ state: 'skipped' })
        .where(eq(jobs.id, job.id))
      skipped.push(job.id)
      await markCoverage(db, cycleRunId, job, {
        // `blocked` in its narrow sense: a dependency in this cycle did not succeed.
        outcome: 'blocked',
        // Which of the two it was, because they send a reader to different places. A
        // dependency that failed is somebody's bug to go and find; one that declined is a
        // decision, already explained on its own row, and this node not running is the
        // decision working rather than a second thing that went wrong.
        reason: blockedBy
          .map((b) =>
            declined.has(b.edge.from)
              ? `dependency ${b.edge.from} declined the work`
              : `dependency ${b.edge.from} did not succeed`,
          )
          .join('; '),
      })
      continue
    }

    /**
     * The dependency said go, and the queue says not another one.
     *
     * Asked here and not at creation because *this* is the moment the job would be handed
     * to a runner, and the brake is a question about the queue as it is now — three hours
     * and a succeeded dependency after the graph was written. Asked after `blockedBy` for
     * the ordering reason admission's gates are ordered by: a node whose dependency declined
     * must read as that, and this brake must never be able to overwrite a sentence about
     * the work with one about the fleet.
     *
     * `skipped` and a `withheld` row, exactly as a braked entry node gets, and for the same
     * reason: nothing is wrong with this node, the capability is missing on a machine, and
     * the batches already waiting on that label will run the moment one has it.
     */
    const braked = brake?.verdict(job.requires)
    if (braked) {
      await db.update(jobs).set({ state: 'skipped' }).where(eq(jobs.id, job.id))
      skipped.push(job.id)
      await markCoverage(db, cycleRunId, job, { outcome: 'withheld', reason: braked.reason })
      /**
       * Said out loud on the same seam `startCycleRun` uses, and one notice per node
       * because a release is not a batch: the nodes of one graph are released as their own
       * dependencies finish, minutes or hours apart, so there is no moment at which they
       * could be collected into one message without inventing a delay.
       */
      const project = await db.query.projects.findFirst({
        where: eq(projects.id, job.projectId),
        columns: { slug: true },
      })
      announceWithheld({
        project: project?.slug ?? job.projectId,
        cycle: cycleRun.cycleName,
        nodes: [{ worker: job.workerName, ...braked }],
      })
      continue
    }
    await db.update(jobs).set({ state: 'queued' }).where(eq(jobs.id, job.id))
    released.push(job.id)
  }
  return { queued: released, skipped }
}

/**
 * A cycle is complete when every node is terminal — not when all succeeded (§5.1).
 *
 * **`declined` is a fourth grade, and it exists because the other three would each have
 * lied about a ticket pipeline.** A scope evaluator that refuses a ticket is the first
 * node that ends deliberately without succeeding (§4.13): its job lands on `skipped`, the
 * plan and implement nodes behind it are blocked, and nothing in the run succeeded. Under
 * `succeeded > 0 ? degraded : failed` that reads `failed` — so "the pipeline broke" and
 * "Ogun looked at this ticket and said no" would be the same row, and only one of them is
 * something for a person to go and fix. `complete` would be the opposite lie: it is what a
 * night reads when the work got done.
 *
 * Only when nothing actually failed. A cycle that both declined something and had a node
 * fall over keeps the failure in its grade, because the failure is the part somebody has
 * to act on and a decline must never be able to hide one.
 */
export async function finalizeCycleIfDone(db: Db, cycleRunId: string): Promise<void> {
  const all = await db.select().from(jobs).where(eq(jobs.cycleRunId, cycleRunId))
  if (all.length === 0) return
  if (!all.every((j) => isTerminal(j.state as JobState))) return

  const succeeded = all.filter((j) => j.state === 'succeeded').length
  const failed = all.filter((j) => j.state === 'failed').length
  const declined = await declinedNodes(db, cycleRunId)
  const state =
    succeeded === all.length
      ? 'complete'
      : failed === 0 && declined.size > 0
        ? 'declined'
        : succeeded > 0
          ? 'degraded'
          : 'failed'
  await db
    .update(cycleRuns)
    .set({ state, endedAt: new Date() })
    .where(and(eq(cycleRuns.id, cycleRunId), eq(cycleRuns.state, 'running')))
}

/**
 * `worker` is the job's own snapshot rather than a bare id, because the id is nullable
 * once that worker leaves config.yaml and the name is what identifies the row either way.
 */
export async function markCoverage(
  db: Db,
  cycleRunId: string,
  worker: { workerId: string | null; workerName: string },
  fields: { outcome: string; reason?: string; ran?: boolean; runId?: string; findingCount?: number },
): Promise<void> {
  await db
    .insert(coverage)
    .values({
      cycleRunId,
      workerId: worker.workerId,
      workerName: worker.workerName,
      selected: true,
      ran: fields.ran ?? false,
      outcome: fields.outcome,
      ...(fields.reason !== undefined ? { reason: fields.reason } : {}),
      ...(fields.runId !== undefined ? { runId: fields.runId } : {}),
      findingCount: fields.findingCount ?? 0,
    })
    .onConflictDoUpdate({
      target: [coverage.cycleRunId, coverage.workerName],
      set: {
        ran: fields.ran ?? false,
        outcome: fields.outcome,
        ...(fields.reason !== undefined ? { reason: fields.reason } : {}),
        ...(fields.runId !== undefined ? { runId: fields.runId } : {}),
        findingCount: fields.findingCount ?? 0,
      },
    })
}

/**
 * The slug is what a person types and what the path map is keyed by, so the refusal can
 * name the project rather than a uuid nobody can look up.
 */
export async function probeReadiness(db: Db, projectId: string): Promise<ModifierReadiness> {
  const project = await db.query.projects.findFirst({ where: eq(projects.id, projectId) })
  if (!project) return { ready: false, reason: 'this cycle has no project' }
  return modifierReadiness(project.slug, await probeProject(project.slug))
}

/** A skill with no agents/*.yaml has no declared prompt; the caller falls back. */
async function resolveSkillPrompts(db: Db, projectId: string): Promise<Map<string, string>> {
  const rows = await db
    .select({ name: skills.name, defaultPrompt: skills.defaultPrompt })
    .from(skills)
    .where(eq(skills.projectId, projectId))
  return new Map(
    rows.flatMap((r) => (r.defaultPrompt ? [[r.name, r.defaultPrompt] as const] : [])),
  )
}

async function resolveWorkers(db: Db, projectId: string, definition: CycleDefinition) {
  const names = [...new Set(definition.nodes.map((n) => n.worker))]
  const rows = await db
    .select()
    .from(workers)
    .where(and(eq(workers.projectId, projectId), inArray(workers.name, names)))
  return new Map(rows.map((w) => [w.name, w]))
}

/**
 * The worker's declared `requires:`, if its stored config carries a usable one.
 *
 * Guarded rather than cast, for the same reason `timeoutOf` below is. `workers.config` is
 * a jsonb column typed `Record<string, unknown>`; everything that writes it goes through
 * `workerSchema.parse`, but a column is not a type and this is the one place its contents
 * reach a queue that decides which machine may run the job. A `requires: gpu` written by
 * hand into the database — no list — would otherwise be a `.map` on a string, thrown
 * inside the transaction that creates the whole cycle run, taking every other node with
 * it.
 *
 * Spread, so "this worker did not say" arrives at `workerRequirements` as an absence and
 * the derivation stays the single place that decides what an absence means.
 */
function requiresOf(config: Record<string, unknown>): { requires?: string[] } {
  const requires = config.requires
  return Array.isArray(requires) && requires.every((r) => typeof r === 'string')
    ? { requires }
    : {}
}

/**
 * The worker's own timeout, if its stored config carries one.
 *
 * Spread rather than defaulted here so that "this worker did not say" reaches admission
 * as an absence, and the fallback is applied in the one place that knows what a missing
 * timeout means. A default written twice is a default that drifts.
 */
function timeoutOf(config: Record<string, unknown>): { timeoutMs?: number } {
  const timeoutMs = config.timeoutMs
  return typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) ? { timeoutMs } : {}
}


/**
 * The worker's `bootstrap:` declaration, if its stored config carries a usable one.
 *
 * Guarded and spread on the same terms as `timeoutOf` above, and the guard matters more
 * here than it does there: this is the field that exempts a modifier from the image and
 * test-command requirements, and `workers.config` is a jsonb column that `workerSchema`
 * writes but does not own. A non-string value written into the database by hand must
 * arrive at admission as *nothing said* — which is the direction that refuses — rather
 * than as a truthy object nobody compared against a name.
 *
 * The value is passed through as a string rather than narrowed to `BootstrapKind` here.
 * `admit` compares it against the one name it honours, so an unrecognised one is refused
 * by not matching; narrowing here would move that decision into a parser and leave the
 * comparison looking like it could be skipped.
 */
function bootstrapOf(config: Record<string, unknown>): { bootstrap?: string } {
  const bootstrap = config.bootstrap
  return typeof bootstrap === 'string' && bootstrap.length > 0 ? { bootstrap } : {}
}
