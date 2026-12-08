import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, type LensPolicy, type VerifyBlock, type WorkerRow } from '../api.ts'
import { ScheduleField, type ScheduleValue } from '../ScheduleField.tsx'

const RUNTIMES = ['claude', 'codex']
const PERMISSIONS = ['observer', 'reviewer', 'modifier']
const SANDBOXES = ['container', 'worktree']


const HELP: Record<string, string> = {
  observer: 'reads the code and nothing else',
  reviewer: 'reads, runs tests and scanners, emits findings',
  modifier: 'writes and commits — phase 3, no publishing path yet',
  container: 'real capability isolation, per-project image',
  worktree: 'fast, no image build. Isolates file state only, not capability',
  worker: 'the cheap model — burns most of the tokens and most of the clock',
  reviewer_model: 'the strong model — runs several times per job, one bad approve is costly',
}

export type WorkerFormProps = {
  projectSlug: string
  /**
   * This project's `policies.allowSandboxDowngrade`, from its config.yaml.
   *
   * Without it the form refused `modifier` + `worktree` for everyone, including projects
   * that had set the policy true and whose runs the runner would happily have executed.
   * The API refused it too, so the only way to build such a worker was to hand-edit the
   * file — which worked, which is how you could end up with a worker the UI insists is
   * not allowed sitting in the list, running every night.
   */
  allowSandboxDowngrade: boolean
  existing?: WorkerRow['worker']
  /**
   * Name of the cycle that runs this worker, when one does. The schedule field is still
   * editable — the field is in config.yaml either way — but it would not fire, and a
   * schedule that silently does nothing is the worst version of this.
   */
  drivenBy?: string
  /** Compare-and-swap token from the list read. Two tabs cannot clobber each other. */
  configHash?: string
  /**
   * The standing gate rules from the server — which lenses this worker's permission
   * profile cannot remove, and the sentence saying why.
   *
   * A prop rather than a fetch of its own because the list page already has it, and
   * optional because a caller that has not got it yet should render a form rather than
   * nothing: the gate section degrades to the editable half and says the mandatory list
   * is unavailable, which is true and is better than an empty panel.
   */
  lensPolicy?: LensPolicy
  onDone: () => void
}

/**
 * The point of this form is that a worker is a small thing: a skill, plus how to run
 * it. Everything here has a working default except which skill to point at.
 */
export function WorkerForm({
  projectSlug,
  allowSandboxDowngrade,
  existing,
  drivenBy,
  configHash,
  lensPolicy,
  onDone,
}: WorkerFormProps) {
  const qc = useQueryClient()
  const { data: skillData } = useQuery({
    queryKey: ['skills', projectSlug],
    queryFn: () => api.skills(projectSlug),
  })
  const skills = skillData?.skills ?? []
  /**
   * The build's model catalogue, the effort vocabulary, and what each runtime resolves
   * to when a worker names nothing — so every control on this form can say what it will
   * actually do rather than printing a word.
   *
   * The same query key the Settings page uses, so opening this form after that page costs
   * nothing. Its answer is the *control plane's* environment — see `SystemInfo.modelRouter`
   * — which is why the help text below attributes it rather than stating it flatly.
   */
  const { data: system } = useQuery({ queryKey: ['system'], queryFn: api.system })

  const [name, setName] = useState(existing?.name ?? '')
  const [skill, setSkill] = useState(existing?.skillRef ?? '')
  const [runtime, setRuntime] = useState(existing?.runtime ?? 'claude')
  // Empty is a real value here and the form's default: it means "take the runtime's
  // default", which is what a worker with no `model:` line does.
  const [model, setModel] = useState(existing?.model ?? '')
  const [effort, setEffort] = useState(existing?.effort ?? '')
  // Three states, so a string: '' is "nobody has said", which is not the same as 'no'.
  const [services, setServices] = useState(
    existing?.services === null || existing?.services === undefined
      ? ''
      : String(existing.services),
  )
  const [permissions, setPermissions] = useState(existing?.permissions ?? 'reviewer')
  const [sandbox, setSandbox] = useState(existing?.sandbox ?? 'container')
  const [prompt, setPrompt] = useState(String(existing?.config?.prompt ?? ''))
  const [enabled, setEnabled] = useState(existing?.enabled ?? true)
  const [schedule, setSchedule] = useState<ScheduleValue>({
    cron: String(existing?.config?.schedule ?? ''),
    onMissed: (existing?.config?.onMissed as 'skip' | 'runOnce') ?? 'skip',
  })
  /**
   * The gate, as this worker's config.yaml currently declares it — `null` for a worker
   * with no `verify:` block, which is most of them.
   *
   * Null rather than a filled-in default object, because the two are different writes.
   * Materialising the defaults the moment the form opens would mean every save of every
   * worker added a `verify:` block to the file saying exactly what the absence of one
   * already said, and a diff full of those is a diff nobody reads.
   */
  const [verify, setVerify] = useState<VerifyBlock | null>(verifyFrom(existing?.config?.verify))

  const chosen = skills.find((s) => s.skill.name === skill)
  const defaultPrompt = chosen?.skill.defaultPrompt ?? `Use the ${skill || '<skill>'} skill.`

  // Naming the worker after the skill is the common case and a fine default, but it is
  // also what made "is adversarial-review a skill or a worker?" ambiguous — so it is a
  // prefill you can edit, not a rule.
  useEffect(() => {
    if (!existing && skill && !name) setName(skill)
  }, [skill, existing, name])

  /**
   * An effort the newly-chosen model cannot take is cleared rather than carried.
   *
   * `ultra` is the case: valid on `gpt-5.6-sol`, invalid the moment somebody switches
   * that worker to `gpt-5.6-luna` or to claude. The schema refuses the combination on
   * save, so the alternative is a form that looks settled and fails when submitted —
   * and on codex it would be worse if it did not refuse, because codex takes any value
   * for this key and ignores what it does not recognise.
   *
   * Cleared to "harness default" rather than silently downgraded to `max`: a level
   * nobody chose is a worse answer than no level at all, and the field says what absent
   * means right beneath it.
   */
  useEffect(() => {
    if (effort && !effortsFor(runtime, model, system).includes(effort)) setEffort('')
  }, [runtime, model, effort, system])

  const [written, setWritten] = useState<{ path: string; text: string } | null>(null)

  const save = useMutation({
    mutationFn: async () => {
      const input = {
        projectSlug,
        name,
        skill,
        runtime,
        model,
        effort,
        services: services === '' ? null : services === 'true',
        permissions,
        sandbox,
        enabled,
        // An empty string is how you clear a prompt override; omitting it would keep
        // the old one on an edit. Same for the schedule.
        prompt: prompt.trim(),
        schedule: schedule.cron.trim(),
        onMissed: schedule.onMissed,
        // `null` is an instruction to remove the block, which is what an edited worker
        // whose gate was switched back to the defaults means. On a create it is the same
        // request as "this worker has no verify:", which is correct.
        verify: verify === null ? null : trimmed(verify),
        ...(configHash ? { expectedHash: configHash } : {}),
      }
      return existing ? api.updateWorker(existing.id, input) : api.createWorker(input)
    },
    onSuccess: async (result) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['allWorkers'] }),
        qc.invalidateQueries({ queryKey: ['workers'] }),
        qc.invalidateQueries({ queryKey: ['skills'] }),
      ])
      // Don't close: the point of writing to config.yaml is that you can see the change
      // and go commit it. Closing the form hides the only evidence it happened.
      setWritten({ path: result.config.path, text: result.config.text })
    },
  })

  const modifierOnWorktree = permissions === 'modifier' && sandbox === 'worktree'
  const nameValid = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)
  const canSave =
    Boolean(skill) && nameValid && (!modifierOnWorktree || allowSandboxDowngrade) && !save.isPending

  return (
    <div className="card" style={{ marginBottom: 22 }}>
      <h2 style={{ marginTop: 0 }}>{existing ? `Edit ${existing.name}` : 'New worker'}</h2>

      <div className="form">
        <label>
          <span>Skill</span>
          <select value={skill} onChange={(e) => setSkill(e.target.value)}>
            <option value="">choose a skill…</option>
            {skills.map((s) => (
              <option key={s.skill.id} value={s.skill.name}>
                {s.skill.displayName ?? s.skill.name}
              </option>
            ))}
          </select>
          {chosen?.skill.shortDescription && (
            <small className="muted">{chosen.skill.shortDescription}</small>
          )}
          {skills.length === 0 && (
            <small className="muted">
              none indexed — <span className="mono">ogun project sync</span>
            </small>
          )}
        </label>

        <label>
          <span>Name</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="nightly-security"
            disabled={Boolean(existing)}
          />
          <small className={name && !nameValid ? 'error' : 'muted'}>
            {name && !nameValid
              ? 'lowercase kebab-case only — it becomes a container name'
              : existing
                ? 'the name is fixed; delete and recreate to change it'
                : 'what you schedule and trigger'}
          </small>
        </label>

        <label>
          <span>Runtime</span>
          <select value={runtime} onChange={(e) => setRuntime(e.target.value)}>
            {RUNTIMES.map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
        </label>

        {/*
          A list, which this form used to argue against having.

          What stood here was a dropdown of two role names beside a free-text box, on the
          reasoning that Ogun has no catalogue of models and a hardcoded one is wrong the
          week after it is written. The list is still wrong that fast. What made it
          survivable is `--fallback-model`: being on this list is no longer what makes a
          model usable, so a name that has aged out falls through to its family instead of
          failing a run, and the free-text box — which told nobody what a model id looks
          like and accepted a typo straight through to a container — is gone.
        */}
        <label>
          <span>Model</span>
          <select value={model} onChange={(e) => setModel(e.target.value)}>
            <option value="">{runtimeDefaultLabel(runtime, system)}</option>
            {knownModels(runtime, system).map((m) => (
              <option key={m} value={m}>
                {m}
                {ALIASES.includes(m) ? ' — newest of that family' : ''}
                {fleetEntry(runtime, m, system)?.hidden ? ' — hidden in codex' : ''}
                {(() => {
                  // "2 of 3 runners" only when the fleet actually disagrees. On one box,
                  // or where every machine has it, the count is noise on every row.
                  const have = fleetEntry(runtime, m, system)?.runners.length ?? 0
                  const all = fleetSize(system)
                  return all > 1 && have > 0 && have < all ? ` — on ${have} of ${all} runners` : ''
                })()}
              </option>
            ))}
          </select>
          <small className="muted">
            {(() => {
              // Where this list came from, because the answer differs by runtime and an
              // operator reading a dropdown cannot otherwise tell a measured list from a
              // compiled one.
              const entry = fleetEntry(runtime, model || runtimeDefault(runtime, system), system)
              if (entry === undefined) {
                return (
                  <>
                    No runner has reported its models, so this is the list this build ships
                    with. A runner says what it can run on its next claim.
                    <br />
                  </>
                )
              }
              return entry.probed ? null : (
                <>
                  {runtime === 'claude'
                    ? 'claude has no model-listing command, so this list is the one this build ships with rather than one the machine reported.'
                    : 'This runner could not be asked for its models, so this is the list this build ships with.'}
                  <br />
                </>
              )
            })()}
            {model === '' ? (
              <>
                This worker takes <span className="mono">{runtime}</span>&apos;s default, so it
                moves when the default moves — one place to change instead of one per worker.
              </>
            ) : ALIASES.includes(model) ? (
              <>
                An alias: <span className="mono">{runtime}</span> reads it as the newest model of
                that family, so this worker follows new releases rather than ageing onto a
                version somebody picked once.
              </>
            ) : (
              <>
                Pinned, so it does not move when a new model ships. If this account cannot serve
                it, the harness falls through{' '}
                <span className="mono">{fallbackChain(runtime, model, system).slice(1).join(' → ') || '—'}</span>{' '}
                rather than failing the run.
              </>
            )}
          </small>
        </label>

        <label>
          <span>Effort</span>
          <select value={effort} onChange={(e) => setEffort(e.target.value)}>
            <option value="">harness default</option>
            {effortsFor(runtime, model, system).map((e) => (
              <option key={e} value={e}>
                {e}
              </option>
            ))}
          </select>
          <small className="muted">
            {effort === '' ? (
              <>
                Nothing is sent, which is not the same as <span className="mono">medium</span> — it
                leaves the harness and the account&apos;s own default in charge.
              </>
            ) : (
              <>
                How hard the model is asked to think before it answers. Higher costs more and
                takes longer;{' '}
                {runtime === 'claude' ? (
                  <>
                    sent as <span className="mono">--effort {effort}</span>.
                  </>
                ) : (
                  <>
                    sent as <span className="mono">-c model_reasoning_effort={effort}</span>.
                  </>
                )}
              </>
            )}
          </small>
        </label>

        {/*
          Three options rather than a checkbox, because there are three states and the
          middle one is the default. A checkbox would have to pick a side for every
          worker that has never been edited, and the side it picked would be a decision
          nobody made.
        */}
        <label>
          <span>Start the app</span>
          <select value={services} onChange={(e) => setServices(e.target.value)}>
            <option value="">when the job needs it (derived)</option>
            <option value="true">always</option>
            <option value="false">never</option>
          </select>
          <small className="muted">
            {services === '' ? (
              <>
                A job that works in the project&apos;s image gets the stack; one reading a
                ticket or a diff in <span className="mono">ogun/base</span> does not. This is
                what every worker did before the setting existed.
              </>
            ) : services === 'true' ? (
              <>
                Runs <span className="mono">services.start</span> before the agent. Only
                possible for a <span className="mono">modifier</span> — nothing else runs in
                the project&apos;s image, so there would be no script in the container to run.
              </>
            ) : (
              <>
                Never starts it, even for a modifier. Saves the whole startup for a worker that
                changes code but never opens a connection — measured at about 3.5s per agent
                invocation on heirchive, paid per <span className="mono">docker run</span>.
              </>
            )}
          </small>
        </label>

        <label>
          <span>Permissions</span>
          <select value={permissions} onChange={(e) => setPermissions(e.target.value)}>
            {PERMISSIONS.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
          <small className="muted">{HELP[permissions]}</small>
        </label>

        <label>
          <span>Sandbox</span>
          <select value={sandbox} onChange={(e) => setSandbox(e.target.value)}>
            {SANDBOXES.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
          {/*
            Three states, because "allowed" and "refused" were being told apart by the
            wrong thing. The interesting one is the middle: the project *has* opted in, so
            the answer is yes — and yes is the moment the cost has to be said, since
            `allowSandboxDowngrade` is not one knob among several. It opts out of the
            containment model whole. Naming it as a policy key and leaving it there is how
            somebody turns it on having read four words.
          */}
          <small className={modifierOnWorktree && !allowSandboxDowngrade ? 'error' : 'muted'}>
            {!modifierOnWorktree ? (
              HELP[sandbox]
            ) : allowSandboxDowngrade ? (
              <>
                <strong>No containment.</strong> This project sets{' '}
                <span className="mono">policies.allowSandboxDowngrade: true</span>, so this is
                allowed — and the agent will run as an ordinary process on the runner's
                machine, as the runner's user, with the runner's environment and network. No
                read-only mount, which is where the permission profile is enforced; and{' '}
                <span className="mono">egress:</span> is dropped, since there is no network
                namespace to apply it to.
              </>
            ) : (
              <>
                a modifier on a worktree edits files directly on your host — refused, because
                this project's <span className="mono">policies.allowSandboxDowngrade</span> is
                false
              </>
            )}
          </small>
        </label>

        <label className="wide">
          <span>Prompt</span>
          <textarea
            rows={3}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={defaultPrompt}
          />
          {/*
            This said "the literal text handed to the agent", and the word that cost us was
            `the`. A worker fed by a source leaves this blank on purpose — its per-run
            instruction is the brief the source appends when the job is created (§5.1) — and
            the owner of a working ticket pipeline read the empty field as a worker running
            on nothing: "the worker prompt essentially serves no point if we're missing
            crucial context we can't go read either in worker or skill."

            Both halves of the fix are the same sentence: this field is one layer, and the
            layer that carries a ticket or a pull request is not configured anywhere because
            it does not exist until a run does. The composed text is on that run's page, so
            this says where to look rather than describing it twice.
          */}
          <small className="muted">
            One layer of what the agent is told, not all of it. Most specific wins: a cycle
            node's own <span className="mono">prompt:</span> overrides this field, and this
            field overrides the skill's <span className="mono">default_prompt</span>.
            {chosen && (
              <>
                {' '}
                Blank here means <span className="mono">{defaultPrompt}</span>
                {chosen.skill.defaultPrompt
                  ? ', which this skill declares'
                  : ' — this skill declares none, so that line is synthesised'}
                .
              </>
            )}{' '}
            Then a source appends: if one feeds{' '}
            {drivenBy ? (
              <>
                the <span className="mono">{drivenBy}</span> cycle
              </>
            ) : (
              "this worker's cycle"
            )}
            , every job carries its brief underneath whatever won above — the ticket, or the
            pull request with the comments asking for changes, fenced as the data it is. So a
            blank field is normal for work a source supplies: the context for a run arrives
            with the job, not from here, and the whole text as the agent got it is under{' '}
            <span className="mono">Instructions</span> on that run's page.
          </small>
        </label>

        <VerifyGateField
          permissions={permissions}
          runtime={runtime}
          workerModel={model}
          bootstrap={existing?.config?.bootstrap as string | undefined}
          policy={lensPolicy}
          sys={system}
          value={verify}
          onChange={setVerify}
        />

        <ScheduleField value={schedule} onChange={setSchedule} />
        {drivenBy && (
          <p className="muted" style={{ fontSize: 13, marginTop: -4 }}>
            The <span className="mono">{drivenBy}</span> cycle runs this worker, and its
            schedule is what fires. A schedule set here will be ignored — set it on the
            cycle instead.
          </p>
        )}

        <label className="inline">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          <span>Enabled</span>
        </label>
      </div>

      {save.error && <p className="error">{errorText(save.error)}</p>}

      {written ? (
        <div style={{ marginTop: 14 }}>
          <p style={{ margin: '0 0 6px', fontSize: 13 }}>
            Wrote <span className="mono">{written.path}</span>. It is not committed — review
            the diff and commit it like any other change.
          </p>
          <pre className="md-code" style={{ maxHeight: 260 }}>
            {excerpt(written.text, name)}
          </pre>
          <button onClick={onDone}>Done</button>
        </div>
      ) : (
        <div className="row" style={{ marginTop: 14 }}>
          <button className="primary" disabled={!canSave} onClick={() => save.mutate()}>
            {save.isPending ? 'saving…' : existing ? 'Save' : 'Create worker'}
          </button>
          <button onClick={onDone}>Cancel</button>
          <span className="muted" style={{ fontSize: 12, marginLeft: 'auto' }}>
            Writes to <span className="mono">.ogun/config.yaml</span>
          </span>
        </div>
      )}
    </div>
  )
}

type System = NonNullable<Awaited<ReturnType<typeof api.system>>>

/** What this runtime sends when a worker names no model, on the host that answered. */
const runtimeDefault = (runtime: string, sys?: System): string =>
  sys?.modelRouter.find((p) => p.runtime === runtime)?.model ?? ''

/**
 * The label for the "say nothing" option, which has to name what saying nothing gets you.
 *
 * A bare "default" would be the least useful word on the page: the whole question a
 * reader has at this control is *which model will actually run*, and the answer is
 * knowable here.
 */
const runtimeDefaultLabel = (runtime: string, sys?: System): string => {
  const m = runtimeDefault(runtime, sys)
  return m === ''
    ? `${runtime}'s default — this host sends no model at all`
    : `${runtime}'s default (${m})`
}

/**
 * What the form offers for a runtime: the build's catalogue, with this machine's pin in
 * front of it when that pin is something the catalogue has never heard of.
 *
 * That second half is the concession the old free-text box was making badly. A machine
 * pinned to a model this build predates is a machine where that model is the most
 * relevant option on the page.
 */
const knownModels = (runtime: string, sys?: System): string[] => {
  const fleet = sys?.modelFleet?.[runtime] ?? []
  const list = fleet.length > 0 ? fleet.map((m) => m.id) : [...(sys?.modelCatalogue?.[runtime] ?? [])]
  const pinned = runtimeDefault(runtime, sys)
  if (pinned !== '' && !list.includes(pinned)) list.unshift(pinned)
  return list
}

/** One model as the fleet reports it, for the notes beside an option. */
const fleetEntry = (runtime: string, model: string, sys?: System) =>
  sys?.modelFleet?.[runtime]?.find((m) => m.id === model)

/** How many live runners reported anything for this runtime. */
const fleetSize = (sys?: System): number =>
  new Set(Object.values(sys?.modelFleet ?? {}).flatMap((ms) => ms.flatMap((m) => m.runners))).size

/**
 * Which efforts this runtime and model accept, from the matrix the server resolved.
 *
 * Falls back to the common five rather than to everything when the pair is not in the
 * map — a model this build predates should not be offered `ultra` on the strength of a
 * guess, because codex would accept the flag and ignore it.
 */
const effortsFor = (runtime: string, model: string, sys?: System): readonly string[] =>
  fleetEntry(runtime, model || runtimeDefault(runtime, sys), sys)?.efforts ??
  sys?.modelEfforts?.[`${runtime}:${model || runtimeDefault(runtime, sys)}`] ??
  ['low', 'medium', 'high', 'xhigh', 'max']

/** Aliases mean "newest of that family" to the harness, and are labelled as such. */
const ALIASES = ['opus', 'sonnet', 'haiku', 'fable']

/** Which family a name belongs to: the alias *is* the family, a pinned id contains it. */
const familyOf = (model: string): string | undefined =>
  ALIASES.find((f) => model === f || model.includes(`-${f}-`) || model.includes(`${f}-`))

/**
 * Whether two model names are one model, and how sure this page may sound saying so.
 *
 * A copy of `modelOverlap` in core, for the reason `STATUS_HELP` in `ui.tsx` is a copy:
 * `apps/web` must not grow a dependency on `@ogun/core`, which would drag zod and the
 * config loader into a browser bundle for the sake of four words. What keeps the copy
 * honest is a test rather than a convention — `render.test.tsx` imports core's version by
 * relative path and fails if the two disagree on any case.
 *
 * The rule, and core's comment argues it at length: equal names are one model; an alias
 * against a pinned id of its family is *probably* one model, since the alias resolves on
 * the machine that runs the harness and nothing here can see which id it lands on; two
 * pinned ids of one family (`claude-opus-5-5` against `claude-opus-5`) are two models and
 * must not warn, because reviewing with the cheaper opus on purpose is a correct setup and
 * a field that cries wolf on a correct setup is a field people stop reading.
 */
export const reviewerOverlap = (a: string, b: string): 'none' | 'exact' | 'probable' => {
  if (!a || !b) return 'none'
  if (a === b) return 'exact'
  const fam = familyOf(a)
  if (fam === undefined || fam !== familyOf(b)) return 'none'
  return ALIASES.includes(a) !== ALIASES.includes(b) ? 'probable' : 'none'
}

/**
 * What the harness will try if the pinned model cannot be served, for the sentence under
 * the field.
 *
 * Mirrors `fallbackChain` in core — same family first, then the runtime default — and is
 * duplicated here rather than served because it is derived from two things the page
 * already has. The property worth keeping true is the *order*; core's tests own that.
 */
const fallbackChain = (runtime: string, model: string, sys?: System): string[] => {
  const fam = familyOf(model)
  const catalogue = sys?.modelCatalogue?.[runtime] ?? []
  const sameFamily = fam === undefined ? [] : catalogue.filter((m) => m.includes(fam))
  return [...new Set([model, ...sameFamily, runtimeDefault(runtime, sys)].filter((m) => m !== ''))]
}

/** A worker's stored `verify:` as the form's shape, with the schema's defaults filled in. */
function verifyFrom(raw: unknown): VerifyBlock | null {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null
  const v = raw as Partial<VerifyBlock>
  return {
    expectations: Array.isArray(v.expectations) ? v.expectations : [],
    skipDefaultLenses: Array.isArray(v.skipDefaultLenses) ? v.skipDefaultLenses : [],
    lensProfile: v.lensProfile === 'none' ? 'none' : 'default',
    ...(v.reviewer ? { reviewer: v.reviewer } : {}),
  }
}

/**
 * The block as it should be written, or `null` when it says nothing.
 *
 * A gate left on the defaults has to round-trip to *no* `verify:` key rather than to one
 * spelling out the defaults, because the file is a diff somebody reads and reviews. So an
 * all-defaults block collapses to null here rather than being written out — the same
 * reason `workerToYamlNode` on the server drops any field equal to its default.
 */
function trimmed(v: VerifyBlock): VerifyBlock | null {
  const expectations = v.expectations.filter((e) => e.name.trim() !== '')
  const reviewer = v.reviewer?.model?.trim() ? { model: v.reviewer.model.trim() } : undefined
  const skip = v.skipDefaultLenses.filter((n) => n.trim() !== '')
  if (expectations.length === 0 && skip.length === 0 && !reviewer && v.lensProfile === 'default') {
    return null
  }
  return {
    expectations,
    skipDefaultLenses: skip,
    lensProfile: v.lensProfile,
    ...(reviewer ? { reviewer } : {}),
  }
}

const EMPTY_VERIFY: VerifyBlock = { expectations: [], skipDefaultLenses: [], lensProfile: 'default' }

/**
 * The verify gate: what grades this worker, which parts of it the worker chose, and which
 * parts it cannot remove.
 *
 * ### Why the mandatory lenses are shown at all
 *
 * They are the reason this panel exists. `lensProfile: none` is documented as "non-code
 * work where the standing rubric is meaningless", and it does exactly that — it drops the
 * two output lenses. A person who sets it on a *modifier* has switched off nothing, because
 * a modifier's defaults are empty and its three mandatory lenses are not defaults; and
 * until now nothing anywhere said so. A control that silently does nothing is worse than a
 * control that is not offered, so the panel shows both halves and names which is which.
 *
 * ### Why skipped lenses stay in the list
 *
 * Greyed out and struck through rather than removed. "What runs" is not the interesting
 * question on this surface — "what did this worker opt out of" is, and a list that quietly
 * omits `grounded` reads identically whether somebody switched it off or the build never
 * had it.
 */
function VerifyGateField({
  permissions,
  runtime,
  workerModel,
  bootstrap,
  policy,
  sys,
  value,
  onChange,
}: {
  permissions: string
  runtime: string
  workerModel: string
  bootstrap?: string
  policy?: LensPolicy
  sys?: System
  value: VerifyBlock | null
  onChange: (next: VerifyBlock | null) => void
}) {
  const v = value ?? EMPTY_VERIFY
  const patch = (next: Partial<VerifyBlock>) => onChange({ ...v, ...next })

  const mandatory = (policy?.mandatory[permissions] ?? []).map((lens) =>
    bootstrap && policy && lens.name === policy.bootstrapSwap.from
      ? { name: policy.bootstrapSwap.to, why: policy.bootstrapSwap.why }
      : lens,
  )
  // A modifier produces a diff, not a document, so the standing rubric has nothing to
  // grade and there is no default set for `lensProfile: none` to drop.
  const defaults = permissions === 'modifier' ? [] : (policy?.defaults ?? [])
  const profileNone = v.lensProfile === 'none'
  const skipped = (name: string) => profileNone || v.skipDefaultLenses.includes(name)

  const toggleDefault = (name: string) =>
    patch({
      skipDefaultLenses: v.skipDefaultLenses.includes(name)
        ? v.skipDefaultLenses.filter((n) => n !== name)
        : [...v.skipDefaultLenses, name],
    })

  const setExpectation = (i: number, next: Partial<VerifyBlock['expectations'][number]>) =>
    patch({ expectations: v.expectations.map((e, j) => (i === j ? { ...e, ...next } : e)) })

  const reviewerDefault = runtimeDefault(runtime, sys)
  const declaredReviewerModel = v.reviewer?.model ?? ''
  const effectiveReviewer = declaredReviewerModel || reviewerDefault
  const effectiveWorker = workerModel || reviewerDefault
  /**
   * Whether one model is doing both jobs. `probable` is the alias case — `opus` against
   * `claude-opus-5-5` — which the `===` this replaced read as two models, so the field
   * stayed quiet in the one arrangement it exists to object to. It is a separate state
   * rather than folded into the error because the page cannot resolve an alias and must
   * not sound as though it did; `reviewerOverlap` says why.
   */
  const overlap = reviewerOverlap(effectiveReviewer, effectiveWorker)
  /** Whichever of the pair was the alias — by the rule above, exactly one of them is. */
  const alias = ALIASES.includes(effectiveReviewer) ? effectiveReviewer : effectiveWorker

  return (
    <div className="wide gate">
      <span className="field-label">Verify gate</span>
      {/*
        What the gate is, on the page, because nothing here said.

        Three origins and only the third is editable, which is the fact a reader most
        needs and could least infer: `always` and `default` rows arrive from the build,
        and a form that showed only the custom rows would read as though they were the
        whole gate.
      */}
      <p className="muted" style={{ marginTop: 0, fontSize: 12 }}>
        Every check this worker&apos;s output must pass before anything is published. Each one
        reports separately, so a failed run always names which check failed.
        <br />
        <span className="pill">always</span> comes with the job and cannot be removed.{' '}
        <span className="pill">default</span> applies unless switched off below. The rest are
        this worker&apos;s own, added here.
        <br />A <span className="mono">tool</span> lens runs a command and reads its exit code
        — deterministic, seconds, no model. An <span className="mono">agent</span> lens starts a
        second agent that reads the diff and judges it — it costs a model call and catches what
        no command can.
      </p>
      <ul className="gate-lenses">
        {mandatory.map((lens) => (
          <li key={lens.name}>
            <span className="mono">{lens.name}</span>
            <span className="pill">always</span>
            <small className="muted">{lens.why}</small>
          </li>
        ))}
        {defaults.map((lens) => (
          <li key={lens.name} className={skipped(lens.name) ? 'gate-skipped' : undefined}>
            <label className="inline">
              <input
                type="checkbox"
                checked={!skipped(lens.name)}
                disabled={profileNone}
                onChange={() => toggleDefault(lens.name)}
              />
              <span className="mono">{lens.name}</span>
            </label>
            <span className="pill">default</span>
            <small className="muted">
              {lens.why}
              {profileNone && ' — dropped by lensProfile: none'}
            </small>
          </li>
        ))}
        {v.expectations.map((lens, i) => (
          <li key={i}>
            {/*
              Labelled per row rather than as column headers: the rows above are not a
              table — they are `always` and `default` lenses with prose beside them — so a
              header would sit over the wrong thing and describe rows it does not apply to.
            */}
            <label className="inline">
              <span className="muted" style={{ fontSize: 12 }}>
                name
              </span>
              <input
                value={lens.name}
                onChange={(e) => setExpectation(i, { name: e.target.value })}
                placeholder="review"
                style={{ width: 160 }}
              />
            </label>
            <label className="inline">
              <span className="muted" style={{ fontSize: 12 }}>
                checked by
              </span>
              <select
                value={lens.method}
                onChange={(e) => setExpectation(i, { method: e.target.value as 'tool' | 'agent' })}
              >
                <option value="tool">a command</option>
                <option value="agent">an agent reading the diff</option>
              </select>
            </label>
            <button
              onClick={() => patch({ expectations: v.expectations.filter((_, j) => j !== i) })}
            >
              remove
            </button>
            {/*
              Said rather than shown. A lens may carry a `command:` or a `prompt:`, and this
              form does not edit either — but it does carry them through, so a hand-written
              one survives an edit here. Naming it is the difference between "kept" and
              "quietly gone", which is a distinction nobody can make by looking.
            */}
            {(lens.command || lens.prompt) && (
              <small className="muted">
                keeps its {lens.command ? 'command' : 'prompt'}, which is edited in{' '}
                <span className="mono">.ogun/config.yaml</span>
              </small>
            )}
          </li>
        ))}
        {mandatory.length === 0 && defaults.length === 0 && v.expectations.length === 0 && (
          <li className="muted">
            Nothing grades this worker. Its output is persisted on whatever it produced.
          </li>
        )}
      </ul>

      <div className="row">
        <button
          onClick={() =>
            patch({ expectations: [...v.expectations, { name: '', method: 'tool' as const }] })
          }
        >
          Add a lens
        </button>
        <label className="inline">
          <input
            type="checkbox"
            checked={profileNone}
            onChange={(e) => patch({ lensProfile: e.target.checked ? 'none' : 'default' })}
          />
          <span>
            No standing rubric (<span className="mono">lensProfile: none</span>)
          </span>
        </label>
      </div>

      <small className="muted">
        {!policy && (
          <>
            The lenses this worker cannot remove are not loaded, so only the editable half is
            shown.{' '}
          </>
        )}
        {permissions === 'modifier' ? (
          <>
            A modifier is graded on its patch, so it has no standing rubric to switch off —{' '}
            <span className="mono">lensProfile: none</span> and{' '}
            <span className="mono">skipDefaultLenses</span> change nothing here, and the three
            lenses above run whatever this block says. A project that genuinely wants no test
            gate declares no <span className="mono">tests.command</span>, and then admission
            refuses to dispatch modifiers at all.
          </>
        ) : (
          <>
            <span className="mono">lensProfile: none</span> drops the standing rubric for
            non-code work, where "does this document parse and cite real lines" grades nothing
            that exists. With no lens left and nothing declared, this worker has no verify gate
            — which is a real configuration and not a mistake.
          </>
        )}
      </small>

      {permissions === 'modifier' && (
        <label>
          <span>Which model reads the diff</span>
          <select
            value={declaredReviewerModel}
            onChange={(e) =>
              patch({ reviewer: e.target.value === '' ? undefined : { model: e.target.value } })
            }
          >
            <option value="">{runtimeDefaultLabel(runtime, sys)}</option>
            {knownModels(runtime, sys).map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
          <small
            className={overlap === 'exact' ? 'error' : overlap === 'probable' ? 'warn' : 'muted'}
          >
            Used by the <span className="mono">agent</span> lens named{' '}
            <span className="mono">review</span> above: after this worker writes its patch, this
            model reads the diff and judges it. Unset takes{' '}
            <span className="mono">{runtime}</span>&apos;s default
            {reviewerDefault ? (
              <>
                {' '}
                (<span className="mono">{reviewerDefault}</span>)
              </>
            ) : null}
            . The point is that it is a <em>second</em> reader, so it is worth setting when this
            worker runs on something cheap.
            {overlap === 'exact' && (
              <>
                {' '}
                <strong>This is the model that writes the patch.</strong> A patch graded by the
                model that wrote it is the cheap half of a second opinion and the wrong half;
                the run says so on its timeline either way.
              </>
            )}
            {/*
              Hedged on purpose, and the hedge is the content. An alias is resolved by the
              harness on the machine that runs it, so "probably" is the strongest true thing
              this page can say — and it names both halves so a reader can settle it from
              what they know about their own fleet, which is more than this build knows.
            */}
            {overlap === 'probable' && (
              <>
                {' '}
                <strong>This is probably the model that writes the patch.</strong> The reviewer
                resolves to <span className="mono">{effectiveReviewer}</span> and this worker to{' '}
                <span className="mono">{effectiveWorker}</span>, and{' '}
                <span className="mono">{alias}</span> means whichever model of that family the
                harness serves newest — decided on the machine that runs it, not here. If they
                are one model, the patch is graded by its own author: the cheap half of a second
                opinion and the wrong half. The run says which it saw on its timeline.
              </>
            )}
          </small>
        </label>
      )}

      <small className="muted">
        A reviewer on a different <em>harness</em> — claude writes, an OpenAI model reads — is
        not offered, because it would not work: the sandbox prefixes every agent invocation
        with its own runtime's binary, stages only that runtime's credential, and builds a
        per-runtime egress allowlist. Writing{' '}
        <span className="mono">verify.reviewer.runtime</span> by hand is refused with those
        reasons rather than running the wrong CLI.
      </small>
    </div>
  )
}

/** The worker's own block out of the whole file — enough to see what landed. */
function excerpt(text: string, name: string): string {
  const lines = text.split('\n')
  const start = lines.findIndex((l) => l.trimEnd() === `  ${name}:`)
  if (start === -1) return text
  let end = start + 1
  while (end < lines.length && /^\s{4,}\S/.test(lines[end] ?? '')) end++
  return lines.slice(start, end).join('\n')
}

const errorText = (err: unknown): string => {
  const raw = err instanceof Error ? err.message : String(err)
  // The client throws "<path>: <status> <json body>"; surface just the message.
  const match = /"error":"((?:[^"\\]|\\.)*)"/.exec(raw)
  return match?.[1]?.replace(/\\"/g, '"').replace(/\\n/g, ' ') ?? raw
}
