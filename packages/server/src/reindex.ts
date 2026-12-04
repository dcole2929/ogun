import { and, eq, inArray, not } from 'drizzle-orm'
import { schema } from '@ogun/core/db'
import type { Db } from '@ogun/core/db'
import { markCoverage } from './foreman/cycles.ts'
import { fleet } from './foreman/reach.ts'
import {
  cycleGraphProblems,
  cycleMembers,
  hashContent,
  singleWorkerCycle,
  workerRequirements,
  type CycleDefinition,
  type SourceConfig,
  type WorkerConfig,
} from '@ogun/core'

const { cycles, jobs, projects, schedules, skills, sources, workers } = schema

/**
 * A refusal caused by what somebody wrote, not by anything going wrong in here.
 *
 * The status travels on the error because only the thrower knows whose mistake it was.
 * Every caller of `reindexProject` used to raise a plain `Error`, and `app.onError` maps
 * anything it does not recognise to 500 — so a typo in `then:` came back to the person
 * who made it as an internal server error, and the one sentence naming the line to fix
 * arrived looking like a crash. Same shape as `JoinRefused` in routes/runners.ts and the
 * `Config*` errors in config-store.ts.
 */
export class ConfigInvalid extends Error {
  readonly status = 400
}

export type ReindexResult = {
  workers: Record<string, typeof workers.$inferSelect>
  removed: string[]
  /**
   * Workers whose own `schedule:` was suppressed because a named cycle drives them.
   * Surfaced rather than silently applied — the config file still says 3am, and the
   * reason it no longer means what it looks like belongs in the sync output.
   */
  overriddenSchedules: string[]
  /**
   * Workers asking for a capability label that no runner registered here advertises,
   * and which labels those are.
   *
   * This is the diagnostic half of honouring `requires:`, and it is the half that
   * matters. Unioning the declared labels into a job's requirements is one line; the
   * consequence of that line is that a worker asking for `gpu` on a fleet with no GPU
   * machine produces a job that sits in `queued` and is never claimed, forever, with
   * nothing anywhere saying why. The claim query is a `requires <@ labels` test that
   * simply does not match, so there is no error, no timeout and no coverage row — just a
   * row that stays. That is the exact shape of failure principle 6 exists to forbid.
   *
   * Reported here, at sync, because this is the moment somebody wrote the label and the
   * only moment when the fix (`ogun runner init --labels gpu` on the machine that has
   * one, or delete the line) is the thing they are already thinking about.
   *
   * **Not** an admission refusal, and that was the tempting shape. A job refused at
   * admission is refused permanently — a `skipped` job and a `refused` coverage row — and
   * "no runner advertises this label" is a fact about *right now*, not about the job. The
   * GPU box that is being provisioned this afternoon, the laptop that has not run
   * `ogun runner init` since the label was added, the runner rebuilt after a disk
   * failure: in every one of those the job is waiting for a machine that is coming, and
   * throwing it away because the machine has not arrived yet is worse than leaving it
   * queued. What was wrong was never the waiting. It was that nobody was told.
   *
   * Counted against every runner ever registered, online or not: an offline machine that
   * advertises `gpu` is proof such a machine exists and will come back. Whether one is
   * *up* is a different question, answered per job by the queue view in `routes/runs.ts`.
   *
   * The commonest entry here is now `project-image:<slug>` — a modifier whose project
   * image nobody has built. That used to be reported by a failed run at 3am rather than
   * by this list at the moment somebody added the worker, which is the whole reason the
   * requirement is derived (`projectImageLabel`).
   */
  unmetRequirements: Array<{ worker: string; missing: string[] }>
  /**
   * How many runners have joined this control plane at all.
   *
   * Travels with `unmetRequirements` because it is what makes it readable. On a control
   * plane nobody has joined a runner to yet, *every* worker's requirements are unmet and
   * the list says nothing except "you have not set up a runner" — once, loudly, rather
   * than once per worker. A caller that printed the list without this number would greet
   * every new install with a wall of warnings about `claude` and `docker`, and a warning
   * you see on a correct configuration is one you stop reading.
   */
  registeredRunners: number
  /** Sources indexed from `sources:`, and the cycle each one feeds (§4.13, ADR-0013). */
  sources: Array<{ name: string; cycle: string; kind: string }>
}

/**
 * Bring the workers table in line with a project's config.yaml. The one place that
 * happens, whether the file was edited by hand and pushed by `ogun project sync` or by
 * the control plane on behalf of the UI — so both paths cannot drift.
 *
 * Everything not in the file is deleted. The file is the definition; a row that outlives
 * its entry is a worker nobody can find the source of.
 *
 * That applies to definitions only. Runs, coverage and staged output are not definitions
 * — §4.4 keeps them here precisely because nothing else can — so they survive, holding a
 * name snapshot and a nulled foreign key. Until this distinction existed, renaming a
 * worker (a delete and an insert, from here) erased everything it had ever done.
 */
export async function reindexProject(
  db: Db,
  slug: string,
  file: {
    hash: string
    workers: Record<string, WorkerConfig>
    /** Named multi-node cycles, already expanded from sugar. */
    cycles?: Record<string, CycleDefinition>
    /** Integration triggers. A source emits jobs into a cycle; it is not a worker. */
    sources?: Record<string, SourceConfig>
  },
): Promise<ReindexResult> {
  const project = await db.query.projects.findFirst({ where: eq(projects.slug, slug) })
  if (!project) throw new Error(`no such project: ${slug}`)

  const names = Object.keys(file.workers)

  /**
   * Everything about `cycles:` that a person could have got wrong, checked before a
   * single row is written.
   *
   * `ogun project sync` will not load a config.yaml containing any of it, but the sync
   * payload is parsed against a schema that checks a definition's shape and not what its
   * graph does — so a definition arriving by any other route (an older CLI, the UI's own
   * sync, a hand-made POST) was stored intact. This function is where both write paths
   * meet, which makes it the last place able to say so.
   *
   * The three failures, and what each one looks like if it gets through:
   *
   * - A graph that could never finish. The 3am run has every job sitting `blocked`: a
   *   node is released only once its dependencies are terminal, and in a loop none of
   *   them ever is. Nothing errors and nothing times out.
   * - A cycle sharing a worker's name. The worker's one-node cycle and this one fight
   *   over the same row, and whichever wrote last decides what "run nightly" means.
   * - A node naming a worker that is not in the file. `startCycleRun` throws when
   *   somebody presses run — hours later, and nowhere near the file that says it.
   *
   * Up front rather than where each is detected: `reindexProject` is not a transaction,
   * so a refusal raised mid-way leaves the workers it had already inserted behind.
   */
  for (const [name, definition] of Object.entries(file.cycles ?? {})) {
    if (names.includes(name)) {
      throw new ConfigInvalid(`cycle "${name}" has the same name as a worker — rename one`)
    }
    const problems = cycleGraphProblems(definition)
    if (problems.length > 0) {
      throw new ConfigInvalid(`cycle "${name}" could never finish — ${problems.join('; ')}`)
    }
    for (const node of definition.nodes) {
      if (!(node.worker in file.workers)) {
        throw new ConfigInvalid(
          `cycle "${name}" refers to worker "${node.worker}", which is not defined`,
        )
      }
    }
  }

  /**
   * Everything about `sources:` that a person could have got wrong, checked here with the
   * cycles for the same reason they are: `reindexProject` is not a transaction, so a
   * refusal raised half way leaves behind the rows it had already written.
   *
   * Both failures are of the kind that produce *silence* rather than an error, which is
   * why they are worth a refusal at the moment somebody wrote the line:
   *
   * - A `cycle:` naming nothing. The source polls Linear every five minutes, admits
   *   tickets, and refuses each poll — work that looks like it is configured and is not.
   * - A cycle with more than one entry node. The ticket has to be handed to *a* node, and
   *   there is no principled way to choose between two; picking the first in array order
   *   would be right most nights and wrong in a way nobody could see.
   *
   * A source is *not* refused for sharing a name with a worker or a cycle. They are
   * different blocks answering different questions — `sources.tickets` and
   * `workers.tickets` do not fight over a row the way a cycle and a worker do — and
   * forbidding it would be a rule with no failure behind it.
   */
  for (const [name, source] of Object.entries(file.sources ?? {})) {
    const target =
      file.cycles?.[source.cycle] ??
      (source.cycle in file.workers ? singleWorkerCycle(source.cycle) : undefined)
    if (!target) {
      throw new ConfigInvalid(
        `source "${name}" feeds cycle "${source.cycle}", which is not a worker or a cycle ` +
          'in this config',
      )
    }
    const entries = target.nodes.filter((n) => !target.edges.some((e) => e.to === n.key))
    if (entries.length !== 1) {
      throw new ConfigInvalid(
        `source "${name}" feeds "${source.cycle}", which has ${entries.length} nodes with ` +
          `no dependencies (${entries.map((n) => n.key).join(', ') || 'none'}) — a source ` +
          'hands its ticket to exactly one entry node, so the cycle needs exactly one',
      )
    }
  }

  const known = await db.select().from(skills).where(eq(skills.projectId, project.id))
  const skillByName = new Map(known.map((s) => [s.name, s]))

  const out: Record<string, typeof workers.$inferSelect> = {}

  // Computed before the worker loop, because it decides whether each worker's standalone
  // schedule survives.
  const driven = new Set<string>()
  for (const definition of Object.values(file.cycles ?? {})) {
    for (const worker of cycleMembers(definition)) driven.add(worker)
  }
  const overriddenSchedules = names.filter((n) => driven.has(n) && file.workers[n]?.schedule)

  for (const [name, w] of Object.entries(file.workers)) {
    const skillName = w.skill.replace(/^\.\/skills\//, '').replace(/^ogun:\/\//, '')
    const skill = skillByName.get(skillName)
    // Folds in the skill version, so a later run can answer whether a finding stopped
    // appearing because the code changed or because the skill did (§6).
    const versionHash = hashContent(file.hash, JSON.stringify(w), skill?.versionHash ?? 'unknown')

    const [row] = await db
      .insert(workers)
      .values({
        projectId: project.id,
        name,
        ...(skill ? { skillId: skill.id } : {}),
        skillRef: skillName,
        runtime: w.runtime,
        model: w.model ?? null,
        effort: w.effort ?? null,
        services: w.services ?? null,
        permissions: w.permissions,
        sandbox: w.sandbox,
        versionHash,
        config: w as unknown as Record<string, unknown>,
        enabled: w.enabled,
      })
      .onConflictDoUpdate({
        target: [workers.projectId, workers.name],
        set: {
          skillId: skill?.id ?? null,
          skillRef: skillName,
          runtime: w.runtime,
          model: w.model ?? null,
          effort: w.effort ?? null,
          services: w.services ?? null,
          permissions: w.permissions,
          sandbox: w.sandbox,
          versionHash,
          config: w as unknown as Record<string, unknown>,
          enabled: w.enabled,
        },
      })
      .returning()
    if (row) out[name] = row

    // Every worker is a one-node cycle, so "run this now" and the eventual nightly path
    // are the same code (§5.1).
    const [cycle] = await db
      .insert(cycles)
      .values({ projectId: project.id, name, definition: singleWorkerCycle(name) })
      .onConflictDoUpdate({
        target: [cycles.projectId, cycles.name],
        set: { definition: singleWorkerCycle(name) },
      })
      .returning()

    /**
     * A worker's `schedule:` becomes a row the foreman evaluates. `lastRunAt` is left
     * alone on update — rewriting it would either replay history or skip a due run every
     * time you touched an unrelated field in config.yaml.
     */
    if (cycle) await syncSchedule(db, cycle.id, driven.has(name) ? { ...w, schedule: undefined } : w)
  }

  /**
   * Record which file this index came from, here rather than in the sync route, because
   * both write paths pass through this function — `ogun project sync` and the control
   * plane writing on behalf of the UI. Recorded in only one of them, a UI edit would
   * land on disk, land in the database, and then read as drifted against a hash from
   * before it.
   */
  await db.update(projects).set({ configHash: file.hash }).where(eq(projects.id, project.id))

  await syncNamedCycles(db, project.id, file.cycles ?? {}, names)

  const doomed = await db
    .select({ id: workers.id, name: workers.name })
    .from(workers)
    .where(
      and(
        eq(workers.projectId, project.id),
        names.length > 0 ? not(inArray(workers.name, names)) : undefined,
      ),
    )

  /**
   * Retire the work queued for a worker that is about to stop existing.
   *
   * Jobs used to be deleted along with it, which is what destroyed the run history this
   * schema now protects. Keeping them creates the opposite hazard: a queued job whose
   * worker is gone can never be claimed — the claim needs its runtime and sandbox — so it
   * would sit in the queue forever, counted as pending by a ledger that says it is still
   * waiting for a machine. Retire it explicitly and say why, rather than leaving a row
   * that quietly means nothing (principle 6).
   *
   * Only work that has not started: a claimed or running job belongs to a runner and
   * finishes on its own.
   */
  for (const worker of doomed) {
    const stranded = await db
      .update(jobs)
      .set({ state: 'skipped' })
      .where(and(eq(jobs.workerId, worker.id), inArray(jobs.state, ['queued', 'blocked'])))
      .returning({ cycleRunId: jobs.cycleRunId, workerName: jobs.workerName })

    for (const job of stranded) {
      await markCoverage(db, job.cycleRunId, { workerId: worker.id, workerName: job.workerName }, {
        outcome: 'cancelled',
        reason: `"${worker.name}" was removed from config.yaml before this ran`,
      })
    }
  }

  const removed = await db
    .delete(workers)
    .where(
      and(
        eq(workers.projectId, project.id),
        names.length > 0 ? not(inArray(workers.name, names)) : undefined,
      ),
    )
    .returning({ name: workers.name })

  for (const r of removed) {
    await db.delete(cycles).where(and(eq(cycles.projectId, project.id), eq(cycles.name, r.name)))
  }

  return {
    workers: out,
    removed: removed.map((r) => r.name),
    overriddenSchedules,
    sources: await syncSources(db, project.id, file.sources ?? {}),
    ...(await requirementGaps(db, slug, file.workers)),
  }
}

/**
 * Sources, on the same terms as workers and cycles: the file is the definition, and a row
 * that outlives its entry is a source nobody can find the source of.
 *
 * What survives a rewrite is `lastPolledAt` — the poll cursor — and it survives because it
 * is not part of the definition. Resetting it on every sync would mean an edit to an
 * unrelated key re-polls immediately, which is harmless once and a way to spend a rate
 * limit when the UI is writing config on every keystroke. Same argument as
 * `schedules.lastRunAt`.
 *
 * What does *not* survive is nothing at all: `source_emissions` is keyed on the project and
 * the ticket rather than on the source (see the schema), precisely so that deleting or
 * renaming a source here does not re-emit its entire backlog on the next poll.
 */
async function syncSources(
  db: Db,
  projectId: string,
  defined: Record<string, SourceConfig>,
): Promise<Array<{ name: string; cycle: string; kind: string }>> {
  for (const [name, source] of Object.entries(defined)) {
    const values = {
      projectId,
      name,
      kind: source.kind,
      cycleName: source.cycle,
      config: source as unknown as Record<string, unknown>,
      enabled: source.enabled,
      updatedAt: new Date(),
    }
    await db
      .insert(sources)
      .values(values)
      .onConflictDoUpdate({ target: [sources.projectId, sources.name], set: values })
  }

  const names = Object.keys(defined)
  await db
    .delete(sources)
    .where(
      and(
        eq(sources.projectId, projectId),
        names.length > 0 ? not(inArray(sources.name, names)) : undefined,
      ),
    )

  return Object.entries(defined).map(([name, source]) => ({
    name,
    cycle: source.cycle,
    kind: source.kind,
  }))
}

/**
 * Which of this file's workers ask for something no machine here can offer.
 *
 * `workerRequirements` rather than a second derivation: the set compared here has to be
 * the identical set that `startCycleRun` stamps onto `jobs.requires` and that the claim
 * query tests, or this warning is about a different question than the one the queue will
 * ask. That is not hypothetical — the derivation living in two places is how `requires:`
 * came to be honoured by neither.
 */
async function requirementGaps(
  db: Db,
  slug: string,
  fileWorkers: Record<string, WorkerConfig>,
): Promise<Pick<ReindexResult, 'unmetRequirements' | 'registeredRunners'>> {
  /**
   * The same fleet snapshot the queue view and the manual trigger ask, so all three agree
   * about which machines count — `pending` and revoked ones do not, for the reasons
   * `fleet` gives. Three components each deciding what "a registered runner" means is how
   * the sync warning and the page it sends you to end up contradicting each other.
   *
   * Only `missing` is used here: `offline` versus `claimable` is a question about a job
   * waiting right now, and at sync there is no job yet.
   */
  const machines = await fleet(db)
  const unmetRequirements = Object.entries(fileWorkers).flatMap(([worker, config]) => {
    // A disabled worker produces no jobs, so it cannot be the one sitting in the queue —
    // and warning about it would be a warning with no failure behind it.
    if (!config.enabled) return []
    const { missing } = machines.verdict(workerRequirements(config, slug))
    return missing.length > 0 ? [{ worker, missing }] : []
  })
  return { unmetRequirements, registeredRunners: machines.live }
}

/**
 * Named cycles, and the schedules that drive them.
 *
 * Everything a definition could be wrong about has already been refused above, before
 * any worker was written — this only writes.
 */
async function syncNamedCycles(
  db: Db,
  projectId: string,
  defined: Record<string, CycleDefinition>,
  workerNames: string[],
): Promise<void> {
  for (const [name, definition] of Object.entries(defined)) {
    const [cycle] = await db
      .insert(cycles)
      .values({ projectId, name, definition })
      .onConflictDoUpdate({ target: [cycles.projectId, cycles.name], set: { definition } })
      .returning()

    if (cycle) {
      await syncSchedule(db, cycle.id, {
        schedule: definition.schedule,
        timezone: definition.timezone,
        onMissed: definition.onMissed,
        enabled: definition.enabled,
      })
    }
  }

  // A cycle dropped from config.yaml stops existing, the same way a worker does. Scoped
  // to multi-node cycles so the one-node ones the worker loop owns are left alone.
  const existing = await db.select().from(cycles).where(eq(cycles.projectId, projectId))
  for (const row of existing) {
    const isNamed = !workerNames.includes(row.name)
    if (isNamed && !(row.name in defined)) {
      await db.delete(cycles).where(eq(cycles.id, row.id))
    }
  }
}


/**
 * Timezone defaults to this machine's, because "3am" in a config file means three in the
 * morning where you are, not in UTC. A project that wants otherwise says so explicitly.
 */
const localTimezone = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

type Scheduled = Pick<WorkerConfig, 'schedule' | 'timezone' | 'onMissed' | 'enabled'>

async function syncSchedule(db: Db, cycleId: string, worker: Scheduled): Promise<void> {
  const existing = await db.query.schedules.findFirst({ where: eq(schedules.cycleId, cycleId) })

  if (!worker.schedule) {
    // Removing `schedule:` from config.yaml stops the schedule, rather than leaving an
    // orphan that keeps firing for a worker whose definition no longer asks for it.
    if (existing) await db.delete(schedules).where(eq(schedules.id, existing.id))
    return
  }

  const values = {
    cycleId,
    cron: worker.schedule,
    tz: worker.timezone ?? localTimezone(),
    onMissed: worker.onMissed,
    enabled: worker.enabled,
  }

  if (existing) {
    await db.update(schedules).set(values).where(eq(schedules.id, existing.id))
  } else {
    await db.insert(schedules).values(values)
  }
}