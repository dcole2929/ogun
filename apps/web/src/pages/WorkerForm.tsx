import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, type LensPolicy, type VerifyBlock, type WorkerRow } from '../api.ts'
import { ScheduleField, type ScheduleValue } from '../ScheduleField.tsx'

const RUNTIMES = ['claude', 'codex']
const MODEL_ROLES = ['worker', 'reviewer']
const PERMISSIONS = ['observer', 'reviewer', 'modifier']
const SANDBOXES = ['container', 'worktree']

/** The sentinel the model select uses for "I am going to type one". Never submitted. */
const CUSTOM = '\u0000custom'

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
   * The model router, so the form can say what a role resolves to instead of leaving
   * `worker` as a word.
   *
   * The same query key the Settings page uses, so opening this form after that page costs
   * nothing. Its answer is the *control plane's* environment — see `SystemInfo.modelRouter`
   * — which is why the help text below attributes it rather than stating it flatly.
   */
  const { data: system } = useQuery({ queryKey: ['system'], queryFn: api.system })

  const [name, setName] = useState(existing?.name ?? '')
  const [skill, setSkill] = useState(existing?.skillRef ?? '')
  const [runtime, setRuntime] = useState(existing?.runtime ?? 'claude')
  const [model, setModel] = useState(existing?.modelRole ?? 'worker')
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

  const [written, setWritten] = useState<{ path: string; text: string } | null>(null)

  const save = useMutation({
    mutationFn: async () => {
      const input = {
        projectSlug,
        name,
        skill,
        runtime,
        model,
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
          A role or a concrete model, in one field, because they are one decision.

          The select offers the two roles and the models this machine's router actually
          resolves to; "another model…" reveals a text input. It is deliberately not a
          catalogue of model names — Ogun has no list of what exists, a hardcoded one is
          wrong the week after it is written, and the way it is wrong is refusing the model
          somebody is paying for. So the free-text path is a first-class option rather than
          an escape hatch, and the help text says what the roles resolve to instead of
          leaving `worker` as a word.
        */}
        <label>
          <span>Model</span>
          <select
            value={isOffered(model, runtime, system?.modelRouter) ? model : CUSTOM}
            onChange={(e) => setModel(e.target.value === CUSTOM ? '' : e.target.value)}
          >
            <optgroup label="roles">
              {MODEL_ROLES.map((m) => (
                <option key={m} value={m}>
                  {/* One text node rather than two, so the label reads as one phrase in
                      the markup as well as on screen. */}
                  {resolved(m, runtime, system?.modelRouter)
                    ? `${m} → ${resolved(m, runtime, system?.modelRouter)}`
                    : m}
                </option>
              ))}
            </optgroup>
            <optgroup label="models">
              {knownModels(runtime, system?.modelRouter).map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </optgroup>
            <option value={CUSTOM}>another model…</option>
          </select>
          {!isOffered(model, runtime, system?.modelRouter) && (
            <input
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="claude-opus-5"
            />
          )}
          <small className="muted">
            {MODEL_ROLES.includes(model) ? (
              <>
                {model === 'worker' ? HELP.worker : HELP.reviewer_model}.{' '}
                {resolved(model, runtime, system?.modelRouter) ? (
                  <>
                    On this control-plane host that is{' '}
                    <span className="mono">{resolved(model, runtime, system?.modelRouter)}</span> —
                    a runner elsewhere resolves it from its own environment.
                  </>
                ) : (
                  <>This host sends no model and lets the harness pick its account default.</>
                )}
              </>
            ) : model === '' ? (
              <>
                Empty sends no <span className="mono">--model</span> at all and lets the harness
                pick its account default — the portable answer when a pin turns out to be wrong
                on a new machine.
              </>
            ) : (
              <>
                Sent verbatim to <span className="mono">{runtime}</span>. Nothing here checks it
                against a catalogue, so a name this account cannot serve fails at the API with
                the vendor's own sentence rather than being silently ignored.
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
          <small className="muted">
            The literal text handed to the agent. Leave blank and the skill's own
            <span className="mono"> default_prompt</span> is used — most workers want that.
            {chosen && (
              <>
                {' '}
                Here that is <span className="mono">{defaultPrompt}</span>
              </>
            )}
          </small>
        </label>

        <VerifyGateField
          permissions={permissions}
          runtime={runtime}
          workerModel={model}
          bootstrap={existing?.config?.bootstrap as string | undefined}
          policy={lensPolicy}
          router={system?.modelRouter}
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

type Router = NonNullable<Awaited<ReturnType<typeof api.system>>>['modelRouter']

/** What one role resolves to on the host that answered `/api/system`, if anything. */
const resolved = (role: string, runtime: string, router?: Router): string =>
  router?.find((p) => p.runtime === runtime && p.role === role)?.model ?? ''

/** The concrete models this build can name for a runtime — the router's pins, deduped. */
const knownModels = (runtime: string, router?: Router): string[] => [
  ...new Set(
    (router ?? []).filter((p) => p.runtime === runtime && p.model !== '').map((p) => p.model),
  ),
]

/**
 * Whether the select already has an option for this value, so the text input only appears
 * when it is needed.
 *
 * The empty string is deliberately *not* offered: "send no model" is a real and documented
 * choice, but it is one for an operator diagnosing a bad pin rather than a thing to put in
 * a dropdown, and it is reachable by clearing the text field. The help text says so.
 */
const isOffered = (model: string, runtime: string, router?: Router): boolean =>
  MODEL_ROLES.includes(model) || knownModels(runtime, router).includes(model)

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
  router,
  value,
  onChange,
}: {
  permissions: string
  runtime: string
  workerModel: string
  bootstrap?: string
  policy?: LensPolicy
  router?: Router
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

  const reviewerDefault = resolved('reviewer', runtime, router)
  const declaredReviewerModel = v.reviewer?.model ?? ''
  const reviewerIsWorkers =
    (declaredReviewerModel || reviewerDefault) !== '' &&
    (declaredReviewerModel || reviewerDefault) ===
      (MODEL_ROLES.includes(workerModel) ? resolved(workerModel, runtime, router) : workerModel)

  return (
    <div className="wide gate">
      <span className="field-label">Verify gate</span>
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
            <input
              value={lens.name}
              onChange={(e) => setExpectation(i, { name: e.target.value })}
              placeholder="review"
              style={{ width: 160 }}
            />
            <select
              value={lens.method}
              onChange={(e) => setExpectation(i, { method: e.target.value as 'tool' | 'agent' })}
            >
              <option value="tool">tool</option>
              <option value="agent">agent</option>
            </select>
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
          <span>Reviewer model</span>
          <input
            value={declaredReviewerModel}
            onChange={(e) =>
              patch({
                reviewer: e.target.value.trim() === '' ? undefined : { model: e.target.value },
              })
            }
            placeholder={reviewerDefault || 'the reviewer role for this runtime'}
          />
          <small className={reviewerIsWorkers ? 'error' : 'muted'}>
            Which model reads the diff, for an <span className="mono">agent</span> lens named{' '}
            <span className="mono">review</span>. Blank means the{' '}
            <span className="mono">reviewer</span> role
            {reviewerDefault ? (
              <>
                {' '}
                — <span className="mono">{reviewerDefault}</span> on this host
              </>
            ) : null}
            , deliberately never this worker's own model.
            {reviewerIsWorkers && (
              <>
                {' '}
                <strong>This is the model that writes the patch.</strong> A patch graded by the
                model that wrote it is the cheap half of a second opinion and the wrong half;
                the run says so on its timeline either way.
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
