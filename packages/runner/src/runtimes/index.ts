import { fallbackChain, modelRouter } from '@ogun/core'
import { claudeRuntime } from './claude.ts'
import { codexRuntime } from './codex.ts'
import type { RuntimeSpec } from './types.ts'

export const RUNTIMES: Record<string, RuntimeSpec> = {
  claude: claudeRuntime,
  codex: codexRuntime,
}

export const resolveRuntime = (name: string): RuntimeSpec => {
  const spec = RUNTIMES[name]
  if (!spec) throw new Error(`unknown runtime: ${name}`)
  return spec
}

/**
 * The router, as a table keyed the way it used to be declared here.
 *
 * The declaration moved to `@ogun/core`'s `config/models.ts`, with the incident that
 * shaped it and the environment variable names. What stayed is this: **the runner is the
 * only thing that resolves a model.** Core builds the table because a table of defaults
 * plus the variables that change them is configuration, and the control plane needs to be
 * able to *print* it; nothing on the control plane may choose from it, and nothing outside
 * this module calls `resolveModel`.
 *
 * Kept as a derived shape rather than deleted because it is what a reader of a run's
 * events expects to be able to look up, and because the per-process environment is read
 * once here rather than on every job.
 */
/**
 * Each runtime's default model, read once from this process's environment.
 *
 * Kept as a derived shape rather than deleted because it is what a reader of a run's
 * events expects to be able to look up, and because the per-process environment is read
 * once here rather than on every job. One entry per runtime now: the `worker`/`reviewer`
 * roles are gone, so there is no second slot to key on.
 */
export const MODEL_ROUTER: Record<string, string> = Object.fromEntries(
  modelRouter().map((pin) => [pin.runtime, pin.model]),
)

/**
 * The concrete model to send, given a runtime and whatever the worker wrote in `model:`.
 *
 * Two cases now that roles are gone:
 *
 *  - nothing, or the empty string, resolves to this runtime's default — and an empty
 *    *default* resolves to `undefined`, which every preset's argv builder reads as "omit
 *    `-m` and let the harness choose its account default";
 *  - anything else is a model id and is sent verbatim.
 *
 * This used to read `role.includes('-') ? role : undefined`, where a hyphen was doing the
 * work of a decision nobody had made — and wrong in the silent direction, since
 * `model: opus` has no hyphen and resolved to *no model at all*, so a run asked for a
 * specific model used the harness's default while reporting the name somebody typed as
 * though it had been honoured. The roles that heuristic existed to protect are now gone
 * too, and a model id this account cannot serve is handled by `fallbackChain` rather than
 * by failing the run.
 */
export const resolveModel = (runtime: string, model?: string): string | undefined => {
  if (model === undefined || model === '') return MODEL_ROUTER[runtime] || undefined
  return model
}

/**
 * The models to try, in order, for a job — the requested one and what to do if the
 * harness cannot serve it.
 *
 * Separate from `resolveModel` because they answer different questions and one of them
 * can be empty: `resolveModel` says what `-m` carries, this says what `--fallback-model`
 * carries, and a chain of length one means there is nothing to fall back to and the flag
 * is omitted entirely rather than sent with a copy of `-m`.
 */
export const modelFallbacks = (runtime: string, model?: string): string[] => {
  const resolved = resolveModel(runtime, model)
  if (resolved === undefined) return []
  return fallbackChain(runtime, resolved).slice(1)
}

export * from './types.ts'
export { claudeRuntime, codexRuntime }
