export type SystemInfo = {
  controlPlane: {
    bind: string
    port: number
    tokenRequired: boolean
    addresses: string[]
    reachabilityWarning: string | null
    configPath: string
  }
  host: {
    git: string | null
    docker: string | null
    claude: string | null
    codex: string | null
    baseImage: boolean
    claudeCredentials: boolean
    codexCredentials: boolean
    isRunner: boolean
    runnerName: string | null
  }
  /**
   * What `model: worker` and `model: reviewer` resolve to on the control-plane host, and
   * the environment variable that changes each one.
   *
   * Read-only on this page, and the honest caveat travels with it: the variables live on
   * whichever machine runs the *runner*, and a control plane cannot read another machine's
   * environment. The page says whose answer this is rather than implying it is every
   * runner's. A worker that needs a specific model names it in its own `model:` field,
   * which is editable and is per worker rather than per machine.
   */
  modelRouter: Array<{
    runtime: string
    /** Empty string means "send no `-m`" — the harness picks its account default. */
    model: string
    source: 'default' | 'env'
    env: string
  }>
  /**
   * What each runtime may be set to, best first, as *this build* knows it.
   *
   * Served rather than duplicated here: a second copy of this list in the browser bundle
   * is a list that goes stale on its own schedule, and the form's job is to offer what
   * the build knows rather than what it was written believing.
   */
  modelCatalogue: Record<string, readonly string[]>
  /**
   * What the fleet can actually run, merged from each live runner's own report.
   *
   * This is the list the form offers. `probed` says whether a machine was *asked* —
   * codex can be (`codex debug models`), claude cannot — and `runners` names which
   * machines have it, so the form can say "2 of 3" rather than silently offering a model
   * one runner will refuse.
   *
   * Empty when no runner has reported, and the server falls back to `modelCatalogue`.
   */
  modelFleet: Record<
    string,
    Array<{
      id: string
      efforts: readonly string[]
      hidden?: boolean
      defaultEffort?: string
      runners: string[]
      probed: boolean
    }>
  >
  /** The models codex hides from its own picker, for a note beside them. */
  hiddenModels: readonly string[]
  /**
   * Which effort levels each model accepts, keyed `runtime:model`.
   *
   * A map rather than one list because the runtimes disagree and codex disagrees with
   * itself: `ultra` exists on codex and not claude, and not on three of codex's five
   * models. Resolved on the server so the browser holds no copy of that rule.
   */
  modelEfforts: Record<string, readonly string[]>
  /**
   * Which projects have an API key on the control-plane machine, by name.
   *
   * Presence only, and there is no field for a value — the server's type has none either
   * (ADR-0012). The browser is never handed a secret, so there is nothing here for a
   * screenshot, a devtools network panel, or a bug report to carry away.
   */
  projectSecrets: Array<{ project: string; name: string; state: 'present' | 'empty' }>
  /**
   * Whether this control plane will accept a key typed into this browser, and what to say
   * instead when it will not.
   *
   * The condition is the transport — loopback, or an operator who declared a TLS
   * terminator in front — and it is evaluated on the server. The page could work it out
   * from `controlPlane.bind`, and then a security rule would have two implementations, one
   * of them in a bundle anybody can edit. This field only decides whether a form is worth
   * rendering; the server refuses regardless of what the page does.
   */
  projectSecretWrites: {
    allowed: boolean
    /** Null when allowed. Written for an operator, and names the CLI, which always works. */
    reason: string | null
    /** The closed set the server accepts, so the form cannot offer a name nothing reads. */
    names: string[]
  }
  checkouts: Array<{ slug: string; path: string; present: boolean }>
  counts: { projects: number; runs: number; openFindings: number; queuedJobs: number }
}

/** One node a waiting job is held by, and what has become of it. */
export type JobDependency = {
  nodeKey: string
  /** Null when no job exists for that node key at all — reported, never assumed away. */
  state: string | null
  /**
   * Whether that state is one a job cannot leave (`succeeded`, `failed`, `skipped`).
   *
   * Computed on the server from core's `isTerminal`, because the release rule is "every
   * dependency has gone terminal" and the browser must not own a second copy of the
   * job-state vocabulary. What it buys the page: a dependency still running is a job that
   * will move on its own, and a job still `blocked` behind dependencies that have all
   * gone terminal is one nothing is going to move.
   */
  terminal: boolean
}

export type PendingJob = {
  job: {
    id: string
    nodeKey: string
    state: string
    createdAt: string
    cycleRunId: string
    /** Node keys, snapshotted when the job was created — not the live graph. */
    dependsOn: string[]
  }
  requires: string[]
  /** The cycle this job is a node of, by its snapshotted name. */
  cycle: { name: string }
  /** `dependsOn`, in order, each with the state of the sibling job that key names. */
  dependencies: JobDependency[]
  worker: { id: string; name: string }
  project: { slug: string }
  /**
   * Why this job is still queued. `claimable` means a runner that could take it is up
   * right now; `offline` means one exists and is not; `unmatched` means no runner
   * registered here has ever advertised what it needs, and it will wait forever.
   *
   * This was a boolean, and the two non-claimable cases were the same value. A job whose
   * only capable machine is rebooting was reported as "nothing can run this", which is
   * both false and the same sentence shown for the case where it is true.
   */
  reach: 'claimable' | 'offline' | 'unmatched'
  /** The labels nothing here advertises. Non-empty exactly when `reach` is `unmatched`. */
  missing: string[]
}

/**
 * Which ticket a run is about, when a source started it.
 *
 * No title, and the url is built rather than stored — see the runs route. The ledger
 * keeps a digest and not the ticket's text, because a mirrored copy of Linear's content
 * is one a later reader believes is current (ADR-0004), and Linear's canonical url
 * carries a title-derived slug for the same reason.
 *
 * `url` is null for a project with no live Linear grant: the identifier still renders,
 * unlinked, rather than becoming an anchor that goes nowhere.
 */
export type RunTicket = { key: string; url: string | null }

/**
 * One registered application, and the projects that authenticate through it.
 *
 * `usedBy` is the field the page existed without: a credential shared by three projects
 * looked like three credentials, and rotating it looked like three jobs. Nothing here is
 * a secret — `identifiesAs` is the half that is already in every authorization URL and on
 * the provider's own settings page.
 */
/**
 * What the Settings page knows about GitHub.
 *
 * `actor` is the field that matters: it is the login Ogun acts as, and the difference
 * between `ogun[bot]` and a person's own account is the difference between "opened by
 * Ogun" being a fact and being a guess from the branch name.
 */
export type GithubSettings = {
  connections: Array<{
    project: string
    application: string
    actor: string
    appId: string | null
    installationId: string | null
    account: string | null
    expiresAt?: number
    malformed?: string
  }>
  registerUrl: string
}

export type ApplicationRow = {
  name: string
  provider: string | null
  method: string | null
  identifiesAs: string | null
  usedBy: string[]
  /** Set when this build cannot read the entry. Listed anyway — see the route. */
  malformed: string | null
}

export type RunSummary = {
  /**
   * Only on the list; the detail route returns the full `produced` breakdown.
   *
   * `changed` rather than `prUrl !== null`, because a patch that exists and was not
   * published is the row worth noticing and the two look identical through a nullable
   * url. A `changes` row with no branch means the publisher refused or has not run
   * (§4.4) — work done and nothing to open.
   */
  produced?: {
    findings: number
    changed: boolean
    branch: string | null
    prUrl: string | null
  }
  /**
   * The ticket this run is about, when a source started it.
   *
   * Optional as well as nullable: a control plane that predates this field sends no key,
   * and the page renders a dash rather than throwing.
   */
  ticket?: RunTicket | null
  /**
   * Whether this run's job may be run again, and the sentence to show when it may not.
   *
   * Decided by the server — see `rerunVerdict`. The page has nearly enough to work it out
   * and deliberately does not: the rule is about *any* run of the job, so a row deriving
   * it from itself would offer a re-run on the failed first attempt of a job whose second
   * attempt opened a pull request. One answer, from one function, for the list, the run
   * page and the route that honours the press.
   *
   * Optional: a control plane that predates the field sends nothing, and the control is
   * then simply absent rather than offered and refused.
   */
  rerun?: { available: boolean; reason: string | null }
  run: {
    id: string
    outcome: string | null
    detail: string | null
    /** What the node wrote for a person to read. Not `detail` — see `runs.notes`. */
    notes: string | null
    startedAt: string
    endedAt: string | null
    durationMs: number | null
    /**
     * Rounds of deliver-and-grade (§5.2). Above one only when a modifier's patch was
     * refused and it was given another attempt. Null for a run recorded by a runner that
     * predates the retry loop, which is not the same as one.
     */
    rounds: number | null
    repoSha: string | null
    runtime: string | null
    model: string | null
    inputTokens: number | null
    outputTokens: number | null
  }
  job: { id: string; nodeKey: string; state: string; cycleRunId: string; prompt?: string }
  worker: { id: string; name: string; permissions?: string }
  project: { slug: string }
}

/**
 * Whether a run is still going — one rule, because two pages ask and they must not
 * disagree about the same row.
 *
 * `endedAt === null` on its own is the obvious test and it is wrong about exactly one
 * row, in the direction that matters. A run whose runner died never reports, so it has no
 * `endedAt` and no outcome, and the sweep moves its job to `failed`: on that reading it
 * is indistinguishable from a run that started four seconds ago. The list would give it a
 * pulsing dot and a clock counting up days after it stopped, and the run page would hold
 * a refetch and an `EventSource` open on a stream that will never produce another frame.
 * An absence shown as a dash is a gap; an absence shown as "running" is a claim.
 *
 * So: the run has not ended *and* its job is somewhere the queue can still move it.
 */
const IN_FLIGHT = new Set(['queued', 'claimed', 'running'])
export const isInFlight = (r: Pick<RunSummary, 'run' | 'job'> | undefined): boolean =>
  r !== undefined && r.run.endedAt === null && IN_FLIGHT.has(r.job.state)

export type RunEventRow = {
  id: string
  seq: number
  ts: string
  type: string
  payload: Record<string, unknown>
}

/**
 * `Omit<…, 'produced'>` rather than a plain intersection: the two routes put different
 * things under that key — a count on the list, the breakdown here — and intersecting them
 * produced a type claiming both at once. `findings` was `number & Array<…>`, and once the
 * list's version grew a `prUrl` the detail type would have advertised a field the detail
 * route does not send, which typechecks and is `undefined` at runtime.
 */
export type RunDetail = Omit<RunSummary, 'produced'> & {
  events: RunEventRow[]
  artifacts: Array<{ id: string; kind: string; ref: string; bytes: number | null }>
  /**
   * What the run produced. Findings are one kind of output, not the point — a modifier
   * produces a patch and a branch, an architecture reviewer a proposed ADR, and plenty
   * of runs produce nothing at all.
   */
  produced: {
    findings: Array<Record<string, unknown>>
    /** Reported and not allowed to be said, because somebody had already dismissed it. */
    suppressed: Array<{
      finding: Record<string, unknown>
      dismissal: string | null
      reason: string | null
    }>
    promoted: Array<{
      id: string
      fingerprint: string
      title: string
      severity: string
      status: string
      seenCount: number
      firstSeenHere: boolean
    }>
    changes: Array<{
      id: string
      branch: string | null
      filesChanged: number | null
      testsPassed: boolean | null
      prUrl: string | null
    }>
  }
}

export type FindingRow = {
  finding: {
    id: string
    fingerprint: string
    title: string
    body: string
    severity: string
    status: string
    path: string | null
    line: number | null
    seenCount: number
    updatedAt: string
  }
  worker: { name: string } | null
  project: { slug: string }
}

/**
 * A note one run wrote, carrying the batch it belongs to.
 *
 * Notes are written per run and read per batch — "which surface did nobody look at last
 * night" is a coverage question — so the ledger matches these on `runId`.
 */
export type RunNote = {
  runId: string
  cycleRunId: string
  startedAt: string
  outcome: string | null
  notes: string
  worker: { name: string }
  project: { slug: string }
}

export type CoverageRow = {
  coverage: {
    outcome: string
    ran: boolean
    selected: boolean
    findingCount: number
    reason: string | null
    /** Null when the worker never ran. What a `RunNote` is matched on. */
    runId: string | null
  }
  cycleRun: { id: string; startedAt: string; state: string }
  cycle: { name: string }
  worker: { name: string }
}

export type SkillSummary = {
  skill: {
    id: string
    name: string
    displayName: string | null
    shortDescription: string | null
    defaultPrompt: string | null
    sourcePath: string
    origin: string
    referencePaths: string[]
    allowImplicitInvocation: boolean
    versionHash: string
    bodyLength: number
  }
  project: { slug: string } | null
  workers: Array<{ id: string; name: string; runtime: string; enabled: boolean; origin: string }>
}

export type SkillDetail = {
  skill: SkillSummary['skill'] & { body: string | null }
  workers: Array<{
    id: string
    name: string
    runtime: string
    permissions: string
    sandbox: string
    enabled: boolean
    origin: string
  }>
  project: { slug: string }
}

/** One lens in a worker's gate, as the server describes it. */
export type GateLens = {
  name: string
  method: 'tool' | 'agent'
  /**
   * `mandatory` is a lens this worker cannot remove — the three a modifier is held to.
   * `default` is the standing rubric over an output document, which it can switch off.
   * `declared` is one it asked for in `verify.expectations`.
   */
  origin: 'mandatory' | 'default' | 'declared'
  why?: string
  /** Set on a default this worker switched off, and names how. */
  skipped?: 'skipDefaultLenses' | 'lensProfile'
  model?: string
}

/** What the server says about the gate rules themselves, independent of any worker. */
export type LensPolicy = {
  mandatory: Record<string, Array<{ name: string; why: string }>>
  defaults: Array<{ name: string; why: string }>
  bootstrapSwap: { from: string; to: string; why: string }
}

/**
 * The verify block as it is written in config.yaml — what the form edits and the schema
 * parses. `reviewer.runtime` is in the schema and refused when it differs from the
 * worker's own runtime; the form offers the model and says why the runtime is not on
 * offer.
 */
export type VerifyBlock = {
  expectations: Array<{
    name: string
    method: 'tool' | 'agent'
    command?: string
    prompt?: string
    model?: string
  }>
  skipDefaultLenses: string[]
  lensProfile: 'default' | 'none'
  reviewer?: { runtime?: string; model?: string }
}

export type WorkerRow = {
  worker: {
    id: string
    name: string
    skillRef: string
    runtime: string
    model: string | null
    effort: string | null
    services: boolean | null
    permissions: string
    sandbox: string
    enabled: boolean
    versionHash: string
    config: Record<string, unknown>
  }
  project: { slug: string }
  /**
   * Where the bound skill came from — `builtin` for one of Ogun's own disciplines,
   * `project` for one this repo wrote, `machine` for `~/.ogun/skills`. Null when the
   * worker names a skill that is not indexed, which is what a rename that has not been
   * synced looks like.
   */
  skillOrigin: string | null
  /** Null when this worker has never failed. */
  breaker: { consecutiveFailures: number; openedAt: string | null } | null
  /** Null when the worker has no `schedule:` — it only runs when triggered. */
  schedule: {
    cron: string | null
    tz: string | null
    onMissed: string | null
    lastRunAt: string | null
    enabled: boolean | null
  } | null
  nextRun: string | null
  /**
   * The named cycle that runs this worker, when one does. Its schedule replaces the
   * worker's own — a worker cannot be scheduled twice.
   */
  drivenBy: { cycle: string; schedule: string | null; nextRun: string | null } | null
  /**
   * What a run would actually use. `skill` means the worker inherits its skill's
   * default_prompt rather than having none of its own.
   */
  effectivePrompt: { text: string; source: 'worker' | 'skill' | 'fallback' }
  /**
   * What grades this worker's output — the lenses that run, and the ones it opted out of.
   *
   * Described by the server from core's rules, never computed here. The mandatory entries
   * are the point of showing it at all: a person reading `lensProfile: none` has every
   * reason to think they switched the gate off, and for a modifier they did not.
   */
  gate: { lenses: GateLens[]; ungated: boolean }
}

/** What the config.yaml looks like after an edit, so the UI can show what it changed. */
export type ConfigSnapshot = { path: string; hash: string; text: string }

export type WorkerInput = {
  projectSlug: string
  name: string
  skill: string
  runtime: string
  model: string
  permissions: string
  sandbox: string
  prompt?: string
  /** Cron expression. Empty string removes the schedule. */
  schedule?: string
  onMissed?: string
  enabled: boolean
  /**
   * The verify gate. `null` removes the block; omitting the key says nothing about it and
   * leaves whatever config.yaml has.
   *
   * Those two are not the same request, which is why this is not `VerifyBlock |
   * undefined`: a form that posted `{}` for "I did not touch the gate" would write an
   * empty `verify:` into somebody's file, and a worker on the defaults has to look like a
   * worker with no `verify:` key in the diff a person is about to commit.
   */
  verify?: VerifyBlock | null
  /** Compare-and-swap token, so two tabs cannot silently clobber each other. */
  expectedHash?: string
}

/** Thrown when the control plane needs a token this browser has not presented yet. */
export class Unauthorized extends Error {}

const json = async <T,>(path: string, init?: RequestInit): Promise<T> => {
  // credentials: same-origin so the session cookie rides along. Without it a
  // token-protected control plane serves a page that cannot talk to itself.
  const res = await fetch(path, { credentials: 'same-origin', ...init })
  if (res.status === 401) throw new Unauthorized('this control plane requires a token')
  if (!res.ok) throw new Error(await refusal(path, res))
  return res.json() as Promise<T>
}

/**
 * What to put in front of a person when the control plane refuses.
 *
 * Every route here answers a refusal with `{ error: <sentence> }`, and those sentences are
 * written to be read: the re-run rules name the pull request a second run would duplicate
 * and what to do instead. This used to throw the path, the status and the raw body, so a
 * page rendered `/api/runs/…/rerun: 409 {"error":"this work was published as …"}` — the
 * sentence arriving wearing its own transport, with the quotes and the backslashes still
 * on it. Two pages already carry a regex to dig it back out, which is the signal that the
 * digging belongs here instead.
 *
 * The old form survives for everything *not* shaped like that — an HTML error page from a
 * proxy in front of this, an empty body, a crash before the handler — where the status and
 * the path are the only clue there is.
 */
const refusal = async (path: string, res: Response): Promise<string> => {
  const body = await res.text().catch(() => '')
  try {
    const parsed = JSON.parse(body) as { error?: unknown }
    if (typeof parsed.error === 'string' && parsed.error !== '') return parsed.error
  } catch {
    // Not JSON at all. Nothing to prefer, so fall through.
  }
  return `${path}: ${res.status} ${body}`
}

/** Exchange the admin token for an httpOnly session cookie. */
export const startSession = (token: string) =>
  json<{ ok: boolean; required: boolean }>('/api/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  })

export type Drift = {
  state: 'current' | 'drifted' | 'unreachable' | 'unknown'
  path?: string
  /** Which half moved — config.yaml, the skills beside it, or both. */
  what?: Array<'config' | 'skills'>
}

/**
 * What a project's Linear connection looks like from outside (ADR-0014).
 *
 * There is no field a token would fit in, and that is the same structural rule as
 * `projectSecrets` above rather than a habit: the server's `ProjectGrantPresence` carries a
 * client id, a workspace, scopes and an expiry, and nothing else — so this page cannot
 * render a credential by being handed one.
 */
export type LinearApp = {
  project: string
  provider: string
  clientId: string
  clientSecretSet: boolean
  redirectUri: string
  scopes: string[]
  actor: string
  /**
   * Which grant, because the two differ in what they can SEE — a client-credentials token
   * reaches the workspace's public teams and no others. "Connected" alone cannot explain a
   * source that polls successfully and finds no tickets.
   */
  grantType?: 'client_credentials' | 'authorization_code'
  expiresAt?: number
  obtainedAt?: number
  workspace?: { id: string; name: string; urlKey: string }
  /** The stored entry exists and this build cannot read it. Not the same as absent. */
  malformed?: string
}

export type LinearOauth = {
  apps: LinearApp[]
  /** The exact callback URL to paste into Linear's registration form. */
  redirectUri: string
  registerUrl: string
  scopes: string[]
  actor: string
  writesAllowed: boolean
  /** Why the last connect attempt for a project failed, kept server-side, not in a URL. */
  failures: Record<string, { reason: string; detail: string; at: number }>
}

/** The three things that stop work while every page still reports success. */
export type Status = {
  runnersOnline: number
  drifted: string[]
  breakers: Array<{ worker: string; project: string; failures: number }>
  /**
   * Sources in a state somebody has to act on — the fourth thing that stops work while
   * every page still reports success.
   *
   * **Which sources those are is decided on the server** (`troubledSources`), not here.
   * The rule is not obvious — a rate-limited poll is not worth interrupting anybody about
   * until it has persisted through several cadences, while a dead credential is worth it
   * on the first failure — and a browser bundle holding its own copy of it is a second
   * implementation of a judgement, in the half anybody can edit.
   */
  sources: Array<{
    project: string
    source: string
    state: SourceState
    /** Only ever set on `failing`, and the reason the rail can say what to do. */
    kind: SourceFailureKind | null
    detail: string | null
  }>
}

/** Mirrors `SourceFailureKind` on the server; four remedies, deliberately not merged. */
export type SourceFailureKind = 'auth' | 'ratelimited' | 'transport' | 'local'

export type SourceState =
  | 'disabled'
  | 'overdue'
  | 'never-polled'
  | 'refused'
  | 'failing'
  | 'silent'
  | 'healthy'

/**
 * One source, and the state its poll ledger puts it in (§4.13).
 *
 * The trigger's answer to the question the coverage ledger asks about workers: a run that
 * never happened and a run that happened and found nothing are different facts, and so are
 * a poll that could not look, a poll that looked and matched nothing, and a poll loop that
 * was never started.
 */
/**
 * What a source admits, which is a different set of questions per kind.
 *
 * A union rather than one widened shape, and the page that crashed is the argument. The
 * flat version said `status: string[]` and a `github` source has no statuses — so
 * `conditions.status.join(' ')` was a type that typechecked and a value that was
 * `undefined`, and the Sources page threw inside a `filter` before it rendered anything.
 *
 * Discriminated on `kind`, which is carried on the row beside this, so a reader has to
 * say which shape it is holding before it can read a field that only one of them has.
 */
export type LinearConditions = {
  team: string[]
  status: string[]
  label: { all_of: string[]; any_of: string[]; none_of: string[] }
  notBlocked: boolean
}

export type GithubConditions = {
  repos: string[]
  /** One label, not the three-way set a linear source filters on. */
  label: string
  /**
   * There is no `branchPrefix` here any more, and that is the answer to "where did the
   * branch condition go". Whose a pull request is, is decided against `changes.branch` —
   * what Ogun recorded publishing — rather than against a branch name anybody with push
   * access can choose. It is not a condition somebody can configure, so it is not a field.
   */
  includeDrafts: boolean
}

export type SourceConditions = LinearConditions | GithubConditions

/** Which shape a set of conditions is, without trusting a field to be present. */
export const isGithubConditions = (c: SourceConditions): c is GithubConditions =>
  'repos' in c

/**
 * What the editor sends back for one source.
 *
 * `kind` travels with it, which it did not when there was only a Linear editor. The route
 * replaces the whole source node rather than setting keys one at a time (see its own
 * note), so it has to write a `kind:` line — and the only honest value for it is the kind
 * of the source the form just read. Guessing it from the conditions on the server would be
 * a second answer to a question the client already knows, in the half that cannot see the
 * form.
 *
 * An intersection with a union rather than one flat shape, so the pairing is the
 * compiler's problem: `{ kind: 'github', conditions: { team, status … } }` does not
 * typecheck here and therefore cannot reach a route that would have refused it.
 */
export type SourceEdit = {
  cycle: string
  pollMinutes: number
  maxPerPoll: number
  maxPages: number
  enabled: boolean
  /** Compare-and-swap token, so two tabs cannot silently clobber each other. */
  expectedHash?: string
} & (
  | { kind: 'linear'; conditions: LinearConditions }
  | { kind: 'github'; conditions: GithubConditions }
)

/**
 * What the workspace calls its own teams, statuses and labels.
 *
 * `reachable` is the field to read first. The lists are always present and always the
 * right type, so a form can render them without a guard — but empty-and-unreachable
 * ("linear rejected the oauth access token") and empty-and-reachable ("this workspace has
 * no labels") are different sentences to put under a picker, and only this flag separates
 * them.
 */
export type LinearOptions = {
  teams: Array<{ key: string; name: string }>
  states: Array<{ name: string; type: string; team: string }>
  labels: Array<{ name: string; team: string | null }>
  reachable: boolean
  reason: string | null
}

/** Only the fields a cycle picker needs; the endpoint returns a good deal more. */
export type CycleOption = {
  id: string
  name: string
  /** True for the one-node cycle every worker owns — the same name as the worker. */
  standalone: boolean
}

export type SourceReport = {
  id: string
  project: string
  name: string
  kind: string
  cycle: string
  enabled: boolean
  pollMinutes: number
  maxPerPoll: number
  maxPages: number
  /** Every team this source names. A list since `conditions.team` became one. */
  team: string[]
  /** Null when the stored config is not a shape this build can parse — itself a fault. */
  conditions: SourceConditions | null
  health: {
    state: SourceState
    kind: SourceFailureKind | null
    detail: string | null
    /** What to do. Null where `detail` already carries it — a refusal names its own fix. */
    remedy: string | null
    lastPolledAt: string | null
    lastOkAt: string | null
    lastAdmittedAt: string | null
    lastEmittedAt: string | null
    firstPollAt: string | null
    /** Rows in the ledger. Not `polls` below, which is the history the route hangs on. */
    pollsRecorded: number
  }
  /** The last 20, for the follow-up question: not "is it broken" but "since when". */
  polls: Array<{
    startedAt: string
    endedAt: string | null
    outcome: string
    kind: SourceFailureKind | null
    seen: number
    admitted: number
    emitted: number
    trimmed: number
    truncated: boolean
    detail: string | null
  }>
}

/**
 * A ticket that has already produced work.
 *
 * Ogun writes nothing back to Linear (ADR-0004), so the card stays in `Todo` with its
 * label on however thoroughly it has been dealt with — this row is the only record that
 * anything happened, and "it was emitted on Tuesday" is the answer to most of the
 * questions a live source generates.
 */
export type SourceEmission = {
  externalKey: string
  externalId: string
  sourceName: string
  outcome: string
  detail: string | null
  cycleRunId: string | null
  createdAt: string
  /**
   * Set once somebody released the claim with `reconsider`. The row then means the
   * opposite of what the rest of this list means — it is a ticket on its way *back* — so
   * the card beside it must stop promising that it will never be emitted again.
   */
  forgottenAt: string | null
}

/**
 * One emission as the reconsider route describes it: what became of it, what it cost, and
 * whether the claim on it may be released.
 *
 * The verdict comes from the server, by the same function that enforces it on the way back
 * in — see `forgetVerdict`. A page that worked it out from the row in front of it would
 * offer the control for a ticket whose pull request is already open, which is the one case
 * the rule exists to refuse.
 */
export type EmissionCandidate = {
  externalKey: string
  sourceName: string
  emittedAt: string
  fate: 'claim-failed' | 'never-started' | 'crashed' | 'declined' | 'answered' | 'in-flight'
  /** The one-line account: which worker declined it, which node was skipped. */
  story: string
  cycleRunId: string | null
  spentCents: number | null
  publishedAs: string | null
  forgottenAt: string | null
  /** Null when no enabled source would poll this ticket back — a release into silence. */
  willBePolled: { source: string; pollMinutes: number } | null
  verdict: { allowed: true } | { allowed: false; reason: string }
}

export type Reconsidered = {
  applied: boolean
  candidates: EmissionCandidate[]
  refused: EmissionCandidate[]
  missing: string[]
}

export const api = {
  projects: () =>
    json<{ projects: Array<{ id: string; slug: string; defaultBranch: string; drift: Drift }> }>(
      '/api/projects',
    ),
  status: () => json<Status>('/api/system/status'),
  syncLocal: (slug: string) =>
    json<{ workers: string[]; skills: string[] }>(`/api/projects/${slug}/sync-local`, {
      method: 'POST',
    }),
  workers: (slug: string) =>
    json<{ workers: Array<{ id: string; name: string; runtime: string; sandbox: string; permissions: string; enabled: boolean }> }>(
      `/api/projects/${slug}/workers`,
    ),
  coverage: (slug: string) => json<{ coverage: CoverageRow[] }>(`/api/projects/${slug}/coverage`),
  /** The coverage ledger for a trigger: did anything look, and what came of it (§4.13). */
  sources: (slug: string) =>
    json<{ sources: SourceReport[]; emissions: SourceEmission[]; ticket: string | null }>(
      `/api/projects/${slug}/sources`,
    ),
  /**
   * Ask what releasing the claim on these tickets would mean, or do it.
   *
   * One route for both, and `apply` is the only difference: a preview computed by one path
   * and a write by another is two definitions of the selection, and the one that is wrong
   * is whichever ran second. The press therefore recomputes — a ticket that acquired a pull
   * request between the preview and the button is refused rather than released.
   */
  reconsider: (slug: string, tickets: string[], apply: boolean) =>
    json<Reconsidered>(`/api/projects/${slug}/emissions/reconsider`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tickets, apply }),
    }),
  /** Write a source back to `.ogun/config.yaml`. Returns every source, freshly read. */
  saveSource: (slug: string, name: string, body: SourceEdit) =>
    json<{ sources: SourceReport[]; config: { path: string; hash: string } }>(
      `/api/projects/${slug}/sources/${name}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
    ),
  /**
   * Suggestions for the Sources editor. Never throws for a credential problem — see the
   * route: every failure is a 200 with `reachable: false` and a reason, because a source
   * whose credential is dead is the one most likely to need editing.
   */
  linearOptions: (slug: string) =>
    json<LinearOptions>(`/api/projects/${slug}/linear-options`),
  cycles: (slug: string) => json<{ cycles: CycleOption[] }>(`/api/projects/${slug}/cycles`),
  runNotes: (slug: string) => json<{ notes: RunNote[] }>(`/api/runs/notes?project=${slug}`),
  runs: () =>
    json<{
      runs: RunSummary[]
      pending: PendingJob[]
      onlineRunners: number
      /** Registered and not revoked, whether or not they are up. */
      liveRunners: number
    }>('/api/runs?limit=50'),
  system: () => json<SystemInfo>('/api/system'),
  adminToken: () =>
    json<{ token: string | null; reason?: string; fromEnvironment?: boolean }>('/api/system/token'),
  rotateToken: () =>
    json<{ token: string; restartRequired: boolean }>('/api/system/token/rotate', {
      method: 'POST',
    }),
  /**
   * Store a project's API key. One of two requests in this client that carry a secret.
   *
   * The value is in the body and never in the path, because the path — including its query
   * string — is what a server log and a proxy log record, and nothing writes a body. The
   * server refuses this outright unless the transport can carry it
   * (`projectSecretWrites`), so a page that renders the form on a control plane that will
   * not take one gets a 403 rather than a stored key.
   *
   * Nothing comes back but presence and a character count: there is no response field a
   * value could arrive in, by the same rule that keeps one out of the listing (ADR-0012).
   */
  setProjectSecret: (project: string, name: string, value: string) =>
    json<{ stored: { project: string; name: string }; characters: number }>(
      `/api/system/secrets/${encodeURIComponent(project)}/${encodeURIComponent(name)}`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ value }),
      },
    ),
  /** `removed: false` means there was nothing there — a different answer, kept apart. */
  removeProjectSecret: (project: string, name: string) =>
    json<{ removed: boolean }>(
      `/api/system/secrets/${encodeURIComponent(project)}/${encodeURIComponent(name)}`,
      { method: 'DELETE' },
    ),
  /**
   * Linear OAuth (ADR-0014): which projects have an application, and what state each
   * connection is in.
   *
   * Separate from `system()` rather than folded into it, because they degrade differently.
   * `GET /api/system` shells out to `git`, `docker`, `claude` and `codex` with ten-second
   * timeouts; this reads one file. A Settings page that could not show the connection
   * because a `docker --version` was hanging would be hiding the answer behind an
   * unrelated question.
   */
  applications: () => json<{ applications: ApplicationRow[] }>('/api/oauth/applications'),
  /**
   * Remove an application nothing connects through.
   *
   * Not the inverse of `connectLinear`, which is `disconnectLinear` — that one revokes a
   * token and takes the application with it when the project was the last user. This is for
   * the row the listing calls "nothing — no project connects through it": a client id and
   * secret, or a private key, left on the machine with no grant pointing at them.
   *
   * The server refuses it while any project still holds a grant from it, and the refusal
   * names them. That sentence is what `json` throws, so a page renders the reason rather
   * than a status code — and it is the answer a tab that has been open since before
   * somebody connected a second project needs to be given.
   */
  removeApplication: (name: string) =>
    json<{ removed: boolean }>(`/api/oauth/applications/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    }),
  githubConnections: () => json<GithubSettings>('/api/oauth/github'),
  /**
   * Register a GitHub App for a project. The key is sent once and never comes back — the
   * response is the connection, which is public facts about it.
   */
  connectGithubApp: (
    project: string,
    app: { appId: string; installationId: string; privateKey: string },
  ) =>
    json<{ connected: GithubSettings['connections'][number] & { login: string; account: string } }>(
      `/api/oauth/github/app/${project}`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(app) },
    ),
  /**
   * `ogun connect <provider> --link <name>`, from the browser.
   *
   * No credential in the body — a slug and the name of something already stored, both of
   * which `applications()` has already put on this page. What it is for: `disconnect`
   * removes a project's row, and without this the only way back is re-entering the
   * application's credentials, which for a GitHub App is impossible because the private
   * key is shown once and never again.
   */
  linkApplication: (provider: string, project: string, application: string) =>
    json<{ connected: unknown }>(`/api/oauth/${provider}/link/${project}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ application }),
    }),
  linearOauth: () => json<LinearOauth>('/api/oauth/linear'),
  /**
   * The client secret from Linear's registration form. The other request that carries one,
   * and it goes through the same transport gate as `setProjectSecret` above and for the
   * same reason: it is a credential in a third party's workspace, typed by a person.
   *
   * The response carries the redirect URI back deliberately. It is the string that has to
   * be pasted into Linear's form, Linear matches it exactly, and a value retyped from
   * memory differs by a trailing slash.
   */
  setLinearApp: (project: string, clientId: string, clientSecret: string) =>
    json<{ project: string; clientId: string; redirectUri: string; grantKept: boolean }>(
      `/api/oauth/linear/app/${encodeURIComponent(project)}`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clientId, clientSecret }),
      },
    ),
  /**
   * Connect: register the application and take a token, in one request.
   *
   * The default, because `client_credentials` has no browser step and therefore no reason
   * to be two requests. Sending no credentials reuses the ones already on the control-plane
   * machine, which is what the table's Connect button does for an application somebody
   * registered earlier — and what makes a reconnect after a lapsed token cost nobody a trip
   * back to Linear's settings page.
   */
  connectLinear: (project: string, credentials?: { clientId: string; clientSecret: string }) =>
    json<{
      connected: {
        project: string
        clientId: string
        grantType: string
        expiresAt: number
        scopes: string[]
        actor: string
        workspace?: string
        teams: Array<{ id: string; key: string; name: string }>
        teamsProbed: boolean
        apiKeyRetired: boolean
      }
    }>(`/api/oauth/linear/connect/${encodeURIComponent(project)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(credentials ?? {}),
    }),
  /**
   * Mint a `state` and get the URL to send the browser to.
   *
   * The state is created by the server and never by this page: it is a CSRF nonce, and one
   * generated in a bundle anybody can edit protects nothing. The page's whole part in it is
   * to navigate to the URL it is handed.
   */
  startLinearConnect: (project: string) =>
    json<{ authorizeUrl: string; redirectUri: string; scopes: string[]; actor: string }>(
      `/api/oauth/linear/start/${encodeURIComponent(project)}`,
      { method: 'POST' },
    ),
  /**
   * `removed: false` means there was nothing there. `revoked` is a separate fact, and so is
   * `apiKeyRemoved`.
   *
   * `keepApplication` leaves the client id and secret behind, and the server refuses it on
   * a client-credentials connection: there the pair *is* the credential, so keeping it
   * would be a disconnection the next poll undoes.
   */
  disconnectLinear: (project: string, keepApplication = false) =>
    json<{
      removed: boolean
      revoked: boolean
      apiKeyRemoved: boolean
      applicationForgotten: boolean
      /**
       * The other projects still holding a grant from this application, which is why it was
       * left behind — and the field this type was missing, so the page had no way to say so.
       *
       * It matters because the row simply disappears on success. Without this the operator
       * is shown the same outcome whether the client id and secret went with the grant or
       * are still on the disk serving four other projects, and "disconnected" said while a
       * client secret is still there is the half-truth somebody removing a credential least
       * needs. The server has always sent it; nothing read it.
       */
      applicationSharedWith?: string[]
    }>(
      `/api/oauth/linear/${encodeURIComponent(project)}` +
        (keepApplication ? '?keep=application' : ''),
      { method: 'DELETE' },
    ),
  run: (id: string) => json<RunDetail>(`/api/runs/${id}`),
  /**
   * Run this run's job again. Every refusal is a 409 whose body carries the server's own
   * sentence, which `json` puts into the thrown error — so the page shows the reason the
   * rule gave rather than a second wording of it.
   */
  rerunRun: (id: string) =>
    json<{
      jobId: string
      cycleRunId: string
      nodeKey: string
      reopened: string[]
      /** Whether anything can claim it — see the server's `foreman/reach.ts`. */
      reach?: 'claimable' | 'offline' | 'unmatched'
      missing?: string[]
    }>(`/api/runs/${id}/rerun`, { method: 'POST' }),
  findings: (params: { project?: string; status?: string }) => {
    const q = new URLSearchParams()
    if (params.project) q.set('project', params.project)
    if (params.status) q.set('status', params.status)
    return json<{ findings: FindingRow[] }>(`/api/findings?${q}`)
  },
  setFindingStatus: (id: string, status: string, reason?: string) =>
    json<{ finding: unknown }>(`/api/findings/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status, reason }),
    }),
  runners: () =>
    json<{
      runners: Array<{
        id: string
        name: string
        createdAt: string
        updatedAt: string
        labels: string[]
        maxConcurrency: number
        lastSeenAt: string
        enrolledAt: string | null
        revokedAt: string | null
        pending: boolean
        enrolled: boolean
        online: boolean
        /**
         * What this machine last told the control plane it could authenticate.
         *
         * Null means it has not said — an older build, or a report that has aged out —
         * which is deliberately not the same as "no credentials" and must not be rendered
         * as a failure. Admission admits on it, and so does this page.
         *
         * Expiries only ever leave the runner host, so there is nothing secret here to
         * put in a browser (ADR-0010). The states are `CredentialHealth['state']`, judged
         * server-side against the default worker timeout — the page does no arithmetic of
         * its own, which is how the Workers page came to display a breaker threshold no
         * project had set.
         */
        credentials: {
          reportedAt: string
          anthropic: string
          openai: string
        } | null
      }>
      /** Addresses this control plane believes it is reachable at. */
      addresses: string[]
      reachabilityWarning: string | null
      tokenRequired: boolean
    }>('/api/runners'),
  enrollRunner: (input: { id: string; labels: string[]; serverUrl?: string }) =>
    json<{ runner: { id: string }; token: string; command: string }>('/api/runners', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    }),
  revokeRunner: (id: string) =>
    json<{ revoked: string }>(`/api/runners/${id}`, { method: 'DELETE' }),
  forgetRunner: (id: string) =>
    json<{ forgotten: string }>(`/api/runners/${id}/forget`, { method: 'DELETE' }),
  /**
   * Ask every live runner to probe its harnesses again.
   *
   * `asked`, not `refreshed`: a runner connects outward and cannot be reached, so this
   * leaves a note it reads on its next claim. The names come back so the page can say
   * which machines were asked rather than claiming a result it does not have.
   */
  refreshRunnerModels: () =>
    json<{ asked: string[] }>('/api/runners/refresh-models', { method: 'POST' }),
  skills: (project?: string) =>
    json<{ skills: SkillSummary[] }>(`/api/skills${project ? `?project=${project}` : ''}`),
  skill: (project: string, name: string) => json<SkillDetail>(`/api/skills/${project}/${name}`),

  allWorkers: (project?: string) =>
    json<{
      workers: WorkerRow[]
      /** Per project: can this control plane reach the repo to edit config.yaml? */
      editable: Record<string, boolean>
      hashes: Record<string, string>
      /**
       * Per project: whether config.yaml's `policies.allowSandboxDowngrade` is true, so
       * the form can offer `modifier` + `worktree` to a project that opted into it.
       *
       * Separate from `policies` below because it is a different copy of a different
       * half. `policies` is what the control plane stored at sync; this key is
       * deliberately never stored (§4.9) and is read straight from the file. Absent for a
       * project this control plane cannot reach.
       */
      allowSandboxDowngrade: Record<string, boolean>
      /**
       * Per project: the control-plane policies actually in force, from the server.
       *
       * The page used to keep `const BREAKER_THRESHOLD = 3` and do the arithmetic itself,
       * which meant a project that had set `failureBreakerThreshold: 5` was told the wrong
       * number of runs remained. There is no default on this side on purpose — a fallback
       * constant here is how the mirror grows back.
       *
       * `source: 'unsynced'` means no config has ever been indexed for that project and
       * these are the schema defaults rather than anything the project asked for.
       */
      policies: Record<
        string,
        {
          policies: { maxConcurrentModifiers: number; failureBreakerThreshold: number }
          source: 'project' | 'unsynced'
        }
      >
      /**
       * The standing gate rules: which lenses each permission profile cannot remove, with
       * the sentence saying why, and the two defaults a worker may switch off.
       *
       * From the server because they are core's rules, and this bundle deliberately does
       * not import core. Once for the page rather than per worker, because the editor needs
       * them to describe a gate that has not been saved yet.
       */
      lensPolicy: LensPolicy
    }>(`/api/workers${project ? `?project=${project}` : ''}`),
  createWorker: (input: WorkerInput) =>
    json<{ worker: WorkerRow['worker']; config: ConfigSnapshot }>('/api/workers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    }),
  updateWorker: (id: string, input: Partial<WorkerInput>) =>
    json<{ worker: WorkerRow['worker']; config: ConfigSnapshot }>(`/api/workers/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    }),
  previewSchedule: (cron: string, tz?: string) =>
    json<{ valid: boolean; tz: string; nextRuns: string[]; error?: string }>(
      '/api/workers/schedule/preview',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cron, tz }),
      },
    ),
  clearBreaker: (id: string) =>
    json<{ cleared: string }>(`/api/workers/${id}/breaker/clear`, { method: 'POST' }),
  deleteWorker: (id: string) =>
    json<{ deleted: string; config: ConfigSnapshot }>(`/api/workers/${id}`, { method: 'DELETE' }),

  trigger: (projectSlug: string, worker: string) =>
    json<{
      cycleRunId: string
      jobs: Array<{
        nodeKey: string
        state: string
        /** Whether anything can claim it — see the server's `foreman/reach.ts`. */
        reach: 'claimable' | 'offline' | 'unmatched'
        /** Labels no runner here advertises. Non-empty exactly when `reach` is `unmatched`. */
        missing: string[]
      }>
    }>('/api/trigger', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectSlug, worker }),
    }),
}
