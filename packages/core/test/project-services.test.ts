import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { projectConfigSchema, readServices, servicesSchema } from '@ogun/core'

/**
 * `services:` is the declaration that replaces a convention — a project says *how* to bring
 * its stack up and Ogun decides *whether* to run it (`services.ts`). Two properties make
 * that worth anything, and both are here.
 *
 * The first is that a block which says nothing is not the same as a block that could not be
 * read: nearly every repository declares no services at all, and one that declares them
 * badly must not be mistaken for one that declares none.
 *
 * The second is that the answer comes out of the *text* of a config file, because the one
 * copy that counts is the blob at the pinned base commit — and that blob may have been
 * written by a build of Ogun that is not the one reading it.
 */

test('a project declares the command that starts its stack', () => {
  const parsed = projectConfigSchema.parse({
    project: { name: 'demo' },
    services: { start: '.ogun/stack.sh up' },
  })
  assert.equal(parsed.services.start, '.ogun/stack.sh up')
})

/**
 * Absent is the common case and has to parse to something a caller can read without
 * guarding, which is why `services:` is `prefault({})` rather than optional. Every project
 * written before this block existed goes down this path.
 */
test('a project that declares nothing gets an empty block rather than a hole', () => {
  const parsed = projectConfigSchema.parse({ project: { name: 'demo' } })
  assert.deepEqual(parsed.services, {})
  assert.equal(parsed.services.start, undefined)
})

/**
 * The strictness decision, pinned because it has a real cost and was taken deliberately
 * (see `services.ts`). A misspelled key is the exact failure this whole block exists to
 * delete — a project that believes it declared its startup, a stack that never comes up,
 * and a suite that fails on a connection error — so it is refused at the parser instead of
 * being accepted and ignored.
 */
test('a key this build does not know is refused rather than dropped', () => {
  const bad = projectConfigSchema.safeParse({
    project: { name: 'demo' },
    services: { starts: '.ogun/stack.sh up' },
  })
  assert.equal(bad.success, false)
  assert.match(JSON.stringify(bad.error?.issues), /starts/)

  // And the empty string, which is a line somebody half-wrote: `sh -c ''` succeeds, so it
  // would be a declared startup that provably starts nothing.
  assert.equal(servicesSchema.safeParse({ start: '' }).success, false)
})

/**
 * `readServices` is the pinned-blob read, and it follows `readEnv`'s asymmetry rather than
 * `readTestCommand`'s: this is a prerequisite, not a gate, so "declared nothing" and "could
 * not be established" have to be different answers. The caller refuses a run on the second
 * and starts normally on the first.
 */
test('readServices tells "declared nothing" apart from "could not be read"', () => {
  assert.deepEqual(readServices('project:\n  name: demo\n'), {})
  assert.deepEqual(readServices('services: {}\n'), {})
  assert.deepEqual(readServices('services:\n  start: .ogun/stack.sh up\n'), {
    start: '.ogun/stack.sh up',
  })

  assert.equal(readServices('\tnot: [valid'), undefined, 'the file does not parse')
  /**
   * An empty file is "could not be read", exactly as `readEnv` treats it, and the two have
   * to agree: they are read from the same blob on the same line of the pipeline, and a
   * build where one refused and the other shrugged would be deciding the same question
   * twice. A `.ogun/config.yaml` with nothing in it declares no `project.name` either, so
   * it is a file no `ogun project sync` ever accepted. A *missing* file is the separate and
   * common case, and the caller answers that one before it gets here.
   */
  assert.equal(readServices(''), undefined)
  assert.equal(readServices('services:\n  start: ""\n'), undefined)
  assert.equal(readServices('services: "up"\n'), undefined, 'a scalar is not a block')
  assert.equal(readServices('services:\n  starts: up\n'), undefined, 'a key nothing reads')
})

/**
 * The reason this is a text function and not `projectConfigSchema.parse(...).services`.
 *
 * The runner reads `git show <baseSha>:.ogun/config.yaml`, and that blob can carry a
 * `workers:` block this build cannot parse — a worker written against a newer Ogun, a
 * runtime this version has never heard of. Whether the project's stack comes up must not
 * depend on the rest of the file being readable by whoever is reading it.
 */
test('a services block is readable out of a config the full schema would refuse', () => {
  const config = [
    'project:',
    '  name: demo',
    'workers:',
    '  nightly:',
    '    skill: review',
    '    runtime: a-runtime-from-the-future',
    'services:',
    '  start: make stack-up',
    '',
  ].join('\n')

  assert.equal(projectConfigSchema.safeParse(config).success, false)
  assert.deepEqual(readServices(config), { start: 'make stack-up' })
})
