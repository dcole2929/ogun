import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  DEFAULT_MODELS,
  isModelRole,
  knownModels,
  modelRouter,
  MODEL_ROLES,
  MODEL_ROLE_ENV,
} from '@ogun/core'

/**
 * The router's table, now that it is config rather than a constant inside the runner.
 *
 * Every assertion here takes an explicit `env`, which is the reason the parameter exists:
 * a test that read `process.env` would pass or fail depending on whose shell ran it, and
 * the one thing this table has to be is legible from outside the process that holds it.
 */

test('a role resolves to its pin, and names the variable that changes it', () => {
  const pins = modelRouter({})
  const workerOnClaude = pins.find((p) => p.runtime === 'claude' && p.role === 'worker')
  assert.deepEqual(workerOnClaude, {
    runtime: 'claude',
    role: 'worker',
    model: 'claude-sonnet-5',
    source: 'default',
    env: 'OGUN_CLAUDE_WORKER_MODEL',
  })
})

test('every runtime and role in the table has a variable name of its own', () => {
  for (const [runtime, roles] of Object.entries(DEFAULT_MODELS)) {
    for (const role of MODEL_ROLES) {
      assert.ok(roles[role], `${runtime}.${role} has no default`)
      assert.ok(MODEL_ROLE_ENV[runtime]?.[role], `${runtime}.${role} has no variable name`)
    }
  }
})

test('an override is reported as an override, not folded into the defaults', () => {
  const pins = modelRouter({ OGUN_CLAUDE_WORKER_MODEL: 'claude-opus-5' })
  const pin = pins.find((p) => p.runtime === 'claude' && p.role === 'worker')
  assert.equal(pin?.model, 'claude-opus-5')
  // The split matters on the page that prints this: "somebody set this here" and "this is
  // what the build ships" send a reader to different places (principle 6).
  assert.equal(pin?.source, 'env')
})

/**
 * The documented escape hatch, which must survive being read as data.
 *
 * An empty variable means "send no `-m`" — the portable answer when a pin turns out to be
 * wrong on a new machine. It has to come back as `source: 'env'` with an empty model
 * rather than falling through to the default, because falling through is precisely the
 * behaviour somebody is trying to switch off.
 */
test('an empty override is a choice, not an absence', () => {
  const pin = modelRouter({ OGUN_CODEX_WORKER_MODEL: '' }).find(
    (p) => p.runtime === 'codex' && p.role === 'worker',
  )
  assert.equal(pin?.model, '')
  assert.equal(pin?.source, 'env')
})

test('the model names a form can offer are the pins, deduped and without the empty one', () => {
  // Both codex roles hold one model, because a ChatGPT account is offered exactly one.
  assert.deepEqual(knownModels('codex', {}), ['gpt-5.6-sol'])
  assert.deepEqual(knownModels('claude', {}), ['claude-sonnet-5', 'claude-opus-5'])
  assert.deepEqual(knownModels('claude', { OGUN_CLAUDE_REVIEWER_MODEL: '' }), ['claude-sonnet-5'])
  assert.deepEqual(knownModels('nothing-like-this', {}), [])
})

test('a role is a role and a model id is not', () => {
  assert.ok(isModelRole('worker'))
  assert.ok(isModelRole('reviewer'))
  assert.ok(!isModelRole('claude-opus-5'))
  // The one that used to be silently dropped: not a role, no hyphen, and a thing somebody
  // plainly meant as a model name.
  assert.ok(!isModelRole('opus'))
})
