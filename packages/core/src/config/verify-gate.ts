import type { Lens, VerifyConfig } from './project.ts'

/**
 * What gate a worker actually gets, said in words a person can read before a run.
 *
 * ### Why this exists at all
 *
 * The gate was invisible. `verify:` is five keys of yaml, `resolveLenses` in the runner
 * turns them into the list that actually runs, and nothing anywhere showed the result —
 * so the question "what will stop this worker's patch?" could only be answered by reading
 * a function in another package. The lenses a worker *cannot* remove were the worst of it:
 * a person reading `verify: {lensProfile: none}` has every reason to believe they have
 * switched the gate off, and for a modifier they have not and must not have.
 *
 * ### The honest caveat: this describes, it does not decide
 *
 * `resolveLenses` in `packages/runner/src/verify.ts` is the copy that *runs*, and it is
 * still the only one that decides anything. This one answers the same question for a
 * reader, and the two agreeing is currently a fact about this repository rather than a
 * property of the code — which is the exact shape of bug the note above `AGENT_PATHS` in
 * `project.ts` complains about, so it gets said out loud rather than left to be
 * discovered.
 *
 * The seam to close it is small and deliberate: everything `resolveLenses` branches on is
 * exported from here as data (`MANDATORY_MODIFIER_LENSES`, `DEFAULT_OUTPUT_LENSES`), so
 * rewiring that function to consume this module is a handful of lines rather than a
 * rewrite. It was left for a separate change because `verify.ts` was being edited for
 * reviewer-retry behaviour at the same time, and two agents editing one gate is how a gate
 * stops gating.
 */

/** Why each mandatory lens cannot be removed — the sentence the UI shows beside it. */
export const LENS_REASONS: Record<string, string> = {
  'commit-message':
    'a commit message that closes somebody\'s issue on merge cannot be unwritten once ' +
    'the branch merges, and nothing here can strip the line without rewriting the ' +
    'artefact a person is reviewing (ADR-0009)',
  'self-gating':
    'whether this patch edits the file that decides how it is judged. It passes and says ' +
    'so on the timeline, which is the point — an announcement that fires only on the ' +
    'suspicious cases is one nobody has calibrated',
  tests:
    'the project\'s own suite. It belongs to the project rather than to this worker, and a ' +
    'worker able to switch it off in its own stanza is a worker that can publish ' +
    'unverified code by editing four words. A project that genuinely wants no test gate ' +
    'declares no `tests.command` — and then admission refuses to dispatch modifiers at all',
  'project-image':
    'the alternate gate for a `bootstrap: project-image` worker: the host builds the ' +
    '.ogun/Dockerfile this patch proposes and runs the patch\'s own test command inside ' +
    'the image it just built. Strictly stronger than the ordinary gate, and it refuses ' +
    'any patch that is not a containerisation (ADR-0016)',
  schema: 'the output document parses and carries the fields its kind of worker must emit',
  grounded: 'every file and line a finding cites exists in the tree it was read from',
}

/**
 * The two patch lenses every modifier is held to, in the order they run.
 *
 * Before the test gate on purpose: they cost microseconds against a suite that costs
 * minutes, so a patch carrying `Closes #14` never spends the budget proving code that is
 * unpublishable whatever the suite says.
 */
export const MANDATORY_MODIFIER_LENSES = ['commit-message', 'self-gating'] as const

/** The suite lens, and the one that replaces it for a bootstrap worker. */
export const TESTS_LENS_NAME = 'tests'
export const PROJECT_IMAGE_LENS_NAME = 'project-image'

/**
 * What grades a worker's *output document* when it has not said otherwise.
 *
 * Only for workers that produce one. A standing rubric of schema-and-citations grades a
 * findings document; a modifier produces a diff, so its default set is empty and
 * `lensProfile: none` has nothing to drop.
 */
export const DEFAULT_OUTPUT_LENSES = ['schema', 'grounded'] as const

export type GateLens = {
  name: string
  method: 'tool' | 'agent'
  /** `mandatory` cannot be removed by this worker; the others can. */
  origin: 'mandatory' | 'default' | 'declared'
  /** Present for a mandatory lens, and for a default this worker has switched off. */
  why?: string
  /** A default named in `skipDefaultLenses`, or dropped by `lensProfile: none`. */
  skipped?: 'skipDefaultLenses' | 'lensProfile'
  /** An agent lens's own model, when it names one. */
  model?: string
}

export type GateDescription = {
  lenses: GateLens[]
  /** True when nothing at all grades this worker — the "no verify gate" case. */
  ungated: boolean
}

/**
 * The gate for one worker, mandatory lenses first, skipped defaults included and marked.
 *
 * Skipped lenses are kept in the list rather than filtered out because the interesting
 * question on this surface is not "what runs" but "what did this worker opt out of" — a
 * list that silently omits `grounded` reads identically whether the worker switched it off
 * or the build never had it.
 */
export function describeVerifyGate(input: {
  permissions: 'observer' | 'reviewer' | 'modifier'
  verify?: VerifyConfig | undefined
  /** A `bootstrap: project-image` worker swaps `project-image` in for `tests`. */
  bootstrap?: string | undefined
}): GateDescription {
  const lenses: GateLens[] = []

  if (input.permissions === 'modifier') {
    for (const name of MANDATORY_MODIFIER_LENSES) {
      lenses.push({ name, method: 'tool', origin: 'mandatory', why: LENS_REASONS[name] ?? '' })
    }
    const suite = input.bootstrap ? PROJECT_IMAGE_LENS_NAME : TESTS_LENS_NAME
    lenses.push({ name: suite, method: 'tool', origin: 'mandatory', why: LENS_REASONS[suite] ?? '' })
  }

  const profileNone = input.verify?.lensProfile === 'none'
  const skipped = new Set(input.verify?.skipDefaultLenses ?? [])
  // A modifier has no default output lenses — its own output is a diff, and the suite
  // above is not a default.
  const defaults = input.permissions === 'modifier' ? [] : DEFAULT_OUTPUT_LENSES
  for (const name of defaults) {
    const reason = profileNone ? 'lensProfile' : skipped.has(name) ? 'skipDefaultLenses' : undefined
    lenses.push({
      name,
      method: 'tool',
      origin: 'default',
      ...(reason ? { skipped: reason } : {}),
      why: LENS_REASONS[name] ?? '',
    })
  }

  for (const lens of input.verify?.expectations ?? []) {
    lenses.push({
      name: lens.name,
      method: lens.method,
      origin: 'declared',
      ...(lens.model ? { model: lens.model } : {}),
    })
  }

  return { lenses, ungated: lenses.every((l) => l.skipped !== undefined) }
}

/**
 * The standing rules, independent of any one worker — what a form needs to describe a
 * gate it is still being typed.
 *
 * Sent to the browser rather than reimplemented there. `apps/web` deliberately does not
 * depend on `@ogun/core` (see `ui.tsx`), and the one thing it wants from this module is
 * which lenses a permission profile cannot remove and the sentence saying why. A second
 * copy of that in a React file is a copy that will still say `tests` is optional long
 * after somebody has changed their mind, so the policy travels as data and the form only
 * composes it with the expectations the person is typing.
 */
export function gatePolicy(): {
  mandatory: Record<'observer' | 'reviewer' | 'modifier', Array<{ name: string; why: string }>>
  defaults: Array<{ name: string; why: string }>
  /** What a `bootstrap: project-image` worker gets instead of the suite lens. */
  bootstrapSwap: { from: string; to: string; why: string }
} {
  const described = (permissions: 'observer' | 'reviewer' | 'modifier') =>
    describeVerifyGate({ permissions })
      .lenses.filter((l) => l.origin === 'mandatory')
      .map((l) => ({ name: l.name, why: l.why ?? '' }))
  return {
    mandatory: {
      observer: described('observer'),
      reviewer: described('reviewer'),
      modifier: described('modifier'),
    },
    defaults: DEFAULT_OUTPUT_LENSES.map((name) => ({ name, why: LENS_REASONS[name] ?? '' })),
    bootstrapSwap: {
      from: TESTS_LENS_NAME,
      to: PROJECT_IMAGE_LENS_NAME,
      why: LENS_REASONS[PROJECT_IMAGE_LENS_NAME] ?? '',
    },
  }
}

/** The lenses that will actually run, in order — what `resolveLenses` should produce. */
export const effectiveLenses = (description: GateDescription): Lens[] =>
  description.lenses
    .filter((l) => l.skipped === undefined)
    .map((l) => ({ name: l.name, method: l.method, ...(l.model ? { model: l.model } : {}) }))
