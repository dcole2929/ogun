import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  describeVerifyGate,
  effectiveLenses,
  gatePolicy,
  verifySchema,
  workerSchema,
} from '@ogun/core'

/**
 * The gate as a *description*, which is what the UI renders.
 *
 * `resolveLenses` in `packages/runner/src/verify.ts` is still the copy that decides, and
 * the header of `verify-gate.ts` says so. These assertions pin the description to the
 * documented sets, so a change to one of them that forgets the other is a red suite
 * rather than a page that lies about which lenses a worker cannot remove.
 */

const names = (input: Parameters<typeof describeVerifyGate>[0]): string[] =>
  describeVerifyGate(input).lenses.map((l) => l.name)

test('a modifier is held to three lenses whatever its verify block says', () => {
  assert.deepEqual(names({ permissions: 'modifier' }), [
    'commit-message',
    'self-gating',
    'tests',
  ])
  // The point of the panel: switching off the standing rubric does not touch these.
  assert.deepEqual(
    names({ permissions: 'modifier', verify: verifySchema.parse({ lensProfile: 'none' }) }),
    ['commit-message', 'self-gating', 'tests'],
  )
})

test('every mandatory lens carries the sentence saying why it cannot be removed', () => {
  for (const lens of describeVerifyGate({ permissions: 'modifier' }).lenses) {
    assert.equal(lens.origin, 'mandatory')
    assert.ok((lens.why ?? '').length > 40, `${lens.name} has no reason worth reading`)
  }
})

test('a bootstrap worker is graded on the image it proposes instead of the suite', () => {
  assert.deepEqual(names({ permissions: 'modifier', bootstrap: 'project-image' }), [
    'commit-message',
    'self-gating',
    'project-image',
  ])
})

test('a worker that produces a document gets the standing rubric', () => {
  assert.deepEqual(names({ permissions: 'reviewer' }), ['schema', 'grounded'])
  assert.deepEqual(names({ permissions: 'observer' }), ['schema', 'grounded'])
})

/**
 * A dropped default stays in the description, marked. The list is read to answer "what did
 * this worker opt out of", and an omission answers nothing.
 */
test('a skipped default is reported as skipped rather than removed', () => {
  const gate = describeVerifyGate({
    permissions: 'reviewer',
    verify: verifySchema.parse({ skipDefaultLenses: ['grounded'] }),
  })
  assert.deepEqual(
    gate.lenses.map((l) => [l.name, l.skipped ?? null]),
    [
      ['schema', null],
      ['grounded', 'skipDefaultLenses'],
    ],
  )
  assert.deepEqual(effectiveLenses(gate).map((l) => l.name), ['schema'])
  assert.equal(gate.ungated, false)
})

/**
 * `lensProfile: none` on a worker that produces no patch is the owner's "some of these
 * workers don't need a verify gate", and it already did that before this change — the
 * point of asserting it is that `ungated` is the word the UI uses to say so out loud.
 */
test('a non-modifier with no rubric and nothing declared has no gate at all', () => {
  const gate = describeVerifyGate({
    permissions: 'observer',
    verify: verifySchema.parse({ lensProfile: 'none' }),
  })
  assert.equal(gate.ungated, true)
  assert.deepEqual(effectiveLenses(gate), [])
})

test('a declared lens is described with its method and its own model', () => {
  const gate = describeVerifyGate({
    permissions: 'observer',
    verify: verifySchema.parse({
      lensProfile: 'none',
      expectations: [{ name: 'verdict', method: 'tool' }, { name: 'style', method: 'agent', model: 'claude-opus-5' }],
    }),
  })
  assert.deepEqual(
    gate.lenses.filter((l) => l.origin === 'declared').map((l) => [l.name, l.method, l.model ?? null]),
    [
      ['verdict', 'tool', null],
      ['style', 'agent', 'claude-opus-5'],
    ],
  )
  // Declared lenses are not defaults, so the rubric being off does not make the gate empty.
  assert.equal(gate.ungated, false)
})

test('the policy a form is sent agrees with the per-worker description', () => {
  const policy = gatePolicy()
  assert.deepEqual(
    policy.mandatory.modifier.map((l) => l.name),
    names({ permissions: 'modifier' }),
  )
  assert.deepEqual(policy.mandatory.observer, [])
  assert.deepEqual(policy.mandatory.reviewer, [])
  assert.deepEqual(policy.defaults.map((l) => l.name), ['schema', 'grounded'])
  assert.equal(policy.bootstrapSwap.from, 'tests')
  assert.equal(policy.bootstrapSwap.to, 'project-image')
})

/**
 * The reviewer block: a model is accepted, a different harness is refused where it is
 * written, and the refusal names the model field that does work.
 */
test('a worker may choose the model that reviews its diff', () => {
  const worker = workerSchema.parse({
    skill: 'make-a-change',
    permissions: 'modifier',
    model: 'claude-opus-5',
    verify: { expectations: [{ name: 'review', method: 'agent' }], reviewer: { model: 'claude-sonnet-5' } },
  })
  assert.equal(worker.verify?.reviewer?.model, 'claude-sonnet-5')
})

test('a reviewer on the same harness, written out longhand, is fine', () => {
  const worker = workerSchema.parse({
    skill: 'make-a-change',
    runtime: 'codex',
    permissions: 'modifier',
    verify: { reviewer: { runtime: 'codex', model: 'gpt-5.6-sol' } },
  })
  assert.equal(worker.verify?.reviewer?.runtime, 'codex')
})

test('a reviewer on a different harness is refused, with the reasons', () => {
  const result = workerSchema.safeParse({
    skill: 'make-a-change',
    runtime: 'claude',
    permissions: 'modifier',
    verify: { reviewer: { runtime: 'codex', model: 'gpt-5.6-sol' } },
  })
  assert.equal(result.success, false)
  const message = result.error?.issues.map((i) => i.message).join('\n') ?? ''
  // The three facts a person needs: that it is refused, why it cannot work, and what does.
  assert.match(message, /runs on `claude` and asks to be reviewed on `codex`/)
  assert.match(message, /egress allowlist/)
  assert.match(message, /verify\.reviewer\.model/)
})
