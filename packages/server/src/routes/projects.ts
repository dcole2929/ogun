import { Hono } from 'hono'
import { and, desc, eq, inArray, not } from 'drizzle-orm'
import { z } from 'zod'
import { schema } from '@ogun/core/db'
import type { Db } from '@ogun/core/db'
import {
  conditionsSchema,
  controlPlanePoliciesSchema,
  cycleDefinitionSchema,
  requestConditionsSchema,
  sourceSchema,
  workerSchema,
} from '@ogun/core'
import { discoverSkills, expandCycle, hashSkillSet, loadProjectConfig } from '@ogun/core'
import { builtinSkillsRoot, driftAcross } from '../drift.ts'
import { ConfigConflict, ConfigUnreachable } from '../config-store.ts'
import { linearHttp } from '../integrations/linear.ts'
import { projectLinearCredential } from '../integrations/linear-credential.ts'
import { reindexProject } from '../reindex.ts'
import { recentEmissions, recentPolls, sourceHealth } from '../source-health.ts'
import { reconsiderEmissions, type EmissionSelection } from '../foreman/reconsider.ts'
import { parseSchedule } from '../foreman/scheduler.ts'
import type { Env } from '../context.ts'

const { coverage, cycleRuns, cycles, jobs, projects, schedules, skills, sources, workers } = schema

/**
 * The CLI reads the repo and posts the resolved config here — the server never touches
 * a project's filesystem. That keeps absolute paths out of the database entirely (§4.5)
 * and is the same shape a remote control plane would need.
 */
const syncSchema = z.object({
  slug: z.string().min(1),
  defaultBranch: z.string().default('main'),
  remoteUrl: z.string().optional(),
  configHash: z.string(),
  workers: z.record(z.string(), workerSchema),
  /**
   * The control-plane half only, and the narrowing is the security property rather than
   * an economy.
   *
   * `allowSandboxDowngrade` and `maxOpenPullRequests` are gates on what an agent's own
   * work may become, and the runner reads them from the git blob at the pinned base
   * because a modifier can write to its checkout (§4.6, ADR-0009). Accepting them here
   * would create a second copy in the one place a future caller is most likely to reach
   * for — and a caller reading a scheduling table has no way to know that this particular
   * column must not be trusted. So they do not arrive: zod strips what the schema does
   * not name, an older CLI posting the whole block still syncs, and the extra keys are
   * dropped at the door rather than stored and then remembered not to read.
   */
  policies: controlPlanePoliciesSchema,
  skills: z
    .array(
      z.object({
        name: z.string(),
        sourcePath: z.string(),
        versionHash: z.string(),
        displayName: z.string().optional(),
        shortDescription: z.string().optional(),
        defaultPrompt: z.string().optional(),
        origin: z.enum(['project', 'machine', 'builtin']).default('project'),
        body: z.string().optional(),
        referencePaths: z.array(z.string()).default([]),
        allowImplicitInvocation: z.boolean().default(false),
      }),
    )
    .default([]),
  cycles: z.record(z.string(), cycleDefinitionSchema).default({}),
  /**
   * Integration triggers (§4.13, ADR-0013). Defaulted rather than required, so a CLI that
   * predates sources keeps syncing — an older client posting nothing means "this project
   * has no sources", which is true of every project that has not written the block.
   */
  sources: z.record(z.string(), sourceSchema).default({}),
})

export const projectsRoutes = new Hono<Env>()

export type SyncPayload = z.infer<typeof syncSchema>

/**
 * Publish a config to the database. The one implementation, called by both routes below.
 *
 * `POST /sync` is the CLI posting a payload it assembled from a repo on *its* machine;
 * `POST /:slug/sync-local` is the control plane assembling the same payload from a repo
 * on its own. Two code paths writing the same rows is how the file and the index drift
 * apart, which is the whole failure this endpoint pair exists to make visible — so there
 * is one, and the difference is only where the payload came from.
 */
async function applySync(db: Db, body: SyncPayload) {
  const policies = controlPlanePoliciesSchema.parse(body.policies)

  /**
   * `policies` is written unconditionally on both halves of the upsert, unlike
   * `remoteUrl` above which is only written when present.
   *
   * The difference is what absence means for each. A payload without a remote is a repo
   * that has none, and blanking a URL we already knew would lose a fact; a payload's
   * `policies` is never absent — `syncSchema` requires it and `projectConfigSchema`
   * prefaults an omitted block to the defaults — so what arrives is always this config's
   * complete answer. Writing it wholesale is what makes deleting a policy line take
   * effect, which is the same reasoning the skills upsert below spells out: this row is
   * an index of a file, and a stale half of it is worse than none.
   *
   * The column therefore only stays null for a project that has not synced since it
   * existed, which is exactly the fact `projectPolicies` reports as `unsynced`.
   *
   * Re-parsed here even though `body.policies` is already typed as the control-plane half.
   * It looks redundant and is not: `/sync` gets its payload through `syncSchema`, which
   * strips, but `sync-local` builds one in TypeScript out of `loaded.config.policies` — a
   * whole `Policies`, which is *structurally assignable* to the narrower type and would
   * be handed to drizzle with `maxOpenPullRequests` still on it. jsonb stores what it is
   * given. One `parse` at the single write site means the pinned-blob keys cannot reach
   * the column by any route, including one added later by someone who never read this.
   */
  const [project] = await db
    .insert(projects)
    .values({
      slug: body.slug,
      defaultBranch: body.defaultBranch,
      policies,
      ...(body.remoteUrl ? { remoteUrl: body.remoteUrl } : {}),
    })
    .onConflictDoUpdate({
      target: projects.slug,
      set: {
        defaultBranch: body.defaultBranch,
        policies,
        ...(body.remoteUrl ? { remoteUrl: body.remoteUrl } : {}),
      },
    })
    .returning()
  if (!project) throw new Error('failed to upsert project')

  const skillIds = new Map<string, string>()
  for (const s of body.skills) {
    const [row] = await db
      .insert(skills)
      .values({
        projectId: project.id,
        name: s.name,
        sourcePath: s.sourcePath,
        versionHash: s.versionHash,
        origin: s.origin,
        referencePaths: s.referencePaths,
        allowImplicitInvocation: s.allowImplicitInvocation,
        ...(s.displayName ? { displayName: s.displayName } : {}),
        ...(s.shortDescription ? { shortDescription: s.shortDescription } : {}),
        ...(s.defaultPrompt ? { defaultPrompt: s.defaultPrompt } : {}),
        ...(s.body ? { body: s.body } : {}),
      })
      // Wholesale overwrite, including nulling fields that disappeared. This row is an
      // index of what is on disk, so a stale half of it is worse than none.
      .onConflictDoUpdate({
        target: [skills.projectId, skills.name],
        set: {
          sourcePath: s.sourcePath,
          versionHash: s.versionHash,
          origin: s.origin,
          referencePaths: s.referencePaths,
          allowImplicitInvocation: s.allowImplicitInvocation,
          displayName: s.displayName ?? null,
          shortDescription: s.shortDescription ?? null,
          defaultPrompt: s.defaultPrompt ?? null,
          body: s.body ?? null,
          updatedAt: new Date(),
        },
      })
      .returning()
    if (row) skillIds.set(s.name, row.id)
  }

  /**
   * A skill that is no longer on disk loses its row.
   *
   * The upsert above already overwrites wholesale, "including nulling fields that
   * disappeared", on the grounds that this row is an index of a file and a stale half of
   * it is worse than none. A row for a skill that has been deleted is the same argument
   * one level up: a stale *whole* is worse still, because nothing about it looks stale.
   * `fix-a-finding` outlived its own deletion by two syncs, indexed and bound to nothing,
   * indistinguishable in the UI from a skill somebody had simply not wired up yet.
   *
   * A worker that still names it keeps its `skillRef` and loses `skillId` — the foreign
   * key is `ON DELETE SET NULL` — so it reports as a worker whose skill is not indexed,
   * which is exactly what it is, and is filterable as such on the Workers page.
   *
   * The empty case follows `reindexProject`'s removal of workers, deliberately: no names
   * means no name restriction, so a project that discovers nothing indexes nothing. It is
   * not reachable in practice — `discoverSkills` is always given Ogun's own built-in root
   * — and an exception for it would mean a project could never lose its last skill.
   */
  const names = body.skills.map((s) => s.name)
  const dropped = await db
    .delete(skills)
    .where(
      and(
        eq(skills.projectId, project.id),
        // `inArray` with an empty list is not valid SQL, which is why this is a ternary
        // rather than a plain condition — the same shape the worker removal uses.
        names.length > 0 ? not(inArray(skills.name, names)) : undefined,
      ),
    )
    .returning({ name: skills.name })

  /**
   * Recorded here rather than in `reindexProject`, because this is where the skills are
   * — that function never sees them. A UI worker edit therefore leaves this column alone,
   * which is correct: editing a worker does not change a skill.
   */
  await db
    .update(projects)
    .set({ skillsHash: hashSkillSet(body.skills) })
    .where(eq(projects.id, project.id))

  const {
    workers: indexed,
    removed,
    overriddenSchedules,
    unmetRequirements,
    registeredRunners,
    sources: indexedSources,
  } = await reindexProject(db, project.slug, {
    hash: body.configHash,
    workers: body.workers,
    cycles: body.cycles,
    sources: body.sources,
  })

  return {
    project: { id: project.id, slug: project.slug },
    workers: Object.keys(indexed),
    skills: [...skillIds.keys()],
    removedSkills: dropped.map((d) => d.name),
    removed,
    overriddenSchedules,
    /**
     * Sync is the moment somebody wrote a `requires:` label, so it is the moment to say
     * that nothing here advertises it. See `ReindexResult.unmetRequirements` for why this
     * is a warning at the point of writing rather than a refusal at admission.
     */
    unmetRequirements,
    registeredRunners,
    sources: indexedSources,
  }
}

projectsRoutes.post('/sync', async (c) => {
  return c.json(await applySync(c.var.ctx.db, syncSchema.parse(await c.req.json())))
})

/**
 * Publish this project's config without a terminal.
 *
 * Only possible where the control plane can reach the repo — the co-located case §4.1
 * describes, which is also the only case where the UI can edit `config.yaml` at all. A
 * hosted control plane has no checkout and says so rather than failing obscurely; there
 * the remedy is `ogun project sync` on the machine that has the repo.
 *
 * Reads exactly what the CLI reads: the config file, the skills discoverable from the
 * repo root, and the git remote. Anything less would make a UI sync and a CLI sync mean
 * different things, and you would not find out which you had until a run behaved oddly.
 */
projectsRoutes.post('/:slug/sync-local', async (c) => {
  const { db, config } = c.var.ctx
  const slug = c.req.param('slug')

  const root = await config.root(slug)
  if (!root) {
    return c.json(
      {
        error:
          `this control plane has no local checkout of "${slug}", so it cannot read its ` +
          'config. Run `ogun project sync` on the machine that has the repo.',
      },
      409,
    )
  }

  const loaded = await loadProjectConfig(root).catch((err: Error) => err)
  if (loaded instanceof Error) {
    return c.json({ error: `could not read ${root}/.ogun/config.yaml: ${loaded.message}` }, 400)
  }

  const cycles = Object.fromEntries(
    Object.entries(loaded.config.cycles).map(([name, cycle]) => [name, expandCycle(cycle)]),
  )

  const discovered = await discoverSkills(root, [builtinSkillsRoot()])
  const result = await applySync(db, {
    slug: loaded.config.project.name,
    defaultBranch: loaded.config.project.defaultBranch,
    ...(loaded.config.project.remoteUrl ? { remoteUrl: loaded.config.project.remoteUrl } : {}),
    configHash: loaded.configHash,
    workers: loaded.config.workers,
    policies: loaded.config.policies,
    cycles,
    sources: loaded.config.sources,
    skills: discovered.map((s) => ({
      name: s.name,
      sourcePath: s.sourcePath,
      versionHash: s.versionHash,
      origin: s.origin,
      ...(s.body ? { body: s.body } : {}),
      referencePaths: s.referencePaths,
      allowImplicitInvocation: s.agentConfig.policy.allow_implicit_invocation,
      ...(s.agentConfig.interface.display_name
        ? { displayName: s.agentConfig.interface.display_name }
        : {}),
      ...(s.agentConfig.interface.short_description
        ? { shortDescription: s.agentConfig.interface.short_description }
        : {}),
      ...(s.agentConfig.interface.default_prompt
        ? { defaultPrompt: s.agentConfig.interface.default_prompt }
        : {}),
    })),
  })
  return c.json(result)
})


projectsRoutes.get('/', async (c) => {
  const { db, config } = c.var.ctx
  const rows = await db.select().from(projects).orderBy(projects.slug)
  // Carried on the row rather than behind a second call: every caller that lists projects
  // is the sort of caller that needs to know one of them is not what it says it is.
  const drift = await driftAcross(db, config)
  return c.json({
    projects: rows.map((p) => ({ ...p, drift: drift[p.slug] ?? { state: 'unknown' } })),
  })
})

projectsRoutes.get('/:slug/workers', async (c) => {
  const { db } = c.var.ctx
  const project = await db.query.projects.findFirst({
    where: eq(projects.slug, c.req.param('slug')),
  })
  if (!project) return c.json({ error: 'no such project' }, 404)
  const rows = await db
    .select()
    .from(workers)
    .where(eq(workers.projectId, project.id))
    .orderBy(workers.name)
  return c.json({ workers: rows })
})

/**
 * A project's cycles, each with what decides whether it runs at all.
 *
 * The definition alone says nothing about when — the schedule is a second table and the
 * evidence it ever fired is a third — so a caller reading only `definition` can show a
 * fan-in that has been inert for a fortnight and look entirely healthy doing it. The
 * three are assembled here rather than by the caller for the same reason the cron
 * preview is (`/api/workers/schedule/preview`): the answer wanted is what *this* foreman
 * will do, and a second cron implementation is a second set of answers.
 *
 * The cycle row is spread rather than nested, so a reader that only wants the graph is
 * unaffected by any of this.
 */
projectsRoutes.get('/:slug/cycles', async (c) => {
  const { db } = c.var.ctx
  const project = await db.query.projects.findFirst({
    where: eq(projects.slug, c.req.param('slug')),
  })
  if (!project) return c.json({ error: 'no such project' }, 404)
  const rows = await db
    .select()
    .from(cycles)
    .where(eq(cycles.projectId, project.id))
    .orderBy(cycles.name)

  // Every worker also has a one-node cycle carrying its own schedule (§5.1). It is the
  // worker, not a graph anyone wrote, so it is flagged here and the caller decides
  // whether to show it — the alternative is each caller re-deriving membership.
  const owned = new Set(
    (
      await db
        .select({ name: workers.name })
        .from(workers)
        .where(eq(workers.projectId, project.id))
    ).map((w) => w.name),
  )

  const ids = rows.map((r) => r.id)
  const scheduleRows = ids.length
    ? await db.select().from(schedules).where(inArray(schedules.cycleId, ids))
    : []
  const byCycle = new Map(scheduleRows.map((s) => [s.cycleId, s]))

  /**
   * One query per cycle, not one query with a limit: the last run of a cycle that has
   * not fired in months is exactly the row worth seeing, and it is the one a bounded
   * scan over all of them would drop. Indexed on (cycle_id, started_at).
   */
  const lastRuns = await Promise.all(
    rows.map((r) =>
      db.query.cycleRuns.findFirst({
        where: eq(cycleRuns.cycleId, r.id),
        orderBy: desc(cycleRuns.startedAt),
      }),
    ),
  )

  return c.json({
    cycles: rows.map((row, i) => {
      const schedule = byCycle.get(row.id)
      const last = lastRuns[i]
      return {
        ...row,
        standalone: owned.has(row.name),
        schedule: schedule
          ? {
              cron: schedule.cron,
              tz: schedule.tz,
              onMissed: schedule.onMissed,
              enabled: schedule.enabled,
              lastRunAt: schedule.lastRunAt,
            }
          : null,
        // Computed, never stored: a next-run time written to the database is wrong the
        // moment the process restarts or the expression changes.
        nextRuns: schedule?.enabled ? nextRuns(schedule.cron, schedule.tz) : [],
        lastRun: last
          ? {
              id: last.id,
              state: last.state,
              trigger: last.trigger,
              startedAt: last.startedAt,
              endedAt: last.endedAt,
            }
          : null,
      }
    }),
  })
})

/**
 * The next few occurrences. Three, because one date tells you nothing about the interval
 * and "every 5 minutes" only looks like itself as a list.
 *
 * An unparseable expression is an empty list rather than an error: the schedule is real,
 * it simply never fires, and one bad cron must not take the whole listing with it.
 */
function nextRuns(expression: string, tz: string, count = 3): string[] {
  const out: string[] = []
  try {
    const cron = parseSchedule(expression, tz)
    let cursor = new Date()
    for (let i = 0; i < count; i++) {
      const next = cron.nextRun(cursor)
      if (!next) break
      out.push(next.toISOString())
      cursor = next
    }
  } catch {
    return []
  }
  return out
}

/** The coverage ledger for a batch — what was selected, what ran, and why not (§4.11). */
projectsRoutes.get('/:slug/coverage', async (c) => {
  const { db } = c.var.ctx
  const project = await db.query.projects.findFirst({
    where: eq(projects.slug, c.req.param('slug')),
  })
  if (!project) return c.json({ error: 'no such project' }, 404)
  /**
   * Names come from the snapshots on the run and the coverage row, not from `cycles` and
   * `workers`. The ledger has to survive the definitions it describes — a nightly cycle
   * you renamed last week must not erase the record of the nights it ran, which is the
   * whole of principle 6. Joining those tables would also have silently dropped exactly
   * those rows once the foreign keys went nullable.
   *
   * Scoped through `jobs`, which is where a cycle run's project is recorded and which
   * outlives any definition.
   */
  const inProject = db
    .select({ id: jobs.cycleRunId })
    .from(jobs)
    .where(eq(jobs.projectId, project.id))

  const rows = await db
    .select({
      coverage,
      cycleRun: cycleRuns,
      cycle: { name: cycleRuns.cycleName },
      worker: { name: coverage.workerName },
    })
    .from(coverage)
    .innerJoin(cycleRuns, eq(cycleRuns.id, coverage.cycleRunId))
    .where(inArray(coverage.cycleRunId, inProject))
    .orderBy(desc(cycleRuns.startedAt))
    .limit(200)
  return c.json({ coverage: rows })
})

/**
 * The coverage ledger for a *trigger* — whether the factory was ever asked (§4.13).
 *
 * The sibling of `/coverage` above and deliberately shaped like it. That one answers "did
 * the workers selected for last night's batch actually run"; this one answers the question
 * one step upstream, which for a ticket-driven project is the one that goes wrong first:
 * **did anything look at Linear, and what came of it.** A dead credential produces no batch
 * at all, so the coverage ledger has nothing to report and reports nothing — an empty page
 * that reads exactly like a quiet week.
 *
 * Two things come back, because a source generates two different questions:
 *
 *  - `sources` is a *state* per source, not a log. `source_polls` gets ~288 rows a day and
 *    a page of them is a log; what an operator needs is "this one is failing, and here is
 *    which kind of failing and what to do". The recent history rides along underneath,
 *    bounded, for the follow-up question of when it started.
 *  - `emissions` is which tickets have already produced work. Ogun writes nothing back to
 *    Linear (ADR-0004), so a ticket that has been fully dealt with still sits in `Todo`
 *    looking untouched, and *"why did nothing happen for ENG-123"* has "it did, on Tuesday"
 *    as its most common answer. `?ticket=ENG-123` asks that directly.
 *
 * A project with no sources gets an empty list rather than a 404 — every project is
 * legitimately in that state, and it is the answer the UI needs in order to render nothing
 * rather than an error.
 */
/**
 * `PATCH /api/projects/:slug/sources/:name` — edit a source from the UI.
 *
 * Writes `.ogun/config.yaml` and reindexes, on exactly the terms the worker routes use:
 * the file is the definition, the database is an index of it, and a compare-and-swap on
 * the file's hash makes two concurrent edits fail loudly rather than one of them vanish.
 *
 * **The node is replaced wholesale rather than key by key**, which is the opposite of
 * what the worker edit does and is deliberate. A worker edit sets each key individually
 * so a comment somebody wrote against an untouched field survives; a source may still be
 * in the old `team:` + `filter:` shape, and setting keys individually would leave those
 * keys sitting beside the new `conditions:` block. The lift reads the old shape when
 * `conditions` is absent, so a half-migrated node is not merely untidy — it is a file
 * whose meaning depends on which of two blocks the reader notices. Saving from the UI
 * migrates it, and the cost is any comment inside that one source.
 */
/**
 * What the UI may change about a source.
 *
 * The note here used to say `kind` was absent on purpose, because "there is one value and
 * a field with one option is a field that teaches somebody there are two". There are two,
 * and the second one is editable now — so the field is present, and it is the discriminant
 * rather than a label: a github source's `conditions` block has repositories and a branch
 * prefix where Linear's has teams and workflow states, and nothing else in the body says
 * which of those two is being saved.
 *
 * `discriminatedUnion` rather than a union of two conditions shapes, for the reason
 * `sourceSchema` is one: the error for a mistyped key has to name the arm it failed in.
 * A plain union answers a github source missing `repos` with four complaints about teams
 * and statuses it has never heard of.
 */
const sourceEditFields = {
  cycle: z.string().min(1),
  pollMinutes: z.number().int().positive().max(1440),
  maxPerPoll: z.number().int().positive().max(50),
  maxPages: z.number().int().positive().max(20),
  enabled: z.boolean(),
  /** Compare-and-swap on the file, so a concurrent edit is a 409 and not a silent loss. */
  expectedHash: z.string().optional(),
}

const sourceEditSchema = z.discriminatedUnion('kind', [
  z.object({ ...sourceEditFields, kind: z.literal('linear'), conditions: conditionsSchema }),
  z.object({
    ...sourceEditFields,
    kind: z.literal('github'),
    conditions: requestConditionsSchema,
  }),
])

projectsRoutes.patch('/:slug/sources/:name', async (c) => {
  const { db, config } = c.var.ctx
  const slug = c.req.param('slug')
  const name = c.req.param('name')

  const project = await db.query.projects.findFirst({ where: eq(projects.slug, slug) })
  if (!project) return c.json({ error: 'no such project' }, 404)

  const body = sourceEditSchema.safeParse(await c.req.json())
  if (!body.success) {
    return c.json({ error: body.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') }, 400)
  }
  const { expectedHash, kind, ...fields } = body.data

  /**
   * A source's kind is not editable here, and this is the guard that says so.
   *
   * The node is replaced wholesale, so a body claiming the wrong kind would not produce a
   * confused source — it would produce a *different* source under the same name, with the
   * other vocabulary's conditions and none of the ones somebody wrote. The indexed row is
   * what the editor read, so it is the right thing to check against; an un-indexed name is
   * allowed through because there is nothing yet to contradict.
   */
  const indexed = await db.query.sources.findFirst({
    where: and(eq(sources.projectId, project.id), eq(sources.name, name)),
  })
  if (indexed && indexed.kind !== kind) {
    return c.json(
      {
        error:
          `"${name}" is a ${indexed.kind} source and this would rewrite it as ${kind}. ` +
          'Change the kind in .ogun/config.yaml, where the conditions it needs can be ' +
          'written at the same time.',
      },
      400,
    )
  }

  /**
   * The cycle, checked here rather than left to the poll.
   *
   * `pollSource` already refuses a source whose cycle does not exist, and records why —
   * but that refusal happens every five minutes in a table, where this one happens once,
   * in front of the person who just typed it. The poll's check stays: config.yaml can be
   * edited by hand and a cycle can be deleted after this was saved.
   */
  const cycle = await db.query.cycles.findFirst({
    where: and(eq(cycles.projectId, project.id), eq(cycles.name, fields.cycle)),
  })
  if (!cycle) {
    return c.json(
      { error: `no worker or cycle named "${fields.cycle}" in this project` },
      400,
    )
  }

  try {
    const file = await config.mutate(slug, expectedHash, (doc) => {
      // `kind` first, because it is what a reader of the file has to see before the
      // conditions under it mean anything.
      doc.setIn(['sources', name], { kind, ...fields })
    })
    await reindexProject(db, slug, file)
    return c.json({
      sources: await sourceHealth(db, { projectId: project.id }),
      config: { path: file.path, hash: file.hash },
    })
  } catch (err) {
    if (err instanceof ConfigConflict) {
      return c.json({ error: 'config.yaml changed since you loaded it — reload and retry' }, 409)
    }
    if (err instanceof ConfigUnreachable) {
      return c.json(
        {
          error:
            `this control plane has no local path for "${slug}". ` +
            'Run `ogun project sync` on the machine holding the repo.',
        },
        409,
      )
    }
    throw err
  }
})

projectsRoutes.get('/:slug/sources', async (c) => {
  const { db } = c.var.ctx
  const project = await db.query.projects.findFirst({
    where: eq(projects.slug, c.req.param('slug')),
  })
  if (!project) return c.json({ error: 'no such project' }, 404)

  const reports = await sourceHealth(db, { projectId: project.id })

  /**
   * The history rides under the state rather than being a second request, because the
   * follow-up question — *when did it start failing* — is asked within a second of the
   * first one and never on its own.
   *
   * Serial rather than a `Promise.all` fan-out: a project has a handful of sources, not
   * hundreds, and a bounded serial loop is a bounded amount of database at a time.
   */
  const withHistory = []
  for (const report of reports) {
    withHistory.push({ ...report, polls: await recentPolls(db, report.id) })
  }

  const ticket = c.req.query('ticket')
  return c.json({
    sources: withHistory,
    emissions: await recentEmissions(db, project.id, ticket ? { ticket } : {}),
    /**
     * Echoed back so a surface can say "nothing has been emitted for ENG-9999" rather than
     * "no emissions" — different sentences, and only one of them answers what was asked.
     */
    ticket: ticket ?? null,
  })
})

/**
 * What a caller may ask to be reconsidered, and the two shapes are deliberately exclusive.
 *
 * `tickets` is the named act: these keys, nothing else. `class` is the one that matters
 * after a skill changes and the one that can queue a night's work in a keystroke, so it
 * cannot be combined with a list — a body carrying both would leave "did it do what I
 * typed, or everything that looked like it" to whichever branch the server checked first.
 * One route rather than two, because they are one decision with one preview; the `refine`
 * is what makes "exactly one of them" a parse failure with a sentence, rather than a
 * precedence rule a reader has to find in the handler.
 *
 * `apply` defaults to false and that default is the safety property: a POST that reads the
 * ledger and classifies it changes nothing unless the caller says so, so the shape of this
 * route is "show me, then let me press it" rather than "trust me".
 */
const reconsiderSchema = z
  .object({
    tickets: z.array(z.string().min(1)).optional(),
    fate: z.enum(['unjudged', 'declined']).optional(),
    apply: z.boolean().default(false),
  })
  .refine((b) => (b.tickets?.length ? 1 : 0) + (b.fate ? 1 : 0) === 1, {
    message:
      'name either `tickets` or one `fate`, and not both — a class selection and a list of ' +
      'keys are different decisions and the preview can only be of one of them',
  })

/**
 * `POST /api/projects/:slug/emissions/reconsider` — let a ticket be emitted again.
 *
 * Admin-scoped like everything outside `RUNNER_ROUTES`, which is the structural half of
 * `reconsider.ts`'s argument that this is not a retry loop: a runner holds a token that
 * cannot reach this, so no machine can put its own refused work back in the queue.
 *
 * Under `emissions` rather than under `sources/:name`, because the ledger's identity is
 * `(project, external id)` on purpose — two sources whose filters overlap emit once between
 * them, and a route scoped to a source would be able to release a claim that source did not
 * make. 200 for a refusal, unlike `rerun`'s 409: a selection is a *set*, and the ordinary
 * answer is "eleven of these, and here is why not the twelfth" — a status code describing
 * the whole request would have to pick one of those to be about.
 */
projectsRoutes.post('/:slug/emissions/reconsider', async (c) => {
  const { db } = c.var.ctx
  const project = await db.query.projects.findFirst({
    where: eq(projects.slug, c.req.param('slug')),
  })
  if (!project) return c.json({ error: 'no such project' }, 404)

  const body = reconsiderSchema.safeParse(await c.req.json().catch(() => ({})))
  if (!body.success) {
    return c.json(
      { error: body.error.issues.map((i) => i.message).join('; ') },
      400,
    )
  }
  // `fate!` is sound because the refine above has already refused a body with neither:
  // exactly one of the two is present by the time the parse succeeds.
  const selection: EmissionSelection = body.data.tickets?.length
    ? { kind: 'tickets', tickets: body.data.tickets }
    : { kind: 'class', fate: body.data.fate! }

  return c.json(
    await reconsiderEmissions(db, {
      projectId: project.id,
      selection,
      apply: body.data.apply,
    }),
  )
})

/**
 * What the workspace calls its own teams, statuses and labels — so the Sources editor can
 * offer them instead of a blank text box.
 *
 * **Why this is a 200 with a reason rather than an error status.** The suggestions are an
 * aid to a form, not the form's content. Every way this can fail — the project is not
 * connected, the grant lapsed, Linear is down, the token is rate-limited — is a reason to
 * type the value by hand, and none of them is a reason the editor should refuse to open.
 * A 4xx or 5xx here would make the client's error path the thing that decides whether a
 * source can be edited, which is exactly backwards: a source whose credential is dead is
 * the one most likely to need editing. So the shape is always the same, `reachable` says
 * whether to believe the lists, and `reason` is the sentence to show beside them.
 *
 * Verified against the two real grants on this machine, which is also where the design
 * came from: one answered, and one had expired 24 days earlier and returned
 * `AUTHENTICATION_ERROR`. Had the dropdown been authoritative, that second source would
 * have been uneditable.
 *
 * On demand rather than on page load. This is the first outbound Linear call the UI can
 * cause, and it costs a round trip and some of an hourly budget the poller is also
 * spending, so it happens when somebody opens the editor and not when they look at a list.
 */
projectsRoutes.get('/:slug/linear-options', async (c) => {
  const { db } = c.var.ctx
  const project = await db.query.projects.findFirst({
    where: eq(projects.slug, c.req.param('slug')),
  })
  if (!project) return c.json({ error: 'no such project' }, 404)

  const empty = { teams: [], states: [], labels: [] }

  const resolved = await projectLinearCredential(project.slug)
  if (resolved.state !== 'ready') {
    return c.json({ ...empty, reachable: false, reason: resolved.detail })
  }

  try {
    const options = await linearHttp({ credential: resolved.credential }).options()
    return c.json({ ...options, reachable: true, reason: null })
  } catch (err) {
    /**
     * `LinearUnavailable` already distinguishes a rejected credential from a rate limit
     * from a dead socket, and the three want different sentences. They are not collapsed
     * into "could not reach Linear" here for the reason the class exists: an operator
     * reading "rate limited" waits, and an operator reading "linear rejected the oauth
     * access token" reconnects.
     */
    const detail = err instanceof Error ? err.message : String(err)
    return c.json({ ...empty, reachable: false, reason: detail })
  }
})
