import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { DEFAULT_MODELS, MODEL_ENV } from '@ogun/core'
import { reviewerCoincidenceNote, reviewerModel } from '../src/pipeline.ts'
import { modelFallbacks, resolveModel } from '../src/runtimes/index.ts'

/**
 * The runner is the only thing that resolves a model, so this is where the resolution is
 * asserted. Core holds the catalogue; nothing on the control plane calls these.
 *
 * `pin` reads the environment rather than a literal, because these tests run in whatever
 * environment the suite is run in and an `OGUN_CLAUDE_MODEL` exported in somebody's shell
 * would otherwise fail the suite for a reason that has nothing to do with the code. What
 * is asserted is the mapping.
 */
const pin = (runtime: 'claude' | 'codex'): string =>
  process.env[MODEL_ENV[runtime] as string] ?? (DEFAULT_MODELS[runtime] as string)

test("a worker that names a model gets that model, whatever it looks like", () => {
  assert.equal(resolveModel('claude', 'claude-opus-5-5'), 'claude-opus-5-5')
  assert.equal(resolveModel('claude', 'opus'), 'opus', 'an alias is a model name too')
  assert.equal(
    resolveModel('claude', 'something-unreleased'),
    'something-unreleased',
    'a name this build has not heard of is sent, not swallowed',
  )
})

/**
 * The regression this replaced: `resolveModel` used to read `model.includes('-')` as the
 * test for "is this a model id", so `model: opus` — no hyphen, not a role — resolved to
 * *no model at all*. A run asked for a specific model used the harness's default and
 * reported the name somebody typed as though it had been honoured.
 */
test('a model name without a hyphen is a model name, not a silent fallback', () => {
  assert.equal(resolveModel('claude', 'opus'), 'opus')
  assert.notEqual(resolveModel('claude', 'opus'), undefined)
})

test('a worker that names nothing takes the runtime default', () => {
  assert.equal(resolveModel('claude'), pin('claude'))
  assert.equal(resolveModel('claude', ''), pin('claude'), 'empty reads as unsaid')
})

test('an unknown runtime resolves to nothing rather than to a guess', () => {
  assert.equal(resolveModel('nope', ''), undefined)
  assert.equal(resolveModel('nope'), undefined)
})

/**
 * The roles are gone, so these two words are now ordinary model names and are sent as
 * typed. That is the honest behaviour — the alternative is a string that silently means
 * something it no longer means — and it is why the configs in the field are rewritten in
 * the same change rather than left to resolve by luck.
 */
test('the old role names are no longer special', () => {
  assert.equal(resolveModel('claude', 'reviewer'), 'reviewer')
  assert.equal(resolveModel('claude', 'worker'), 'worker')
})

/** What `--fallback-model` carries: the chain minus the model already in `-m`. */
test('the fallback list excludes the model being tried first', () => {
  const chain = modelFallbacks('claude', 'claude-opus-5-5')
  assert.ok(!chain.includes('claude-opus-5-5'), 'sending -m twice is not a fallback')
  assert.ok(chain.length > 0, 'and there is somewhere to fall to')
})

test('a runtime with nothing to fall back to sends no list at all', () => {
  assert.deepEqual(modelFallbacks('codex', 'gpt-5.6-sol'), [])
})

test('a worker with no model still has a chain, built from the default', () => {
  const chain = modelFallbacks('claude')
  assert.ok(!chain.includes(pin('claude')), 'the default is what -m carries, not a fallback')
})

/**
 * The reviewer is a separate question from the worker's model, and used to be answered by
 * the `reviewer` role. With roles gone, an undeclared reviewer takes the runtime default —
 * the same answer, reached without a word that also names a permission profile.
 */
test('an undeclared reviewer takes the runtime default and says it was not declared', () => {
  const chosen = reviewerModel({ runtime: 'claude' }, 'claude-sonnet-5-5')
  assert.equal(chosen.model, pin('claude'))
  assert.equal(chosen.source, 'default')
  assert.equal(chosen.sameAsWorker, false)
})

test('a declared reviewer model wins, and is reported as declared', () => {
  const chosen = reviewerModel(
    { runtime: 'claude', verify: { reviewer: { model: 'claude-opus-5-5' } } },
    'claude-sonnet-5-5',
  )
  assert.equal(chosen.model, 'claude-opus-5-5')
  assert.equal(chosen.source, 'declared')
  assert.equal(chosen.sameAsWorker, false)
})

/**
 * A second opinion from the same model is worth having and worth knowing about. The
 * failure this guards is believing two houses read the patch when one did — which is the
 * unavoidable state of every codex modifier, since the account serves one model.
 */
test('a reviewer that is the worker model says so', () => {
  const chosen = reviewerModel(
    { runtime: 'claude', verify: { reviewer: { model: 'opus' } } },
    'opus',
  )
  assert.equal(chosen.sameAsWorker, true)
  assert.equal(chosen.overlap, 'exact')
})

/**
 * The case the warning was written for and did not catch.
 *
 * `opus` and `claude-opus-5-5` are one model under two names — the alias means "newest of
 * that family" — so this worker's patch is graded by its own author. The comparison was
 * `===`, which read two different strings as two different models and stayed silent in
 * precisely the arrangement §4.7's second half exists to object to.
 */
test('a reviewer alias against a pinned worker of its family warns, and says it inferred it', () => {
  const chosen = reviewerModel(
    { runtime: 'claude', verify: { reviewer: { model: 'opus' } } },
    'claude-opus-5-5',
  )
  assert.equal(chosen.sameAsWorker, true, 'one model doing both jobs is the thing to report')
  assert.equal(chosen.overlap, 'probable', 'and it is an inference, not a reading')

  const note = reviewerCoincidenceNote(chosen, 'claude-opus-5-5')
  assert.ok(note)
  assert.match(note, /probably one model/, 'the note hedges, because the build cannot resolve it')
  assert.match(note, /opus/)
  assert.match(note, /claude-opus-5-5/, 'and names both halves so a reader can settle it')
  assert.match(note, /decided on the machine running the harness/, 'and says who does resolve it')
  assert.match(note, /verify\.reviewer\.model/, 'a declared reviewer is still named as declared')
})

/**
 * The half that must not get louder. A `claude-opus-5-5` worker reviewed by the cheaper
 * `claude-opus-5` is two models and a sensible thing to configure; a same-family rule
 * would warn on it, and a warning that fires on a correct setup is one nobody reads twice.
 */
test('two pinned models of one family are two reviewers and are not warned about', () => {
  const chosen = reviewerModel(
    { runtime: 'claude', verify: { reviewer: { model: 'claude-opus-5' } } },
    'claude-opus-5-5',
  )
  assert.equal(chosen.sameAsWorker, false)
  assert.equal(chosen.overlap, 'none')
  assert.equal(reviewerCoincidenceNote(chosen, 'claude-opus-5-5'), undefined, 'nothing to say')
})

test('two families are never a coincidence, however they are spelled', () => {
  for (const [reviewer, worker] of [
    ['opus', 'sonnet'],
    ['opus', 'claude-sonnet-5-5'],
    ['claude-haiku-5-5', 'claude-opus-5-5'],
  ] as const) {
    const chosen = reviewerModel(
      { runtime: 'claude', verify: { reviewer: { model: reviewer } } },
      worker,
    )
    assert.equal(chosen.sameAsWorker, false, `${reviewer} vs ${worker}`)
    assert.equal(reviewerCoincidenceNote(chosen, worker), undefined)
  }
})

/**
 * The exact note still asserts, because there is nothing inferred about it: two identical
 * names are one model, and this is every codex modifier by account constraint.
 */
test('the certain case states a fact rather than hedging', () => {
  // The reviewer written out rather than resolved, so the sentence under test does not
  // depend on this machine's `OGUN_CODEX_MODEL` — codex's one model for both jobs is the
  // configuration being described, not the configuration the suite happens to run in.
  const note = reviewerCoincidenceNote(
    { model: 'gpt-5.6-sol', source: 'default', overlap: 'exact' },
    'gpt-5.6-sol',
  )
  assert.ok(note)
  assert.match(note, /both resolve to/)
  assert.doesNotMatch(note, /probably/, 'a certain coincidence must not sound like a guess')
  assert.doesNotMatch(note, /verify\.reviewer\.model/, 'nothing was declared here')
})

test('no model on either side is not a coincidence worth reporting', () => {
  const chosen = reviewerModel({ runtime: 'nope' }, undefined)
  assert.equal(chosen.model, undefined)
  assert.equal(chosen.sameAsWorker, false)
})
