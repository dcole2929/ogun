import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
// Type-only: this file is loaded by drizzle-kit and by every server query path, and it
// has no business pulling a yaml parser in behind it.
import type { ControlPlanePolicies } from '../config/project.ts'

/**
 * Postgres owns exactly what GitHub and Linear cannot represent (§4.4): runs, events,
 * cost, and findings identity. PR state and ticket state are read live from those
 * systems and never mirrored here.
 *
 * States and outcomes are text columns rather than pg enums on purpose — adding a
 * value to a pg enum is a migration, and this vocabulary is still moving.
 */

export const projects = pgTable('projects', {
  id: uuid('id').primaryKey().defaultRandom(),
  slug: text('slug').notNull().unique(),
  remoteUrl: text('remote_url'),
  defaultBranch: text('default_branch').notNull().default('main'),
  /**
   * The hash of the `.ogun/config.yaml` this project was last indexed from.
   *
   * `config.yaml` is the definition, but the database is what the foreman actually reads
   * (§5.1) — and the two only meet when something publishes the file. The UI does that
   * itself; a hand-edit or a `git pull` does not, and nothing noticed. The triage fan-in
   * merged and sat inert for fourteen hours exactly this way, with every command
   * reporting success against a definition nobody was running.
   *
   * Storing the hash makes the difference computable: the file on disk hashes to
   * something else, or it does not. Null for a project registered before this existed,
   * which reads as "unknown" rather than as drift.
   */
  configHash: text('config_hash'),
  /**
   * The skills that were indexed alongside that config, hashed together.
   *
   * A second hash rather than one combined with the config's, so the warning can say
   * which of the two moved — they are edited by different acts and the remedy reads
   * differently even though the command is the same.
   *
   * Skills are not in `config.yaml` at all; `ogun project sync` discovers them from the
   * repo and ships them with it. A drift check that hashed only the config would
   * therefore report `synced` after a `SKILL.md` edit, while the indexed copy went stale
   * — and `worker.version_hash` folds the skill hash in precisely so a run can answer
   * "did this finding stop appearing because we fixed the code, or because I edited the
   * skill?" (§6). Stale skill versions corrupt that answer quietly.
   */
  skillsHash: text('skills_hash'),
  /**
   * This project's control-plane policies, as of the config it was last indexed from.
   *
   * `policies:` was declared in `config.yaml`, parsed by `policiesSchema`, posted here by
   * `ogun project sync` — and dropped on arrival. There was no column, and `applySync`
   * never looked at `body.policies`. `failureBreakerThreshold: 5` meant three, because
   * the only reader was a constant in `foreman/admission.ts`, and the Workers page
   * hardcoded a copy of that same constant to tell you how close a worker was to
   * tripping. Three places, one of them a browser, none of them the file.
   *
   * `ControlPlanePolicies` and not `Policies`, and that is the load-bearing part of this
   * column. `allowSandboxDowngrade` and `maxOpenPullRequests` are gates on what an agent's
   * own work may become, and the runner reads them from the git blob at the pinned base
   * precisely because a modifier can write to its checkout (§4.6, ADR-0009). A stored copy
   * of one of those would be a second answer to a question that must only have one, sat
   * somewhere a later caller can find it without knowing which copy counted. The type
   * makes that unreachable rather than merely discouraged: those keys are not in it, so
   * `project.policies.maxOpenPullRequests` does not compile.
   *
   * Null for a project that has not synced since this column existed, which reads as "we
   * have never been told" and resolves to the defaults. Deliberately distinct from a row
   * holding the defaults as values: that one is a project whose config we have read and
   * whose policies happen to be the standard ones. Different facts, different
   * representations, principle 6 — and `projectPolicies` in the server hands both the
   * numbers and which of the two it was to any caller that wants to say so.
   */
  policies: jsonb('policies').$type<ControlPlanePolicies>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const skills = pgTable(
  'skills',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Null for a global skill living in ~/.ogun/skills. */
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** Repo-relative for a project skill; never an absolute host path (§4.5). */
    sourcePath: text('source_path').notNull(),
    versionHash: text('version_hash').notNull(),
    displayName: text('display_name'),
    shortDescription: text('short_description'),
    defaultPrompt: text('default_prompt'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** project | global — where it was discovered, which is also its precedence. */
    origin: text('origin').notNull().default('project'),
    /**
     * The SKILL.md text, so the UI can show what a worker will actually do without the
     * server reaching into a project's filesystem (§4.5). An index of git, not a second
     * source of truth: `ogun project sync` overwrites it wholesale every time.
     */
    body: text('body'),
    /** Reference files beside SKILL.md, repo-relative. The shared procedure lives here. */
    referencePaths: text('reference_paths').array().notNull().default(sql`'{}'::text[]`),
    allowImplicitInvocation: boolean('allow_implicit_invocation').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('skills_project_name_idx').on(t.projectId, t.name)],
)

export const workers = pgTable(
  'workers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    skillId: uuid('skill_id').references(() => skills.id, { onDelete: 'set null' }),
    skillRef: text('skill_ref').notNull(),
    runtime: text('runtime').notNull(),
    /**
     * The model this worker runs on, as the config wrote it — an alias (`opus`), a pinned
     * id (`claude-opus-5-5`), or null to take the runtime's default.
     *
     * Was `model_role`, holding `worker` or `reviewer` for a router to resolve. The roles
     * are gone: `reviewer` already meant something else one field away in `permissions`,
     * so a config said the word twice meaning two unrelated things.
     */
    model: text('model'),
    /** `low` | `medium` | `high` | `xhigh` | `max` | `ultra`, or null to send no flag. */
    effort: text('effort'),
    /**
     * Whether this worker's container starts the project's stack.
     *
     * Null means derive it — from whether the job runs in the project's image, which is
     * what every worker did before this column. Not a boolean defaulting to false: the
     * three states are "yes", "no" and "nobody has said", and collapsing the third into
     * either of the first two would change behaviour for every existing worker.
     */
    services: boolean('services'),
    permissions: text('permissions').notNull().default('reviewer'),
    sandbox: text('sandbox').notNull().default('container'),
    /**
     * Bumped when the worker's resolved config changes. With skill_version on every
     * run it answers: did this finding stop appearing because we fixed the code, or
     * because I edited the worker?
     */
    versionHash: text('version_hash').notNull(),
    config: jsonb('config').notNull().$type<Record<string, unknown>>(),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** Bumped on every sync, so "did this change?" is answerable without diffing config. */
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('workers_project_name_idx').on(t.projectId, t.name)],
)

export const cycles = pgTable(
  'cycles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** nodes[] + edges[] {from, to, onDepFailure}. A single worker is a one-node cycle. */
    definition: jsonb('definition').notNull().$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('cycles_project_name_idx').on(t.projectId, t.name)],
)

export const schedules = pgTable('schedules', {
  id: uuid('id').primaryKey().defaultRandom(),
  cycleId: uuid('cycle_id')
    .notNull()
    .references(() => cycles.id, { onDelete: 'cascade' }),
  cron: text('cron').notNull(),
  tz: text('tz').notNull().default('UTC'),
  /** skip | runOnce — WSL2 stops when Windows sleeps, so this is load-bearing (§4.2). */
  onMissed: text('on_missed').notNull().default('skip'),
  lastRunAt: timestamp('last_run_at', { withTimezone: true }),
  enabled: boolean('enabled').notNull().default(true),
})

export const cycleRuns = pgTable(
  'cycle_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Null once that cycle is gone from config.yaml; the two snapshots below survive it. */
    cycleId: uuid('cycle_id').references(() => cycles.id, { onDelete: 'set null' }),
    /** Snapshot, so history stays readable after a rename or a removal. */
    cycleName: text('cycle_name').notNull(),
    /**
     * The definition this run was created from, frozen at creation.
     *
     * Not a convenience: `cycles.definition` is rewritten in place on every
     * `ogun project sync`, and release and staging decisions used to re-read that live
     * row mid-flight. Editing config.yaml while a cycle was running could therefore
     * strand a dependent that had already been given its `dependsOn`, or flip a reviewer
     * from staging to publishing raw between starting and finishing. A run is executed
     * against the graph it began with.
     */
    definition: jsonb('definition').notNull(),
    trigger: text('trigger').notNull(),
    state: text('state').notNull().default('running'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (t) => [index('cycle_runs_cycle_started_idx').on(t.cycleId, t.startedAt)],
)

export const jobs = pgTable(
  'jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cycleRunId: uuid('cycle_run_id')
      .notNull()
      .references(() => cycleRuns.id, { onDelete: 'cascade' }),
    /**
     * Null once that worker is gone from config.yaml; `workerName` below survives it.
     *
     * This used to cascade, which made a job a child of a config row rather than a
     * historical fact — so renaming a worker (a delete plus an insert, as far as
     * `reindexProject` is concerned) silently took every run, event and coverage row it
     * had ever produced with it. §4.4 is explicit that runs and coverage are what this
     * database exists to own; they cannot be deleted by editing a file.
     */
    workerId: uuid('worker_id').references(() => workers.id, { onDelete: 'set null' }),
    /** Snapshot, so history stays readable after a rename or a removal. */
    workerName: text('worker_name').notNull(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** The node key inside the cycle definition this job was created from. */
    nodeKey: text('node_key').notNull(),
    /** The literal text handed to the agent, not a reference the runner expands (§5.1). */
    prompt: text('prompt').notNull(),
    dependsOn: text('depends_on').array().notNull().default(sql`'{}'::text[]`),
    /** Capability labels a runner must advertise to claim this (§4.5). */
    requires: text('requires').array().notNull().default(sql`'{}'::text[]`),
    state: text('state').notNull().default('queued'),
    priority: integer('priority').notNull().default(0),
    availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
    attempts: integer('attempts').notNull().default(0),
    claimedBy: text('claimed_by'),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('jobs_claimable_idx').on(t.state, t.availableAt, t.priority),
    uniqueIndex('jobs_cyclerun_node_idx').on(t.cycleRunId, t.nodeKey),
  ],
)

export const runs = pgTable(
  'runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => jobs.id, { onDelete: 'cascade' }),
    /** Null once that runner is forgotten; the name below survives it. */
    runnerId: uuid('runner_id').references(() => runners.id, { onDelete: 'set null' }),
    /** Snapshot, so history stays readable after a rename or a forget. */
    runnerName: text('runner_name').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    outcome: text('outcome'),
    /** Why, when the outcome alone doesn't say — gate failure reason, error message. */
    detail: text('detail'),
    /**
     * What the node wanted a person to know, in its own words: triage naming the
     * reviewers that did not run, a reviewer saying its pass was inconclusive.
     *
     * Not folded into `detail`, which is the control plane's account of why a run ended
     * badly. One column for both would make "the agent has something to tell you"
     * indistinguishable from "the run broke" — and the case this exists for is a run
     * that succeeded while describing a night that did not. Triage wrote
     * "security-review errored and produced nothing … nothing looked at that surface
     * tonight" and it was thrown away, which is principle 6 inverted in the one node
     * whose job is assembling the coverage picture.
     */
    notes: text('notes'),
    repoSha: text('repo_sha'),
    workerVersion: text('worker_version'),
    skillVersion: text('skill_version'),
    runtime: text('runtime'),
    model: text('model'),
    sessionId: text('session_id'),
    /**
     * Rounds of deliver-and-grade this run took (§5.2), which only a modifier's retry
     * loop can push above one.
     *
     * Not to be confused with `jobs.attempts`, which counts *claims of the job* by a
     * runner — a queue concern, decided before a container exists. This counts how many
     * times the agent inside one run was handed the work, and the two can differ in both
     * directions.
     *
     * Nullable, and no default. A row written by a runner that predates the retry loop
     * said nothing about rounds, and backfilling it with `1` would be the control plane
     * inventing evidence about a night nobody measured.
     */
    rounds: integer('rounds'),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    /** List-price estimate where a runtime reports one. Never a bill (§4.7). */
    costCents: integer('cost_cents'),
    durationMs: integer('duration_ms'),
  },
  (t) => [index('runs_job_idx').on(t.jobId), index('runs_started_idx').on(t.startedAt)],
)

export const runEvents = pgTable(
  'run_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    ts: timestamp('ts', { withTimezone: true }).notNull(),
    type: text('type').notNull(),
    payload: jsonb('payload').notNull().$type<Record<string, unknown>>(),
  },
  (t) => [
    /** Makes batch POSTs idempotent — a retried flush collides instead of duplicating. */
    uniqueIndex('run_events_run_seq_idx').on(t.runId, t.seq),
  ],
)

/** Pre-triage and queryable. Reviewers write here; only triage writes to `findings`. */
export const stagedFindings = pgTable(
  'staged_findings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    /**
     * Null once that worker is gone. Staged output is a run artifact — §4.12 keeps it
     * precisely so a finding triage discarded is recoverable rather than gone — so it
     * outlives the worker that produced it, like everything else under a run.
     */
    workerId: uuid('worker_id').references(() => workers.id, { onDelete: 'set null' }),
    /** Snapshot, so history stays readable after a rename or a removal. */
    workerName: text('worker_name').notNull(),
    raw: jsonb('raw').notNull().$type<Record<string, unknown>>(),
    /**
     * The dismissal that kept this reported finding out of the inbox, and why (§4.11).
     *
     * This is the ledger's answer to "what did tonight's review stay silent about, and on
     * whose authority" (principle 6). Suppression is the one thing this system does whose
     * whole effect is an absence, and an absence with no record is indistinguishable from
     * a reviewer that looked and found nothing — the exact collapse principle 6 forbids.
     *
     * Null means this run suppressed nothing about this finding. It does *not* mean the
     * finding reached the inbox: a reviewer feeding triage stages everything and publishes
     * nothing, and that withholding is the graph's doing rather than a dismissal's. The
     * two are told apart by the run's node, not by this column.
     */
    suppressedBy: text('suppressed_by'),
    /**
     * The full account: which dismissal, when it was made, and what state its basis was
     * found in. Written even when the basis could not be checked, because "suppressed on
     * a live check" and "suppressed because nobody could look" are different facts and a
     * reader auditing an empty night needs to be able to separate them.
     */
    suppressionReason: text('suppression_reason'),
  },
  (t) => [index('staged_findings_run_idx').on(t.runId)],
)

export const findings = pgTable(
  'findings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    workerId: uuid('worker_id').references(() => workers.id, { onDelete: 'set null' }),
    fingerprint: text('fingerprint').notNull(),
    path: text('path'),
    line: integer('line'),
    /**
     * The cited code as the runner read it off the disk, normalized (`evidence.ts`).
     *
     * On this table since it was created with nothing writing it. It is written now
     * because it is what a dismissal gets frozen against: the basis has to come from
     * somewhere, and the somewhere is the last run that actually saw the code. Never
     * agent-authored — a snippet an agent could write is a snippet an agent could use to
     * anchor a dismissal to code that does not exist.
     */
    snippet: text('snippet'),
    severity: text('severity').notNull(),
    confidence: integer('confidence'),
    title: text('title').notNull(),
    body: text('body').notNull(),
    status: text('status').notNull().default('open'),
    statusReason: text('status_reason'),
    /**
     * Set when a reviewer re-reports a finding under the revisit budget (§4.11). These
     * were previously validated on the way in and then dropped, which made a
     * confirmed-still-broken re-report indistinguishable from a routine repeat.
     */
    revisitOf: text('revisit_of'),
    revisitReason: text('revisit_reason'),
    /**
     * The fingerprint this finding was merged into, set alongside `status = 'duplicate'`.
     *
     * Kept as a pointer rather than folded away, because triage never deletes, it marks
     * (§4.12). A merge that turns out to be wrong has to be visible and reversible — and
     * "these four rows are one bug" is itself worth reading, since it says something
     * about the reviewers rather than about the code.
     */
    duplicateOf: text('duplicate_of'),
    /**
     * The run that last set `status`, so a status nobody can account for is impossible.
     * Distinct from `lastSeenRun`, which is the last run that *reported* the finding —
     * re-adjudication changes a status precisely when nothing reported it again.
     */
    statusRun: uuid('status_run').references(() => runs.id, { onDelete: 'set null' }),
    /**
     * When a person dismissed this, and what code they dismissed it about (§4.11).
     *
     * Only a person reaches `wontfix` — `applyAdjudications` refuses the status outright —
     * so these four columns are populated by the API call a human makes and by nothing
     * else. That is deliberate: suppression is a standing instruction to stay quiet, and
     * the authority for it has to be a person or it is the machine deciding what the
     * machine reports.
     *
     * `dismissedBasis` is the finding's `snippet` copied at the moment of dismissal, and
     * `dismissedSeverity` the severity it carried then. Together they are what makes the
     * dismissal revocable by events rather than permanent by default: the code changing
     * underneath it, or the same issue coming back materially worse, both lapse it. A
     * dismissal with no basis (one made before this existed, or one whose finding never
     * carried a usable excerpt) still suppresses — refusing to honour a person's decision
     * because Ogun failed to record enough is punishing the wrong party — but the ledger
     * says so on every suppression, so "standing on a live check" and "standing on nobody
     * having looked" never wear the same value.
     *
     * Cleared when the status leaves `wontfix` by any route. A stale basis on an open
     * finding would resurrect the dismissal the next time somebody set the status back.
     */
    dismissedAt: timestamp('dismissed_at', { withTimezone: true }),
    dismissedBasis: text('dismissed_basis'),
    dismissedBasisPath: text('dismissed_basis_path'),
    dismissedSeverity: text('dismissed_severity'),
    firstSeenRun: uuid('first_seen_run').references(() => runs.id, { onDelete: 'set null' }),
    lastSeenRun: uuid('last_seen_run').references(() => runs.id, { onDelete: 'set null' }),
    seenCount: integer('seen_count').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    /** Identity is (project, fingerprint) — the same issue found twice is one row. */
    uniqueIndex('findings_project_fingerprint_idx').on(t.projectId, t.fingerprint),
    index('findings_status_idx').on(t.projectId, t.status),
  ],
)

/** Artifact record of what a run produced. PR lifecycle state lives in GitHub (§4.4). */
export const changes = pgTable('changes', {
  id: uuid('id').primaryKey().defaultRandom(),
  runId: uuid('run_id')
    .notNull()
    .references(() => runs.id, { onDelete: 'cascade' }),
  branch: text('branch'),
  /**
   * The commit the publisher put on `branch`, written with it by `/published`.
   *
   * It is what makes a *re-run* of a job safe now that branch names are no longer unique
   * (the `ogun/<worker>/<run>` shape went, along with the run id that disambiguated it).
   * A second run of the same job mints the same branch name and has to force-push onto a
   * ref somebody can see, and the only thing that licenses that is proof the ref is
   * exactly where Ogun left it: this column compared against the remote's head. See
   * `collisionVerdict` in the runner's `publish.ts`.
   *
   * Nullable, and null is not zero. It is null for a row written before this column
   * existed and for a run whose publish was refused — and the publisher refuses to
   * force-push a branch whose recorded head is null, because "recorded, with nothing to
   * compare" is not the same as "recorded and unchanged". Backfilling it from the remote
   * would be the database inventing a fact about a push nobody witnessed.
   */
  headSha: text('head_sha'),
  baseSha: text('base_sha'),
  patchRef: text('patch_ref'),
  filesChanged: integer('files_changed'),
  testsRun: boolean('tests_run'),
  testsPassed: boolean('tests_passed'),
  prUrl: text('pr_url'),
})

/**
 * The coverage ledger (principle 6). Recording which workers ran in a batch requires a
 * batch identity to hang it on — which is why cycle_runs exists in phase 1.
 */
export const coverage = pgTable(
  'coverage',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cycleRunId: uuid('cycle_run_id')
      .notNull()
      .references(() => cycleRuns.id, { onDelete: 'cascade' }),
    /** Null once that worker is gone; `workerName` survives it. */
    workerId: uuid('worker_id').references(() => workers.id, { onDelete: 'set null' }),
    /** Snapshot, so history stays readable after a rename or a removal. */
    workerName: text('worker_name').notNull(),
    runId: uuid('run_id').references(() => runs.id, { onDelete: 'set null' }),
    selected: boolean('selected').notNull().default(true),
    ran: boolean('ran').notNull().default(false),
    outcome: text('outcome').notNull(),
    findingCount: integer('finding_count').notNull().default(0),
    reason: text('reason'),
  },
  /**
   * Keyed on the name rather than the id, because the id is now nullable and Postgres
   * lets NULLs repeat in a unique index — an upsert targeting it would start inserting
   * duplicate rows into the one table whose entire job is to be true (principle 6).
   * The constraint is the same either way: one row per worker per cycle run.
   */
  (t) => [uniqueIndex('coverage_cyclerun_worker_idx').on(t.cycleRunId, t.workerName)],
)

/** Large blobs live on disk; this is the pointer. Never inlined into postgres. */
export const artifacts = pgTable(
  'artifacts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    /** transcript | patch | adr-draft | raw-output */
    kind: text('kind').notNull(),
    ref: text('ref').notNull(),
    bytes: integer('bytes'),
  },
  (t) => [index('artifacts_run_idx').on(t.runId)],
)

export const runners = pgTable('runners', {
  /**
   * A real identity, separate from the name. The name is a label you chose and may want
   * to change; the id is what a run points at, so renaming a machine does not orphan its
   * history and a name freed by revocation can be reused without the old runs silently
   * re-attaching to the new machine.
   */
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  labels: text('labels').array().notNull().default(sql`'{}'::text[]`),
  maxConcurrency: integer('max_concurrency').notNull().default(2),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  /**
   * What this machine last said about its own model-provider credentials — a
   * `CredentialOutlook`, expiries only, never a token.
   *
   * The control plane used to read `~/.claude/.credentials.json` on *its own* host and
   * call the answer the runner's. That is right on one box and wrong the moment there are
   * two, and it was already wrong on one: an `ANTHROPIC_API_KEY` exported into the
   * runner's systemd unit and not the server's had the runner authenticating perfectly
   * while admission refused every job with a reason that read as certain. A machine is the
   * only thing that can answer for its own disk, so it is the thing that answers.
   *
   * `jsonb` rather than columns per provider, for the reason `workers.config` is jsonb: a
   * third runtime is a new key, not a migration, and a runner that predates one simply
   * does not send it.
   *
   * Null means **never reported**, which is not "no credentials". A runner built before
   * this column existed sends nothing on its claims and must keep being handed work; see
   * `credentialVerdict`.
   */
  credentials: jsonb('credentials'),
  /**
   * When that report arrived. Separate from `last_seen_at`, and the separation is the
   * point rather than duplication.
   *
   * A claim always advances `last_seen_at` and only *sometimes* carries a report — an
   * older runner never does. Folding the two together would mean a machine downgraded, or
   * a field dropped by a proxy, kept its last report looking eternally current while the
   * heartbeat ticked on. Admission would then go on refusing jobs over a token that was
   * refreshed hours ago, which is this feature's own failure mode wearing new clothes.
   *
   * So the report has its own clock and admission ignores one older than
   * `RUNNER_STALE_MS`. Note what does *not* decay: `{ kind: 'at', expiresAt }` is an
   * absolute instant and stays true about that instant forever. What the window protects
   * is the assumption that this machine still holds that credential — a person running
   * `claude` or exporting a key changes the answer, and the fix has to take effect within
   * a poll or two rather than needing a restart.
   */
  credentialsAt: timestamp('credentials_at', { withTimezone: true }),
  /**
   * What this machine's harnesses said they can run — a `RuntimeModels`.
   *
   * Here for `credentials`' reason, which the comment above states plainly: a machine is
   * the only thing that can answer for its own disk. A model catalogue resolved on the
   * control plane describes accounts and CLI versions it cannot see, and two runners can
   * legitimately disagree — one with codex 0.148 and a plan offering `ultra`, another
   * with neither.
   *
   * Null means never reported, not "no models". A runner predating this column sends
   * nothing, and the control plane falls back to the build's static catalogue, which is
   * what every surface used before any of this existed.
   */
  models: jsonb('models'),
  /**
   * When that report arrived, with its own clock for `credentialsAt`'s reason.
   *
   * The window is longer here and deliberately not shared. A stale credential makes
   * admission refuse jobs; a stale catalogue makes a dropdown briefly out of date. One
   * of those is worth being twitchy about.
   */
  modelsAt: timestamp('models_at', { withTimezone: true }),
  /**
   * When somebody asked this machine to look again, which it answers on its next claim.
   *
   * Two timestamps rather than a boolean, because a boolean would need clearing and the
   * thing that would clear it is the report arriving — leaving a window where the flag is
   * still set, the fresh report is already in, and a second probe happens for nothing. A
   * request is outstanding exactly while it is *newer than the report*, so the arrival of
   * a report settles it with no write of its own and no race.
   *
   * Null is the ordinary state: a probe refreshes on its own ten-minute clock and nobody
   * has to ask. This exists for the case the clock cannot serve — somebody has just
   * installed a CLI or switched an account and wants the form to say so now.
   */
  modelsRefreshAt: timestamp('models_refresh_at', { withTimezone: true }),
  /**
   * sha256 of the enrollment token. Per-runner rather than one shared secret so a lost
   * laptop is one revocation rather than a rotation across every machine.
   *
   * Null for a runner that connected before enrollment existed, or on a localhost
   * control plane where no token is required at all.
   */
  tokenHash: text('token_hash'),
  enrolledAt: timestamp('enrolled_at', { withTimezone: true }),
  /** Set rather than deleted, so a revoked runner's runs keep a name to point at. */
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  /** Never connected yet — the enrollment command has been issued but not run. */
  pending: boolean('pending').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  // Unique among live runners only, so revoking frees the name for reuse while the old
  // row keeps its own identity.
  uniqueIndex('runners_live_name_idx')
    .on(t.name)
    .where(sql`${t.revokedAt} is null`),
])

/**
 * A join token minted on the control plane and not yet used.
 *
 * Separate from `runners` because an invite is not a machine: nobody has joined yet, and
 * the machine is the thing that knows its own name. Creating a runner row up front would
 * mean inventing a name for something that may never connect.
 */
export const invites = pgTable('invites', {
  id: uuid('id').primaryKey().defaultRandom(),
  tokenHash: text('token_hash').notNull().unique(),
  /** For the operator's benefit — "the mac". Not a machine name. */
  note: text('note'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /** Single use: set when a machine joins, along with the name it chose for itself. */
  usedAt: timestamp('used_at', { withTimezone: true }),
  usedBy: text('used_by'),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
})

/**
 * Breaker state lives here, not in process memory (§4.3). On WSL2 an in-memory breaker
 * resets on every Windows update — exactly when you'd want it to hold.
 */
export const breakers = pgTable(
  'breakers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workerId: uuid('worker_id')
      .notNull()
      .references(() => workers.id, { onDelete: 'cascade' }),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    openedAt: timestamp('opened_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('breakers_worker_idx').on(t.workerId)],
)

/**
 * A **source**: a configured connection to an outside system that turns tickets into jobs
 * (§4.13, ADR-0013). Written by `ogun project sync` from `sources:` in config.yaml.
 *
 * A row rather than a read of the file, for the reason §5.1 gives for every other
 * definition: the foreman cannot open a YAML file. It has no absolute path to a checkout
 * (§4.5) and a hosted control plane has no checkout at all, so the database is the only
 * thing it can always reach. `config.yaml` is the definition; this is what polls.
 *
 * Note what is *not* here: the API key. A source's credential is per project and belongs
 * in the machine's secret store (ADR-0012), fetched at poll time by slug. A column
 * for it would be a secret sitting in the same database the UI reads — and a `sources` row
 * is rewritten wholesale on every sync, so the key would also have to survive a sync,
 * which means it would have to be in the file, which is the thing being avoided.
 */
export const sources = pgTable(
  'sources',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** `linear` today. Text rather than a pg enum, for the reason at the top of this file. */
    kind: text('kind').notNull(),
    /**
     * The cycle an admitted ticket starts, by name rather than by id.
     *
     * `ogun project sync` deletes and recreates cycle rows as config.yaml changes, so an
     * FK here would be nulled by an ordinary edit and the source would quietly stop
     * emitting. The name is what the file says and what a person would look for.
     */
    cycleName: text('cycle_name').notNull(),
    /** The parsed `SourceConfig` — filter, team, caps. jsonb for `workers.config` reasons. */
    config: jsonb('config').notNull().$type<Record<string, unknown>>(),
    enabled: boolean('enabled').notNull().default(true),
    /**
     * When this source last *looked*, whatever came of it — the cursor `pollMinutes` is
     * measured from, and the claim two overlapping ticks compete for.
     *
     * Advanced before the poll rather than after, the same way `schedules.lastRunAt` is
     * and for the same reason: it is what makes the decision to poll a claim rather than
     * an opinion a second tick can hold at the same time. Null means never polled, which
     * is not the same as polled and found nothing.
     */
    lastPolledAt: timestamp('last_polled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('sources_project_name_idx').on(t.projectId, t.name)],
)

/**
 * That Ogun has already emitted work for a ticket. The whole of idempotency (ADR-0013).
 *
 * A poll every five minutes sees the same ticket every time, and Ogun writes nothing back
 * to Linear (ADR-0004) — so nothing about the ticket ever changes to say "this one has
 * been dealt with". Without this table a source emits a job per ticket per poll, forever:
 * 288 cycle runs a day for one card nobody moved.
 *
 * **Identity is (project, external id), not (source, external id).** A ticket is one piece
 * of work for one repository however Ogun came to notice it, so two sources whose filters
 * overlap emit once between them rather than once each — and renaming or deleting a source
 * in config.yaml does not re-emit its whole backlog, which is what a source-scoped key
 * would do on the day somebody tidies their yaml.
 *
 * **This is not a mirror of ticket state** (ADR-0004). Every column records what *Ogun
 * did*: which ticket, when, into which cycle run, and a hash of what the ticket said at the
 * time. Nothing here answers "what is this ticket's status now" — that is still a live
 * read, and a caller tempted to answer it from this table finds nothing to answer it with.
 *
 * **Only admitted tickets get a row.** A ticket the deterministic filter refused is
 * deliberately not recorded here: it may be admitted next week when somebody adds the
 * label, and a row saying "seen" would make that ticket permanently invisible. The refusal
 * is recorded on the poll instead, where it decays.
 *
 * **There is a way out, and it is `forgotten_at`.** At-most-once was the whole design and
 * it had no exit: a ticket whose scope job was refused at admission, or whose evaluator
 * declined it under a skill that has since been rewritten, was spent forever — nine of
 * thirty-three on the machine this was written against never received a judgement at all.
 * `ogun reconsider` stamps the column instead of deleting the row, and the unique index
 * below is partial on it, so the claim is "at most one *live* emission per ticket" and the
 * history stays where every other reader expects it. See `foreman/reconsider.ts`.
 */
export const sourceEmissions = pgTable(
  'source_emissions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** Null once that source leaves config.yaml; `sourceName` below survives it (§4.4). */
    sourceId: uuid('source_id').references(() => sources.id, { onDelete: 'set null' }),
    /** Snapshot, so the ledger stays readable after a rename or a removal. */
    sourceName: text('source_name').notNull(),
    /** Linear's issue UUID. The identity, and the only thing that must never change. */
    externalId: text('external_id').notNull(),
    /** `ENG-123` — the handle a person searches for. Not the key; the key is the UUID. */
    externalKey: text('external_key').notNull(),
    /**
     * `ticketDigest` at the moment of emission: title, status and description, hashed.
     *
     * A hash and not the text, which is the ADR-0004 line rather than a space saving — a
     * column holding a ticket's body is a copy of Linear's content sitting where a later
     * caller can read it and believe it current. This answers one question and no others:
     * has what we acted on changed since we acted.
     */
    digest: text('digest').notNull(),
    /** The run this ticket became. Null when creating it failed — see `outcome`. */
    cycleRunId: uuid('cycle_run_id').references(() => cycleRuns.id, { onDelete: 'set null' }),
    /**
     * `emitted` | `failed`.
     *
     * The row is written *before* the cycle run is created, so two overlapping polls
     * cannot both emit for one ticket — the unique index is the claim. Which means a
     * `startCycleRun` that throws leaves the claim behind, and that is deliberate and is
     * the same call `scheduler.tick` makes: at most once. The alternative retries every
     * five minutes forever, so a ticket that cannot be turned into a run — a cycle naming
     * a worker that is gone, a definition that will not parse — would spend the night
     * half-creating one. `failed` with the error in `detail` is a fact somebody can act
     * on; a retry loop at 3am is not.
     */
    outcome: text('outcome').notNull().default('emitted'),
    detail: text('detail'),
    /**
     * Where to put the answer, when the thing emitted was a request to revise a pull
     * request: `{ repo, number, branch, headSha }`. Null for every ticket.
     *
     * **Addressing, not content** — the ADR-0004 line runs between them. `digest` above
     * refuses to hold a ticket's body because a later caller would read it and believe it
     * current; none of these four is a copy of anything a person wrote. `externalKey`
     * already holds `owner/repo#42`, and `externalId` is a hash *of* `headSha` among
     * other things, so the round's identity is here either way. This writes it down in a
     * shape a later step can act on instead of one it would have to parse back out of a
     * label.
     *
     * The alternative was re-reading the pull request at claim time. That is a second
     * request to GitHub for facts this row already knew, and worse, it answers a
     * different question: the tip *now* rather than the commit the review was written
     * against. The gap between those two is exactly what the publish has to refuse on.
     */
    changeRequest: jsonb('change_request'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /**
     * When a person released this claim so the ticket could be emitted again, and null
     * for every row a poll wrote — which is all but a handful of them.
     *
     * **Stamped rather than deleted**, and the difference is everything this column is
     * for. A delete does release the claim, which is why it was the hand-written escape
     * hatch for a year, and it also takes the only link between a cycle run and the ticket
     * it was about with it: `routes/runs.ts` and `routes/jobs.ts` both find a run's ticket
     * by `where cycle_run_id = …` here, so the runs that already happened would quietly
     * lose their subject. The judgement is what is being withdrawn — "this ticket is
     * spent" — and not the evidence that it was emitted on the 17th, cost 31 cents and was
     * declined. A second emission therefore reads as what it is: the same ticket, twice,
     * with the instant somebody decided to look again recorded between them.
     *
     * A timestamp and not a boolean, because "when" is the question asked next: the answer
     * is only that the next poll re-emits it, and a reader looking at a forgotten row
     * wants to know whether that poll has had time to come round yet.
     */
    forgottenAt: timestamp('forgotten_at', { withTimezone: true }),
  },
  (t) => [
    /**
     * The claim, and the dedupe: at most one *live* emission per ticket per project,
     * enforced by pg.
     *
     * Partial on `forgotten_at` rather than total, which is what lets a forgotten row stay
     * in the table at all — a total index would make the re-emission of a reconsidered
     * ticket conflict with its own history and `emit`'s `onConflictDoNothing` would file it
     * away as "already dealt with", silently, forever. Two overlapping polls still race
     * for one row because a live claim is still unique, which is the property the whole
     * table exists for.
     *
     * Every insert has to name the predicate — `on conflict (project_id, external_id)
     * where forgotten_at is null` — because postgres infers a partial index only from a
     * matching one. An insert that forgets it does not silently stop deduplicating: it
     * throws `no unique or exclusion constraint matching the ON CONFLICT specification`,
     * which is the failure mode worth having.
     */
    uniqueIndex('source_emissions_project_external_idx')
      .on(t.projectId, t.externalId)
      .where(sql`${t.forgottenAt} is null`),
    index('source_emissions_cycle_run_idx').on(t.cycleRunId),
  ],
)

/**
 * One look at the outside world, and what came of it — the coverage ledger for a trigger
 * (principle 6).
 *
 * A source that stops working stops doing *nothing visible*. The key expired, the team key
 * was renamed, the status list has a typo, Linear returned a rate-limit error at 3am: every
 * one of those looks identical from outside to a quiet week, and identical to a poll loop
 * that was never started. Those are different facts, and this is where they stop sharing a
 * name — the argument the `coverage` table makes about workers, applied to the thing
 * upstream of them.
 *
 * A row per poll, always, including the ones that found nothing: "looked and nothing
 * matched" is the fact worth being able to prove. At the default cadence that is ~288 rows
 * a day per source, which is less than one run's events and is the price of being able to
 * answer the question at all. Nothing prunes it yet, which it shares with `run_events`.
 */
export const sourcePolls = pgTable(
  'source_polls',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** Null once that source leaves config.yaml; the name survives it. */
    sourceId: uuid('source_id').references(() => sources.id, { onDelete: 'set null' }),
    sourceName: text('source_name').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    /**
     * `ok` | `refused` | `failed`, and the three are not degrees of one thing.
     *
     * `refused` is a poll that never reached Linear because something local was missing —
     * no API key for this project, a `cycle:` naming a cycle that does not exist. The fix
     * is on this machine and the detail names it. `failed` is a poll that asked and did
     * not get an answer: an expired key, a rate limit, a network. `ok` covers everything
     * else, including finding nothing.
     */
    outcome: text('outcome').notNull(),
    /**
     * Which kind of "did not get an answer" — `auth` | `ratelimited` | `transport` |
     * `local` — and null for anything that is not a `failed` poll.
     *
     * `LinearUnavailable` has kept three kinds apart since it was written, for the reason
     * principle 6 keeps every trio apart: **the remedies differ**. `auth` is somebody's
     * credential and only a person can fix it. `ratelimited` fixes itself in one cadence.
     * `transport` is the network, or a Linear change worth knowing about. `local` is the
     * fourth that only shows up here — a renewal that succeeded at Linear and could not be
     * written to this machine's config — and it is a `failed` rather than a `refused`
     * because the poll did reach the network.
     *
     * Recorded rather than derived, and that is the whole reason for the column. The
     * classification exists for one statement inside `pollSource` and was then flattened
     * into a prose `detail`; every reader downstream — a route, a table, a status rail —
     * had to recover it by matching a prefix on that sentence, which is a second
     * implementation of a rule living in a string somebody will one day reword. The
     * failure mode is silent and exactly the one this table exists to prevent: three
     * different remedies collapsing back into "poll failed".
     *
     * Nullable rather than defaulted, because `ok` and `refused` genuinely have no kind
     * and a `failed` row written by a build that could not classify what it caught (the
     * unforeseen-error catch in `pollSources`) is honestly "failed, kind unknown". A
     * default would make that indistinguishable from a real classification.
     */
    kind: text('kind'),
    /** Tickets the poll read. */
    seen: integer('seen').notNull().default(0),
    /** Tickets the deterministic filter admitted. */
    admitted: integer('admitted').notNull().default(0),
    /** Admitted tickets that became a cycle run in this poll. */
    emitted: integer('emitted').notNull().default(0),
    /** Admitted tickets left for the next poll by `maxPerPoll`. */
    trimmed: integer('trimmed').notNull().default(0),
    /** Whether `maxPages` stopped the read before the end of the list. */
    truncated: boolean('truncated').notNull().default(false),
    /**
     * The sentence a person needs: the error, or — when nothing was admitted — the
     * statuses that were actually on the tickets it read. A `status: [To Do]` against a
     * workflow state called `Todo` is otherwise a source that polls forever, matches
     * nothing, and reports success.
     */
    detail: text('detail'),
  },
  (t) => [index('source_polls_source_started_idx').on(t.sourceId, t.startedAt)],
)
