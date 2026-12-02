import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { DEFAULT_MODELS } from '@ogun/core'
import { reviewerModel } from '../src/pipeline.ts'
import { resolveModel } from '../src/runtimes/index.ts'

/**
 * The runner is the only thing that resolves a model, so this is where the resolution is
 * asserted. Core holds the table; nothing on the control plane calls these.
 *
 * `DEFAULT_MODELS` rather than literals, because these tests run in whatever environment
 * the suite is run in and an `OGUN_CLAUDE_WORKER_MODEL` exported in somebody's shell would
 * otherwise fail the suite for a reason that has nothing to do with the code. What is
 * asserted is the *mapping*, which is the part that broke.
 */
const pin = (runtime: 'claude' | 'codex', role: 'worker' | 'reviewer'): string =>
  process.env[`OGUN_${runtime.toUpperCase()}_${role.toUpperCase()}_MODEL`] ??
  (DEFAULT_MODELS[runtime]?.[role] as string)

test('a role resolves through the router', () => {
  assert.equal(resolveModel('claude', 'worker'), pin('claude', 'worker') || undefined)
  assert.equal(resolveModel('claude', 'reviewer'), pin('claude', 'reviewer') || undefined)
  assert.equal(resolveModel('codex', 'worker'), pin('codex', 'worker') || undefined)
})

test('a concrete model id is sent verbatim', () => {
  assert.equal(resolveModel('claude', 'claude-opus-5'), 'claude-opus-5')
  assert.equal(resolveModel('codex', 'gpt-5.1-codex-max'), 'gpt-5.1-codex-max')
})

/**
 * The bug this replaced. `resolveModel` used to read `role.includes('-') ? role :
 * undefined`, so a hyphen decided whether a string was a model id — and `opus`, which is
 * plainly somebody naming a model, resolved to *no model at all*. The run then used the
 * harness's own account default while reporting the name that had been typed.
 */
test('a model name without a hyphen is a model name, not a silent fallback', () => {
  assert.equal(resolveModel('claude', 'opus'), 'opus')
})

test('the empty string is the documented way to send no model', () => {
  assert.equal(resolveModel('claude', ''), undefined)
  assert.equal(resolveModel('codex', ''), undefined)
})

test('a role on a runtime that has none resolves to nothing rather than to the role', () => {
  assert.equal(resolveModel('nothing-like-this', 'worker'), undefined)
})

/**
 * The §4.7 constraint, as an assertion rather than a comment: the reviewer must never
 * default to the model that wrote the patch.
 */
test('the reviewer defaults to the reviewer role, never to the worker model', () => {
  const chosen = reviewerModel({ runtime: 'claude' }, 'claude-sonnet-5')
  assert.equal(chosen.model, pin('claude', 'reviewer') || undefined)
  assert.equal(chosen.source, 'role')
  assert.notEqual(chosen.model, 'claude-sonnet-5')
})

test('a declared reviewer model wins, and is reported as declared', () => {
  const chosen = reviewerModel(
    { runtime: 'claude', verify: { reviewer: { model: 'claude-sonnet-5' } } },
    'claude-opus-5',
  )
  assert.equal(chosen.model, 'claude-sonnet-5')
  assert.equal(chosen.source, 'declared')
  assert.equal(chosen.sameAsWorker, false)
})

/**
 * A declared reviewer model may be a role too — the two vocabularies are the same one, so
 * `reviewer: {model: worker}` is a legal and cheap thing to ask for and must not be sent
 * to the API as the literal string "worker".
 */
test('a declared reviewer may name a role', () => {
  const chosen = reviewerModel({ runtime: 'claude', verify: { reviewer: { model: 'worker' } } }, undefined)
  assert.equal(chosen.model, pin('claude', 'worker') || undefined)
  assert.equal(chosen.source, 'declared')
})

/**
 * Coincidence is reported, not refused. It cannot be refused: a ChatGPT account is offered
 * one model, so both codex roles hold it and every codex modifier is in this state by
 * construction. Refusing would be a gate nobody can pass; reporting is what puts the
 * sentence on the run's timeline.
 */
test('a reviewer that is the worker model says so', () => {
  const codex = reviewerModel({ runtime: 'codex' }, pin('codex', 'worker'))
  assert.equal(codex.sameAsWorker, pin('codex', 'worker') !== '')

  const declared = reviewerModel(
    { runtime: 'claude', verify: { reviewer: { model: 'claude-opus-5' } } },
    'claude-opus-5',
  )
  assert.equal(declared.sameAsWorker, true)
  assert.equal(declared.source, 'declared')
})

/**
 * Two absent pins are not a claim about two models, so there is nothing to report.
 *
 * `undefined === undefined` is true, which is exactly the trap: without the guard in
 * `reviewerModel` a worker and a reviewer that both let the harness choose would be
 * reported as the same model, and a note about a one-model review would land on a run
 * where nobody pinned anything.
 */
test('no model on either side is not a coincidence', () => {
  const neither = reviewerModel({ runtime: 'nothing-like-this' }, undefined)
  assert.equal(neither.model, undefined)
  assert.equal(neither.sameAsWorker, false)
})
