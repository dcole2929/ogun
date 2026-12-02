import { isModelRole, modelRouter, type ModelPin } from '@ogun/core'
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
export const MODEL_ROUTER: Record<string, Record<string, string>> = router(modelRouter())

function router(pins: ModelPin[]): Record<string, Record<string, string>> {
  const table: Record<string, Record<string, string>> = {}
  for (const pin of pins) {
    const runtime = (table[pin.runtime] ??= {})
    runtime[pin.role] = pin.model
  }
  return table
}

/**
 * The concrete model to send, given a runtime and whatever the worker wrote in `model:`.
 *
 * Three cases, and the third is the one that changed:
 *
 *  - a role (`worker`, `reviewer`) resolves through the router;
 *  - the empty string resolves to `undefined`, which every preset's argv builder reads as
 *    "omit `-m` and let the harness choose its account default";
 *  - **anything else is a concrete model id and is sent verbatim.**
 *
 * That last line used to read `role.includes('-') ? role : undefined`. The hyphen was
 * doing the work of a decision nobody had made, and it was wrong in the silent direction:
 * `model: opus` is not a role, has no hyphen, and resolved to *no model at all* — so a run
 * that was asked for a specific model used the harness's default and reported the name
 * somebody typed as though it had been honoured. A string that is not a role is now a
 * model id, which is what a person writing one means, and a model id this account cannot
 * serve fails at the API with the vendor's own sentence rather than silently not applying.
 */
export const resolveModel = (runtime: string, model: string): string | undefined => {
  if (isModelRole(model)) return MODEL_ROUTER[runtime]?.[model] || undefined
  return model === '' ? undefined : model
}

export * from './types.ts'
export { claudeRuntime, codexRuntime }
