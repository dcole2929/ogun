/**
 * Which concrete model a worker actually runs on, and the two names that are not one.
 *
 * ### Why this table is here and not in the runner
 *
 * It was in `packages/runner/src/runtimes/index.ts`, and the runner is still the only
 * thing that *applies* it — `resolveModel` lives there, and nothing on the control plane
 * is allowed to decide a model id. What moved is the **table**, which is configuration:
 * a set of defaults plus the environment variable names that change them. That is the
 * same split `defaultEgressAllow` already makes in this directory — it builds the
 * allowlist here, the gateway applies it there, and the comment at the bottom of
 * `egress.ts` says why having the two in one place was how they drifted.
 *
 * The thing that forced the move is smaller and more boring: the table was invisible.
 * `MODEL_ROUTER` was environment-only, so the answer to "what will `model: worker`
 * actually run" existed solely in a runner process's memory, and the way to find out was
 * to read the source. Settings is the page that already answers "what can this machine
 * do"; answering this question there means the server can *read* the table without the
 * server being allowed to choose from it.
 *
 * ### A role is one way to name a model, no longer the only way
 *
 * `worker` and `reviewer` are in every config in the field and in `MODEL_ROLES`, so they
 * keep working and keep meaning what they meant (§4.7): the worker burns most of the
 * tokens and most of the clock, the reviewer runs several times per job and one bad
 * approve costs a bad PR, so cheap model on the work and strong model on judgment.
 *
 * What they stopped being is mandatory. A worker may now write `model: claude-opus-5`,
 * and that is not an accident of string handling — see `isModelRole`, and
 * `resolveModel`, which used to treat "contains a hyphen" as the test for a literal
 * model id. That heuristic silently resolved `model: opus` to *no model at all* (no
 * hyphen, not a role, so `undefined`, so no `-m` flag), which is the harness's own
 * default wearing the name of a model somebody chose on purpose.
 *
 * ### A pinned model is an account-compatibility claim, and it is the one that broke
 *
 * Codex on a ChatGPT subscription — which is Ogun's whole cost model (principle 1) —
 * rejects every `-m` this router used to send, with a 400 that names the account type
 * rather than the model:
 *
 *     The 'gpt-5.1-codex' model is not supported when using Codex with a ChatGPT account.
 *
 * So a codex worker never ran on this machine, and the failure breaker was three nights
 * from latching it off permanently as though that were policy.
 *
 * Setting either variable to the empty string sends no `-m` at all and lets the runtime
 * pick its own account default, which is the portable choice when a pin turns out to be
 * wrong on a new machine — every preset's argv builder already omits the flag when the
 * model is falsy. `model: ""` on a worker reads the same way, for the same reason.
 */

/** Model names are roles, not tiers — a router maps them to concrete models (§4.7). */
export const MODEL_ROLES = ['worker', 'reviewer'] as const
export type ModelRole = (typeof MODEL_ROLES)[number]

export const isModelRole = (value: string): value is ModelRole =>
  (MODEL_ROLES as readonly string[]).includes(value)

/**
 * The pin each role carries when nothing overrides it.
 *
 * Both codex roles resolve to the same model because a ChatGPT account is offered exactly
 * one. Probed against codex-cli 0.147.0: `gpt-5.1-codex`, `gpt-5.1-codex-max`,
 * `gpt-5-codex`, `gpt-5.1`, `gpt-5` and `codex-mini-latest` are all refused; `gpt-5.6-sol`
 * is what the account resolves to on its own. There is no cheap/strong split to spend
 * there until an API-key runtime exists, which is also why a codex worker reviewed by the
 * codex `reviewer` role is graded by its own model — see `reviewerModel` in the runner,
 * which makes that coincidence say so on the timeline instead of being invisible.
 */
export const DEFAULT_MODELS: Record<string, Record<ModelRole, string>> = {
  claude: { worker: 'claude-sonnet-5', reviewer: 'claude-opus-5' },
  codex: { worker: 'gpt-5.6-sol', reviewer: 'gpt-5.6-sol' },
}

/**
 * The environment variable that changes each pin, by name.
 *
 * Named data rather than built by string concatenation, because these names are the
 * answer to "how do I change this" and a name assembled at runtime is one no reader can
 * grep for. The UI prints them verbatim.
 */
export const MODEL_ROLE_ENV: Record<string, Record<ModelRole, string>> = {
  claude: {
    worker: 'OGUN_CLAUDE_WORKER_MODEL',
    reviewer: 'OGUN_CLAUDE_REVIEWER_MODEL',
  },
  codex: {
    worker: 'OGUN_CODEX_WORKER_MODEL',
    reviewer: 'OGUN_CODEX_REVIEWER_MODEL',
  },
}

/** One role's resolved pin, and whether a person on this machine set it. */
export type ModelPin = {
  runtime: string
  role: ModelRole
  /** The model id that will be sent. Empty string means "send no `-m`". */
  model: string
  source: 'default' | 'env'
  /** The variable that changes it, whether or not it is set. */
  env: string
}

/**
 * Every role's pin, for every runtime, as *this process's* environment resolves them.
 *
 * `env` is a parameter rather than read directly so that a test can describe a machine it
 * is not running on, and so that the one honest caveat is expressible: the variables live
 * on whichever machine runs the runner, and the Settings page that prints this is scoped
 * to the control-plane host. On one box those are the same process tree; on two they are
 * not, which is exactly how an `ANTHROPIC_API_KEY` in the runner's unit and not the
 * server's produced a control plane confidently reporting the wrong thing about a disk it
 * could not see (`runners.credentials`). The page says whose environment it read.
 */
export function modelRouter(env: Record<string, string | undefined> = process.env): ModelPin[] {
  const pins: ModelPin[] = []
  for (const [runtime, roles] of Object.entries(DEFAULT_MODELS)) {
    for (const role of MODEL_ROLES) {
      const name = MODEL_ROLE_ENV[runtime]?.[role] ?? ''
      const override = env[name]
      pins.push({
        runtime,
        role,
        model: override ?? roles[role],
        source: override === undefined ? 'default' : 'env',
        env: name,
      })
    }
  }
  return pins
}

/**
 * The concrete models this build knows the name of, per runtime — the roles' pins and
 * nothing else.
 *
 * Deliberately not a catalogue. Ogun has no list of what models exist and should not
 * invent one: a hardcoded dropdown of model names is wrong the week after it is written,
 * and the failure is a UI that refuses to offer the model somebody is paying for. So the
 * form offers what the router resolves plus a free-text field, and says so.
 */
export function knownModels(runtime: string, env?: Record<string, string | undefined>): string[] {
  return [
    ...new Set(
      modelRouter(env)
        .filter((p) => p.runtime === runtime && p.model !== '')
        .map((p) => p.model),
    ),
  ]
}
