import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { parse as parseYaml } from 'yaml'
import { projectConfigSchema } from '../src/config/project.ts'
import {
  DEFAULT_MODELS,
  EFFORT_LEVELS,
  fallbackChain,
  effortsFor,
  HIDDEN_MODELS,
  isEffortLevel,
  isModelAlias,
  knownModels,
  MODEL_ALIASES,
  MODEL_CATALOGUE,
  MODEL_ENV,
  mergeRuntimeModels,
  modelOverlap,
  modelRouter,
} from '../src/index.ts'

/**
 * What a worker runs on when it does not say, and how a machine changes that.
 *
 * This file used to be about roles — `worker` and `reviewer`, resolved through a
 * two-slot table. They are gone, and the reason is worth keeping: `reviewer` was also a
 * value of `permissions:`, so a config said the word twice, one field apart, meaning two
 * unrelated things.
 */

test('each runtime has one default and names the variable that changes it', () => {
  const pins = modelRouter({})
  assert.deepEqual(
    pins.map((p) => p.runtime).sort(),
    Object.keys(DEFAULT_MODELS).sort(),
    'one pin per runtime, no second slot',
  )
  for (const pin of pins) {
    assert.equal(pin.model, DEFAULT_MODELS[pin.runtime], 'the default, with nothing set')
    assert.equal(pin.source, 'default')
    assert.equal(pin.env, MODEL_ENV[pin.runtime], 'and the variable, whether or not it is set')
    assert.ok(pin.env.length > 0, 'a pin with no variable is a pin nobody can change')
  }
})

/**
 * An alias rather than a pinned id, which is the decision this asserts rather than the
 * particular word. A default of `claude-opus-5-5` would quietly become last year's model
 * the week a new one ships, and every worker that said nothing would go with it.
 */
test("the claude default is an alias, so a worker that says nothing tracks the family's newest", () => {
  assert.equal(DEFAULT_MODELS.claude, 'opus')
  assert.ok(
    !DEFAULT_MODELS.claude.includes('-'),
    'a hyphen here would mean a pinned version wearing the name of a default',
  )
})

test('an override is reported as an override, not folded into the defaults', () => {
  const pin = modelRouter({ [MODEL_ENV.claude as string]: 'claude-haiku-5-5' }).find(
    (p) => p.runtime === 'claude',
  )
  assert.equal(pin?.model, 'claude-haiku-5-5')
  assert.equal(pin?.source, 'env', 'a page that cannot tell these apart cannot be trusted')
})

/**
 * The empty string is a choice — "send no `-m` and let the account decide" — and it has
 * to survive being indistinguishable from unset at the shell.
 */
test('an empty override is a choice, not an absence', () => {
  const pin = modelRouter({ [MODEL_ENV.claude as string]: '' }).find((p) => p.runtime === 'claude')
  assert.equal(pin?.model, '')
  assert.equal(pin?.source, 'env')
})

test('a form is offered the catalogue, best first', () => {
  const offered = knownModels('claude', {})
  assert.deepEqual(offered, [...(MODEL_CATALOGUE.claude ?? [])])
  assert.equal(offered[0], 'opus', 'the alias leads, because it is the name that cannot go stale')
})

/**
 * The concession the old free-text box was making badly: a machine pinned to something
 * this build has never heard of is a machine where that model is the most relevant option
 * on the page. Leaving it out would be the "refuses to offer the model somebody is paying
 * for" failure, arrived at from the opposite direction.
 */
test('a pinned model this build does not know is offered first rather than hidden', () => {
  const offered = knownModels('claude', { [MODEL_ENV.claude as string]: 'claude-opus-6' })
  assert.equal(offered[0], 'claude-opus-6')
  assert.ok(offered.includes('opus'), 'and the catalogue is still there behind it')
})

test('a pinned model already in the catalogue is not listed twice', () => {
  const offered = knownModels('claude', { [MODEL_ENV.claude as string]: 'sonnet' })
  assert.equal(offered.filter((m) => m === 'sonnet').length, 1)
})

/**
 * The fallback chain, which is the whole reason a catalogue is survivable. `claude
 * --fallback-model` takes it comma-separated "in order", so being on the list is not what
 * makes a model usable — being reachable through it is.
 */
test('a chain falls to its own family before anything else', () => {
  const chain = fallbackChain('claude', 'claude-opus-5-5', {})
  assert.equal(chain[0], 'claude-opus-5-5', 'what was asked for is always tried first')
  const opusIdx = chain.indexOf('claude-opus-5')
  const sonnetIdx = chain.findIndex((m) => m.includes('sonnet'))
  assert.ok(opusIdx > 0, 'the same family is in the chain')
  assert.ok(
    sonnetIdx === -1 || opusIdx < sonnetIdx,
    'a cheaper model of the same family is a smaller surprise than a different family',
  )
})

test('a model this build has never heard of still leads its own chain', () => {
  const chain = fallbackChain('claude', 'claude-opus-7-9', {})
  assert.equal(chain[0], 'claude-opus-7-9')
  assert.ok(chain.length > 1, 'a list this build is out of date for is what the chain is for')
  assert.ok(chain.includes('opus'), 'and it falls to its family')
})

test('a name with no family in it falls straight to the default', () => {
  const chain = fallbackChain('claude', 'some-other-model', {})
  assert.deepEqual(chain, ['some-other-model', DEFAULT_MODELS.claude])
})

test('a chain never repeats a model', () => {
  const chain = fallbackChain('claude', 'opus', {})
  assert.equal(new Set(chain).size, chain.length)
})

/**
 * Codex has one model because the account has one, not because this list is short — and
 * it has no `--fallback-model` either, so the chain is correctly almost empty.
 */
test('codex has nothing to fall back to, and says so by being short', () => {
  assert.deepEqual(fallbackChain('codex', 'gpt-5.6-sol', {}), ['gpt-5.6-sol'])
})

/**
 * Whether two names are one model — the question the reviewer/worker check asks, and the
 * one it used to answer with `===`.
 *
 * The bug this fixes: a modifier pinned to `claude-opus-5-5` reviewed by `opus` is one
 * model grading its own patch, and string equality called it two and said nothing. §4.7
 * calls that "the cheap half of a second opinion and the wrong half", so the silent case
 * was the case the check exists for.
 */
test('an alias and a pinned id of its family are probably one model, in both orders', () => {
  assert.equal(modelOverlap('opus', 'claude-opus-5-5'), 'probable')
  assert.equal(modelOverlap('claude-opus-5-5', 'opus'), 'probable')
  assert.equal(modelOverlap('sonnet', 'claude-sonnet-5'), 'probable')
  // A pinned id this build predates still resolves to its family, so a catalogue going
  // stale does not silence the warning.
  assert.equal(modelOverlap('opus', 'claude-opus-9-9'), 'probable')
})

test('the same name twice is the certain case, and is reported as certain', () => {
  assert.equal(modelOverlap('opus', 'opus'), 'exact')
  assert.equal(modelOverlap('claude-opus-5-5', 'claude-opus-5-5'), 'exact')
  // Codex has no aliases, so its only coincidence is the exact one — which is every
  // codex modifier, since the account serves one model for both jobs.
  assert.equal(modelOverlap('gpt-5.6-sol', 'gpt-5.6-sol'), 'exact')
})

/**
 * The other half of the job, and the half worth guarding hardest. A warning that fires on
 * a configuration somebody chose on purpose is one everybody filters, and then the true
 * one arrives in a channel nobody reads.
 */
test('two models that are genuinely two models do not coincide', () => {
  assert.equal(modelOverlap('opus', 'sonnet'), 'none')
  assert.equal(modelOverlap('claude-opus-5-5', 'claude-sonnet-5-5'), 'none')
  assert.equal(modelOverlap('opus', 'claude-haiku-5-5'), 'none')
  assert.equal(modelOverlap('gpt-5.6-sol', 'gpt-5.6-luna'), 'none')
})

/**
 * Two *pinned* ids of one family are two models. A plain "same family" rule would have
 * warned here, and reviewing a `claude-opus-5-5` worker with the cheaper `claude-opus-5`
 * is the single most sensible thing anybody sets in that field.
 */
test('two pinned ids of one family are two models, not one under two names', () => {
  assert.equal(modelOverlap('claude-opus-5-5', 'claude-opus-5'), 'none')
  assert.equal(modelOverlap('claude-sonnet-5-5', 'claude-sonnet-5'), 'none')
})

test('a name nothing is set to is no claim about two models', () => {
  assert.equal(modelOverlap(undefined, 'opus'), 'none')
  assert.equal(modelOverlap('opus', undefined), 'none')
  assert.equal(modelOverlap(undefined, undefined), 'none')
  // The empty string is "this host sends no -m at all", which names no model either.
  assert.equal(modelOverlap('', ''), 'none')
})

/**
 * The aliases are the families, which is a fact about `claude --model` rather than a
 * coincidence — and `modelOverlap` leans on it, so it is asserted rather than assumed.
 */
test('every alias is a bare family word, and every bare catalogue entry is an alias', () => {
  for (const alias of MODEL_ALIASES) {
    assert.ok(isModelAlias(alias))
    assert.ok(!alias.includes('-'), `${alias} with a hyphen would be a pinned id`)
  }
  for (const m of MODEL_CATALOGUE.claude ?? []) {
    assert.equal(isModelAlias(m), !m.includes('-'), `${m} is classified by its spelling`)
  }
  assert.ok(!isModelAlias('claude-opus-5-5'), 'a pinned id is an exact name, not a question')
})

/**
 * The union used for the schema enum. Claude's five were read off `claude --help` of
 * 2.1.332; codex's six come from the account's own compatibility table. A word outside
 * this set is not an effort level at all; a word inside it may still be wrong for a
 * given model, which is `effortsFor`.
 */
test('the effort vocabulary is the union of both runtimes', () => {
  assert.deepEqual([...EFFORT_LEVELS], ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
  assert.ok(isEffortLevel('ultra'), 'codex has a sixth that claude does not')
  assert.ok(isEffortLevel('xhigh'))
  assert.ok(!isEffortLevel('highest'), 'a near-miss is refused rather than passed through')
  assert.ok(!isEffortLevel(''), 'absent is expressed by omitting the field, not by empty')
})

/**
 * Effort is not one vocabulary, and the shape of the exception is the part worth
 * asserting: `ultra` exists on codex, not on claude, and not on three of codex's own
 * five models. Taken from the account's own compatibility table, not inferred.
 */
test('ultra is codex-only, and not on every codex model', () => {
  assert.ok(effortsFor('codex', 'gpt-5.6-sol').includes('ultra'))
  assert.ok(effortsFor('codex', 'gpt-5.6-terra').includes('ultra'))
  for (const m of ['gpt-5.6-luna', 'gpt-reserve', 'codex-auto-review']) {
    assert.ok(!effortsFor('codex', m).includes('ultra'), `${m} stops at max`)
  }
  for (const m of ['opus', 'sonnet', 'claude-opus-5-5']) {
    assert.ok(!effortsFor('claude', m).includes('ultra'), 'claude --effort has five words')
  }
})

test('every model accepts the common five', () => {
  for (const [runtime, models] of Object.entries(MODEL_CATALOGUE)) {
    for (const m of models) {
      const allowed = effortsFor(runtime, m)
      for (const level of ['low', 'medium', 'high', 'xhigh', 'max']) {
        assert.ok(allowed.includes(level), `${runtime}:${m} takes ${level}`)
      }
    }
  }
})

/**
 * The conservative default, which matters because of how codex fails: it accepts any
 * value for `model_reasoning_effort` and ignores what it does not recognise, so offering
 * `ultra` to a model that cannot take it produces a worker reporting an effort it never
 * applied rather than an error anybody sees.
 */
test('a model this build has not heard of is not offered ultra', () => {
  assert.ok(!effortsFor('codex', 'gpt-7-unreleased').includes('ultra'))
  assert.ok(!effortsFor('codex', undefined).includes('ultra'))
  assert.ok(!effortsFor('some-other-runtime', 'whatever').includes('ultra'))
})

test('codex offers five models, including the two it hides from its own picker', () => {
  assert.equal(MODEL_CATALOGUE.codex?.length, 5)
  for (const m of HIDDEN_MODELS) {
    assert.ok(MODEL_CATALOGUE.codex?.includes(m), `${m} is listed even though codex hides it`)
  }
})

/**
 * `services:` on a worker, which is a field rather than a derivation because the two
 * questions came apart — "does this worker edit the repository" and "does it need the
 * app running" were the same answer for every worker that existed when the derivation
 * was written, and they are not the same question.
 *
 * Asserted here rather than left to the runner because the interesting half is what the
 * *schema* refuses: an opt-in that cannot be met. `services.start` is baked into the
 * project's image and only a modifier runs there, so `services: true` on a reviewer is
 * not a preference awaiting support — it is a request for a script that is not in the
 * container, and the honest moment to say so is while somebody is editing the file.
 */
test('a worker with no stack in its image cannot opt into one', () => {
  const parse_ = (body: string) =>
    projectConfigSchema.safeParse(
      parseYaml(`project: { name: t, defaultBranch: main }\nworkers: { w: { ${body} } }`),
    )

  assert.ok(parse_('skill: s, permissions: modifier, services: true').success)
  assert.ok(!parse_('skill: s, permissions: reviewer, services: true').success)
  assert.ok(!parse_('skill: s, permissions: observer, services: true').success)

  // Off is accepted from anybody: turning off something that was never going to happen
  // is harmless, and it reads as intent to the next person.
  for (const p of ['modifier', 'reviewer', 'observer']) {
    assert.ok(parse_(`skill: s, permissions: ${p}, services: false`).success, `${p} may say no`)
  }

  // A bootstrap worker builds the image that would hold the stack.
  assert.ok(
    !parse_(
      'skill: containerise-a-project, permissions: modifier, bootstrap: project-image, services: true',
    ).success,
  )
})

/**
 * The third state. Null is not false: it means "nobody has said", which is what every
 * worker written before this field means, and collapsing it into either answer would
 * change behaviour for all of them.
 */
test('saying nothing about services stays distinguishable from saying no', () => {
  const said = projectConfigSchema.parse(
    parseYaml('project: { name: t, defaultBranch: main }\nworkers: { w: { skill: s, services: false } }'),
  )
  const unsaid = projectConfigSchema.parse(
    parseYaml('project: { name: t, defaultBranch: main }\nworkers: { w: { skill: s } }'),
  )
  assert.equal(said.workers.w?.services, false)
  assert.equal(unsaid.workers.w?.services, undefined)
})

/**
 * Merging what each machine reported about itself.
 *
 * This exists because the catalogue was being resolved on the control plane, which
 * cannot see a runner's CLI version or its account — the same mistake
 * `runners.credentials` was created to stop, made again from the other end.
 */
const report = (runner: string, codexModels: Array<{ id: string; efforts: string[] }>) => ({
  runner,
  models: {
    claude: { probed: false, models: [{ id: 'opus', efforts: ['low', 'max'] }] },
    codex: { probed: true, models: codexModels },
  },
})

test('a model one runner has is offered, with which runners have it', () => {
  const merged = mergeRuntimeModels([
    report('alpha', [{ id: 'gpt-5.6-sol', efforts: ['low', 'ultra'] }]),
    report('beta', [{ id: 'gpt-5.6-luna', efforts: ['low'] }]),
  ])
  const sol = merged.codex?.find((m) => m.id === 'gpt-5.6-sol')
  const luna = merged.codex?.find((m) => m.id === 'gpt-5.6-luna')
  assert.deepEqual(sol?.runners, ['alpha'])
  assert.deepEqual(luna?.runners, ['beta'])
  // A union, not an intersection: hiding a model one machine serves perfectly well would
  // be offering less and explaining nothing. `labels:` is how a job reaches that machine.
  assert.equal(merged.codex?.length, 2)
})

/**
 * Where two machines disagree about a model's efforts, the agreed set wins. The
 * conservative direction, because of how the two runtimes fail: an effort sent to a
 * machine that cannot take it is refused by claude and *silently ignored* by codex.
 */
test('two runners with the same model agree on the efforts they share', () => {
  const merged = mergeRuntimeModels([
    report('alpha', [{ id: 'gpt-5.6-sol', efforts: ['low', 'medium', 'ultra'] }]),
    report('beta', [{ id: 'gpt-5.6-sol', efforts: ['low', 'medium'] }]),
  ])
  const sol = merged.codex?.find((m) => m.id === 'gpt-5.6-sol')
  assert.deepEqual([...(sol?.efforts ?? [])], ['low', 'medium'])
  assert.deepEqual(sol?.runners, ['alpha', 'beta'])
})

test('probed is only true when every runner offering it was actually asked', () => {
  const unprobed = {
    runner: 'gamma',
    models: {
      claude: { probed: false, models: [] },
      codex: { probed: false, models: [{ id: 'gpt-5.6-sol', efforts: ['low'] }] },
    },
  }
  const merged = mergeRuntimeModels([report('alpha', [{ id: 'gpt-5.6-sol', efforts: ['low'] }]), unprobed])
  assert.equal(merged.codex?.find((m) => m.id === 'gpt-5.6-sol')?.probed, false)
})

/**
 * A fresh install with nothing connected still gets a usable form. An empty fleet must
 * not produce an empty dropdown: "no runner has told us" and "there are no models" are
 * different facts and only one of them is ever true.
 */
test('no reports falls back to the build catalogue, marked unprobed', () => {
  const merged = mergeRuntimeModels([])
  assert.ok((merged.claude?.length ?? 0) > 0)
  assert.ok((merged.codex?.length ?? 0) > 0)
  for (const m of merged.codex ?? []) {
    assert.equal(m.probed, false, 'a compiled list must never claim to have been measured')
    assert.deepEqual(m.runners, [], 'and must not claim a machine offers it')
  }
})
