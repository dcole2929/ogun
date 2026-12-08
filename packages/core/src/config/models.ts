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

/**
 * The models a worker may be set to, per runtime, best first.
 *
 * ### This is a catalogue, and the file used to argue against having one
 *
 * The argument was good: "a hardcoded dropdown of model names is wrong the week after it
 * is written, and the failure is a UI that refuses to offer the model somebody is paying
 * for." What it produced instead was a free-text box beside a dropdown of two role names,
 * and the free-text box is the part that went wrong in practice — nothing told a reader
 * what a model id looks like, and a typo was accepted, sent, and refused by the harness
 * at the far end of a container start.
 *
 * The list is wrong the week after it is written. That is now survivable, because being
 * on this list is not what makes a model usable: `fallbackChain` hands the harness an
 * ordered list and the harness picks the first that answers. A name that has aged out
 * falls through to the next one here rather than failing the run.
 *
 * **Aliases first, deliberately.** `claude --model` takes `opus`, `sonnet` or `fable` to
 * mean the newest of that family, so an alias is the entry that cannot go stale — it is
 * the only kind of name that keeps meaning "the good one" after a release. The pinned ids
 * below it are for a worker that must not move when a new model ships.
 *
 * Order is preference order: `fallbackChain` walks it.
 */
export const MODEL_CATALOGUE: Record<string, readonly string[]> = {
  claude: [
    'opus',
    'sonnet',
    'haiku',
    'claude-opus-5-5',
    'claude-opus-5',
    'claude-sonnet-5-5',
    'claude-sonnet-5',
    'claude-haiku-5-5',
  ],
  // Five, not the one an earlier probe of this file concluded. That probe asked a
  // ChatGPT account which models it would *resolve to* and read a single answer as the
  // whole catalogue; the account offers these. `gpt-reserve` and `codex-auto-review` are
  // marked hidden by codex and do not appear in its own picker — listed here anyway,
  // because a worker is configured by somebody who went looking, and a model that runs
  // when named is a model this form should be able to name.
  codex: ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-reserve', 'codex-auto-review'],
}

/** The two codex models codex itself hides from its picker, for a note beside them. */
export const HIDDEN_MODELS: readonly string[] = ['gpt-reserve', 'codex-auto-review']

/**
 * Every effort level either runtime accepts — the union, used for the schema enum only.
 *
 * It is a union because the two runtimes disagree and one of them disagrees with itself:
 * `claude --effort` takes five words, and codex takes six, the extra one being `ultra`,
 * which only some codex models support. `effortsFor` is the question worth asking; this
 * constant exists so the schema can reject a word that is not an effort level at all
 * before the compatibility check has to reason about it.
 */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const
export type EffortLevel = (typeof EFFORT_LEVELS)[number]

export const isEffortLevel = (value: string): value is EffortLevel =>
  (EFFORT_LEVELS as readonly string[]).includes(value)

/** The five every model in both runtimes accepts. */
const COMMON_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']

/**
 * Which models accept `ultra`, which is the whole of the exception.
 *
 * Narrower than "codex": `gpt-5.6-luna`, `gpt-reserve` and `codex-auto-review` stop at
 * `max`. Written as the small list rather than the large one so that a model this build
 * has never heard of gets the conservative answer — a worker set to an effort its model
 * refuses is a run that dies at the harness, and on codex it is worse than that, because
 * codex validates neither the key nor the value and would simply ignore it.
 */
const ULTRA_MODELS: readonly string[] = ['gpt-5.6-sol', 'gpt-5.6-terra']

/**
 * The effort levels a given runtime and model will actually accept.
 *
 * Both arguments matter and that is the point: `ultra` is valid on codex, invalid on
 * claude, and invalid on three of codex's own five models. A single list would be wrong
 * for somebody no matter which one it was.
 *
 * An unknown model gets the common five rather than the widest set, so the failure of an
 * out-of-date catalogue is a worker that cannot reach `ultra` — not one that silently
 * does nothing because it asked for a level its model has never heard of.
 */
export function effortsFor(runtime: string, model?: string): readonly string[] {
  if (runtime !== 'codex') return COMMON_EFFORTS
  return model !== undefined && ULTRA_MODELS.includes(model)
    ? [...COMMON_EFFORTS, 'ultra']
    : COMMON_EFFORTS
}

/**
 * The model a runtime uses when a worker does not name one.
 *
 * An alias rather than a pinned id, so a worker that says nothing tracks the newest model
 * of that family instead of silently ageing onto whatever was current the day this line
 * was written. `OGUN_CLAUDE_MODEL` and `OGUN_CODEX_MODEL` change it per machine.
 *
 * This replaces a two-slot `worker`/`reviewer` router. The roles were a way of saying
 * "cheap model on the work, strong model on judgment", and they were removed because the
 * word `reviewer` already meant something else one field away (`permissions: reviewer`),
 * so a config said `reviewer` twice meaning two unrelated things. A worker that wants a
 * cheaper model now says which cheaper model.
 */
export const DEFAULT_MODELS: Record<string, string> = {
  claude: 'opus',
  codex: 'gpt-5.6-sol',
}

export const MODEL_ENV: Record<string, string> = {
  claude: 'OGUN_CLAUDE_MODEL',
  codex: 'OGUN_CODEX_MODEL',
}

/** One runtime's resolved default, and whether a person on this machine set it. */
export type ModelPin = {
  runtime: string
  /** The model id that will be sent. Empty string means "send no `-m`". */
  model: string
  source: 'default' | 'env'
  /** The variable that changes it, whether or not it is set. */
  env: string
}

/**
 * Each runtime's default, as *this process's* environment resolves it.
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
  return Object.entries(DEFAULT_MODELS).map(([runtime, fallback]) => {
    const name = MODEL_ENV[runtime] ?? ''
    const override = env[name]
    return {
      runtime,
      model: override ?? fallback,
      source: override === undefined ? ('default' as const) : ('env' as const),
      env: name,
    }
  })
}

/**
 * What a worker may be offered for a runtime: the catalogue, plus this machine's default
 * if somebody pinned it to something not on the list.
 *
 * The second half is the concession the old free-text field was making badly. A machine
 * whose `OGUN_CLAUDE_MODEL` names a model this build has never heard of is a machine
 * where that model is the most relevant option on the page, and leaving it out would be
 * the "refuses to offer the model somebody is paying for" failure the old comment warned
 * about — arrived at from the opposite direction.
 */
export function knownModels(runtime: string, env?: Record<string, string | undefined>): string[] {
  const pinned = modelRouter(env).find((p) => p.runtime === runtime)?.model
  const list = [...(MODEL_CATALOGUE[runtime] ?? [])]
  if (pinned && pinned !== '' && !list.includes(pinned)) list.unshift(pinned)
  return list
}

/**
 * The ordered list of models to try, for a worker that asked for one.
 *
 * `claude --fallback-model` takes a comma-separated list "in order" and retries the main
 * model at the start of each turn, so the chain is the harness's own mechanism and not
 * something reimplemented here. Ogun's job is to decide what goes in it.
 *
 * The rule is **same family, then the runtime's default**. A worker pinned to
 * `claude-opus-5-5` on a machine where that has been retired falls to `claude-opus-5`
 * before it falls to `sonnet`: a cheaper model of the same family is a far smaller
 * surprise than a different family, and a run that silently changed family would be one
 * whose output nobody could account for.
 *
 * The requested model is always first even when it is not in the catalogue, because a
 * list this build has not been updated for is exactly the case the chain exists to
 * survive. Duplicates are dropped and order is preserved.
 */
export function fallbackChain(
  runtime: string,
  requested: string,
  env?: Record<string, string | undefined>,
): string[] {
  const catalogue = MODEL_CATALOGUE[runtime] ?? []
  const fam = family(requested)
  const sameFamily = fam === undefined ? [] : catalogue.filter((m) => family(m) === fam)
  const fallback = modelRouter(env).find((p) => p.runtime === runtime)?.model ?? ''
  return [...new Set([requested, ...sameFamily, fallback].filter((m) => m !== ''))]
}

/**
 * Which family a model name belongs to, for `fallbackChain`.
 *
 * Both spellings of a Claude model carry the family as a word — the alias *is* the family
 * (`opus`), and a pinned id contains it (`claude-opus-5-5`) — so one check covers both
 * without parsing a version. `undefined` for anything with no family word in it, which
 * makes `fallbackChain` fall straight to the default rather than guessing at a neighbour.
 */
const FAMILIES = ['opus', 'sonnet', 'haiku', 'fable'] as const
const family = (model: string): string | undefined =>
  FAMILIES.find((f) => model === f || model.includes(`-${f}-`) || model.includes(`${f}-`))

/**
 * The names that mean "the newest model of that family" instead of one model.
 *
 * The same four words as `FAMILIES`, and that is a property of `claude --model` rather
 * than a coincidence this file is free to flatten: the alias for the opus family *is*
 * spelled `opus`. Exported because the alias-ness of a name is now load-bearing outside
 * this file — `modelOverlap` turns on it, and a caller writing the sentence a person
 * reads has to name which of two names was the alias.
 */
export const MODEL_ALIASES: readonly string[] = FAMILIES
export const isModelAlias = (model: string): boolean => MODEL_ALIASES.includes(model)

/**
 * Whether two model names are one model, and how sure this build is entitled to sound.
 *
 * - `exact` — the same name, so the same model.
 * - `probable` — an alias and a pinned id of its family, which the harness very likely
 *   serves as one model but which nothing here can confirm.
 * - `none` — two models, as far as anything knowable goes.
 */
export type ModelOverlap = 'none' | 'exact' | 'probable'

/**
 * ### The case `===` missed, which was the case the comparison existed for
 *
 * `opus` and `claude-opus-5-5` are one model wearing two names: the alias means "newest
 * of that family" and the pinned id names the model it is newest *of*. So a modifier
 * pinned to `claude-opus-5-5` and reviewed by `opus` has its patch graded by its own
 * author — the thing §4.7's second half exists to prevent — and the string equality that
 * used to answer this said "two different models" and warned about nothing. The warning
 * was silent in precisely the configuration it was written for.
 *
 * ### Why the answer has three values rather than two
 *
 * An alias resolves on the machine that runs the harness. `claude --model opus` picks
 * whatever is newest *there, today*, and no amount of looking from this side settles it:
 * claude has no model-listing command, so its entry in a runner's fleet report is
 * `probed: false` — this build's own catalogue wearing a measured name — and even a
 * genuinely probed report (codex's) enumerates ids without saying what an alias points
 * at. `MODEL_CATALOGUE`'s order is not an answer either; it is "best first" by the
 * judgement of whoever last edited it, and this file's own header says the list is wrong
 * the week after it is written. Resolving `opus` to the first opus id on that list would
 * convert a guess into an assertion, and it would get the interesting case backwards: the
 * week `claude-opus-5-5` is retired, `opus` is `claude-opus-5`, and a build reasoning from
 * the stale list would state confidently that two names are two models when they are one.
 *
 * So the inferred case is `probable` and every caller says "probably" out loud. A warning
 * that claims more than it knows is one somebody checks once, finds overstated, and stops
 * reading — and then it is worth less than nothing, because it was the loud thing that was
 * supposed to be enough.
 *
 * ### What is deliberately *not* a coincidence
 *
 * Two pinned ids of one family — `claude-opus-5-5` and `claude-opus-5` — are two models,
 * and this returns `none`. A plain "same family warns" rule would fire on a modifier
 * reviewed by the older opus on purpose, which is both a sensible configuration and the
 * most likely thing anybody sets in this field. A warning that fires on a correct setup
 * is a warning everyone learns to filter, and the true one then arrives in a channel
 * nobody reads. A pinned id is an exact name; only an alias is a question.
 */
export function modelOverlap(a: string | undefined, b: string | undefined): ModelOverlap {
  // An absent name on either side is not a claim about two models that could be wrong.
  // Callers resolve "said nothing" to the runtime default before asking, so an empty
  // string here means "this host sends no `-m` at all" — which names no model to compare.
  if (!a || !b) return 'none'
  if (a === b) return 'exact'
  const fam = family(a)
  if (fam === undefined || fam !== family(b)) return 'none'
  // Exactly one side an alias. Both being aliases of one family is impossible (there is
  // one alias per family, so they would be equal); neither being an alias means two
  // pinned ids, which are two models — see above.
  return isModelAlias(a) !== isModelAlias(b) ? 'probable' : 'none'
}

/**
 * One model, as a machine reports it.
 *
 * `efforts` is per model rather than per runtime because codex's are: `gpt-5.6-sol`
 * takes `ultra` and `gpt-5.6-luna` does not, and `codex debug models` is the only
 * authority on which. Claude's five are the same for every model, which is a property of
 * `--effort` being one flag, not a coincidence worth flattening the shape for.
 */
export type ProbedModel = {
  id: string
  efforts: readonly string[]
  /** Codex hides some from its own picker. Reported for a note, never to filter. */
  hidden?: boolean
  defaultEffort?: string
}

/**
 * What one runtime on one machine offers.
 *
 * `probed` is the field that must never be faked. False means "this is the list the
 * build was written with" — true for claude always, since it has no model-listing
 * command, and for codex when the probe failed. Every surface that shows a catalogue
 * says which it is, because a compiled list presented as a measured one is exactly the
 * mistake `runners.credentials` was created to stop.
 */
export type ProbedRuntime = {
  probed: boolean
  models: readonly ProbedModel[]
  /** Why it is not probed, when it is not. Shown to an operator, never parsed. */
  reason?: string
}

export type RuntimeModels = { claude: ProbedRuntime; codex: ProbedRuntime }

/**
 * The models a job could actually run on, given what every live runner reports.
 *
 * A **union**, not an intersection, and that is the choice worth defending. An
 * intersection would hide a model that one machine serves perfectly well, and the job
 * that wants it can be steered with `labels:` — which is the mechanism that already
 * exists for "this work needs that machine". A union with provenance lets a form say
 * "two of three runners have this", which is a thing an operator can act on; an
 * intersection silently offers less and explains nothing.
 *
 * Falls back to the build's static catalogue when no runner has reported, so a fresh
 * install with nothing connected still shows a usable form.
 */
export function mergeRuntimeModels(
  reports: ReadonlyArray<{ runner: string; models: RuntimeModels }>,
): Record<string, Array<ProbedModel & { runners: string[]; probed: boolean }>> {
  const out: Record<string, Array<ProbedModel & { runners: string[]; probed: boolean }>> = {}
  for (const runtime of Object.keys(MODEL_CATALOGUE)) {
    const byId = new Map<string, ProbedModel & { runners: string[]; probed: boolean }>()
    for (const { runner, models } of reports) {
      const rt = models[runtime as keyof RuntimeModels]
      if (!rt) continue
      for (const m of rt.models) {
        const prior = byId.get(m.id)
        if (prior === undefined) {
          byId.set(m.id, { ...m, runners: [runner], probed: rt.probed })
          continue
        }
        prior.runners.push(runner)
        // A model two machines both offer is offered at the efforts they agree on. The
        // conservative direction: an effort one runner cannot take is one that, sent
        // there, would be refused by claude and silently ignored by codex.
        prior.efforts = prior.efforts.filter((e) => m.efforts.includes(e))
        prior.probed = prior.probed && rt.probed
      }
    }
    out[runtime] =
      byId.size > 0
        ? [...byId.values()]
        : (MODEL_CATALOGUE[runtime] ?? []).map((id) => ({
            id,
            efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
            runners: [],
            probed: false,
          }))
  }
  return out
}
