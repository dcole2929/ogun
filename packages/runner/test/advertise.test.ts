import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { projectImageSlugs } from '@ogun/core'
import { labelReporter, unbuiltProjectImages } from '../src/advertise.ts'

/**
 * What a machine says it can do, each time it asks for work (§4.5).
 *
 * The fact being added here is which project images this box holds, and the reason it
 * rides the claim rather than being stored at join time is that it changes without anyone
 * telling the control plane: `ogun image build` is run in a checkout, by a person, long
 * after `ogun runner init`. A label set frozen at join would mean the build silently not
 * taking effect until somebody re-ran init — which is the same invisible gap this label
 * was added to close, moved one step earlier.
 *
 * The property each test protects is a machine either working or idling for a reason
 * nobody can see, so they are all about *when* a reading is taken rather than about what
 * docker says.
 */

const reporter = (input: Parameters<typeof labelReporter>[0]) => labelReporter(input)

test('the configured labels and the images on this disk are unioned, not replaced', async () => {
  const labels = await reporter({
    configured: ['claude', 'docker', 'gpu'],
    held: async () => ['acme', 'heirchive-api'],
  })()
  assert.deepEqual(labels, [
    'claude',
    'docker',
    'gpu',
    'project-image:acme',
    'project-image:heirchive-api',
  ])
})

/**
 * A machine with no project images still advertises everything else. The failure this
 * forbids is a reporter that answers nothing when it finds nothing: a runner advertising
 * no labels at all claims no jobs at all, so a box that is merely unable to run modifiers
 * would stop running reviewers too — the whole fleet going quiet over a missing image.
 */
test('a machine with no project images still advertises what it has', async () => {
  const labels = await reporter({ configured: ['claude', 'docker'], held: async () => [] })()
  assert.deepEqual(labels, ['claude', 'docker'])
})

/**
 * The memo, from both sides.
 *
 * It exists because the poll is three seconds and spawning `docker image ls` that often
 * forever is a cost with no reader. What it must not do is outlive a build: the operator
 * who has just run `ogun image build` and is watching the runner needs the jobs to start
 * flowing without restarting anything, so the reading has to expire on its own.
 */
test('the image reading is reused within its window and taken again after it', async () => {
  let reads = 0
  let clock = 1_000
  const labels = reporter({
    configured: ['docker'],
    held: async () => {
      reads += 1
      return reads === 1 ? [] : ['acme']
    },
    now: () => clock,
    ttlMs: 30_000,
  })

  assert.deepEqual(await labels(), ['docker'])
  clock += 29_000
  assert.deepEqual(await labels(), ['docker'], 'still inside the window')
  assert.equal(reads, 1, 'docker was asked once')

  clock += 2_000
  assert.deepEqual(await labels(), ['docker', 'project-image:acme'])
  assert.equal(reads, 2, 'the window expired, so the image built meanwhile is now advertised')
})

/**
 * `OGUN_IMAGE_OVERRIDE` replaces the image every job on this machine runs in, so on an
 * overridden runner a project's own image is not what decides whether its modifier can
 * run. Holding those jobs back for a tag nothing will ever open would break a documented
 * escape hatch, and the symptom would be a queue that never drains with every machine
 * reporting healthy.
 */
test('an overridden image advertises the local checkouts, since none of their images are used', async () => {
  const configured = ['claude', 'docker']
  const held = async () => []
  const local = ['acme', 'other']

  assert.deepEqual(
    await reporter({ configured, held, localProjects: local })(),
    configured,
    'without the override, a checkout with no image advertises nothing',
  )

  process.env.OGUN_IMAGE_OVERRIDE = 'ogun/test-sandbox:latest'
  try {
    assert.deepEqual(await reporter({ configured, held, localProjects: local })(), [
      'claude',
      'docker',
      'project-image:acme',
      'project-image:other',
    ])
  } finally {
    delete process.env.OGUN_IMAGE_OVERRIDE
  }
})

/**
 * The startup line. A modifier job for a project with no image here is simply never
 * offered to this machine now, and "never offered" is indistinguishable from "nothing was
 * scheduled" unless the machine says which projects it is declining to work on.
 */
test('the startup warning names the checkouts whose image is missing, and is silent otherwise', () => {
  assert.deepEqual(
    unbuiltProjectImages({ localProjects: ['ogun', 'acme', 'heirchive-api'], held: ['acme'] }),
    ['heirchive-api', 'ogun'],
  )
  assert.deepEqual(
    unbuiltProjectImages({ localProjects: ['acme'], held: ['acme', 'unrelated'] }),
    [],
    'an image for a project this machine has no checkout of is not a problem to report',
  )
})

/**
 * The docker side, parsed rather than trusted.
 *
 * Only `:latest` counts, and that is not a formality: `candidateImage` tags the image the
 * project-image lens builds out of a patch nobody has read yet, and counting one would
 * advertise a project image on the strength of a run that may well have been refused —
 * the exact substitution `candidateImage` is keyed on the run to prevent.
 */
test('only the project images, and only at the tag a job actually runs', () => {
  const listing = [
    'ogun/project-acme:latest',
    'ogun/project-acme:candidate-9f2ab1c0d3e4',
    'ogun/project-heirchive-api:latest',
    'ogun/base:latest',
    'postgres:17-alpine',
    '',
  ].join('\n')
  assert.deepEqual(projectImageSlugs(listing), ['acme', 'heirchive-api'])
})
