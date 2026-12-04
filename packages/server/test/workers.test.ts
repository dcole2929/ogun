import { strict as assert } from 'node:assert'
import { after, before, describe, test } from 'node:test'
import { mkdtemp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { and, eq } from 'drizzle-orm'
import { schema } from '@ogun/core/db'
import { startHarness, type Harness } from './harness.ts'
import { ConfigConflict, createLocalConfigStore, workerToYamlBlock } from '../src/config-store.ts'
import { reindexProject } from '../src/reindex.ts'
import type { WorkerConfig } from '@ogun/core'


const CONFIG = `project:
  name: SLUG
  defaultBranch: main

workers:
  nightly:
    skill: review
    runtime: claude
    # A comment a human wrote, against a field nothing is going to touch.
    schedule: "0 3 * * *"

policies:
  directPush: false
`

// No `model` and no `effort`: both are optional with no schema default now, so their
// absence IS the default and a value here would be a field the writer is right to emit.
const defaults: WorkerConfig = {
  skill: 'review',
  runtime: 'claude',
  permissions: 'reviewer',
  sandbox: 'container',
  onMissed: 'skip',
  enabled: true,
  timeoutMs: 1_800_000,
}

/**
 * The control plane edits a repo's config.yaml on behalf of the UI. These guard the two
 * things that would make that untrustworthy: mangling a file you hand-wrote, and
 * changing something you did not ask it to change.
 */
describe('config store', () => {
  let root = ''
  const slug = 'demo'
  const store = () => createLocalConfigStore(join(root, 'projects.json'))
  const configPath = () => join(root, 'repo', '.ogun', 'config.yaml')

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ogun-config-'))
    await mkdir(join(root, 'repo', '.ogun'), { recursive: true })
    await writeFile(configPath(), CONFIG.replace('SLUG', slug))
    await writeFile(
      join(root, 'projects.json'),
      JSON.stringify({ projects: { [slug]: join(root, 'repo') } }),
    )
  })

  test('comments, ordering, and quoting survive a write', async () => {
    await store().mutate(slug, undefined, (doc) => {
      doc.setIn(['workers', 'added'], { skill: 'review', runtime: 'codex' })
    })
    const text = await readFile(configPath(), 'utf8')

    assert.match(text, /# A comment a human wrote/, 'a comment was lost')
    assert.match(text, /schedule: "0 3 \* \* \*"/, 'quoting style changed')
    assert.ok(text.indexOf('project:') < text.indexOf('workers:'), 'key order changed')
    assert.match(text, /^ {2}added:$/m)
  })

  test('a stale hash is refused rather than silently overwriting', async () => {
    await assert.rejects(() => store().mutate(slug, 'notthecurrenthash', () => {}), ConfigConflict)
  })

  test('an invalid result is refused and the file is left untouched', async () => {
    const before = await readFile(configPath(), 'utf8')
    await assert.rejects(
      () =>
        store().mutate(slug, undefined, (doc) => {
          // runtime must be claude | codex. The UI must not be able to leave a file the
          // next `ogun project sync` refuses to load.
          doc.setIn(['workers', 'bad'], { skill: 'review', runtime: 'perl' })
        }),
      /refusing to write an invalid config\.yaml/,
    )
    assert.equal(await readFile(configPath(), 'utf8'), before)
  })

  test('an unreachable project is reported, not thrown away', async () => {
    // The hosted-control-plane case: no local repo, so the caller renders yaml instead.
    assert.equal(await store().writable('not-a-project'), false)
  })

  test('fields left at their default do not clutter the file', async () => {
    const yaml = workerToYamlBlock('tidy', defaults)
    assert.equal(yaml, '  tidy:\n    skill: review')
  })

  test('fields that differ from the default are written', async () => {
    const yaml = workerToYamlBlock('busy', { ...defaults, runtime: 'codex', model: 'claude-opus-5-5' })
    assert.match(yaml, /runtime: codex/)
    assert.match(yaml, /model: claude-opus-5-5/)
  })

})

/**
 * What happens when two edits to one config.yaml are in flight at once.
 *
 * Not hypothetical for a control plane: `maxConcurrentJobs` defaults to 2, the UI can
 * have the same project open in two tabs, and a `fix-a-finding` modifier now writes
 * through this store as well. Two of the three failures below leave no error anywhere —
 * the request returns 200 and the edit is simply not in the file — which is the shape
 * that costs an afternoon.
 *
 * A naive implementation gets three things wrong, and each of these tests fails against
 * one of them:
 *
 *  - It stages through a fixed `<path>.ogun-tmp`. Two writers open that one path, both
 *    truncate it, and their `write(2)`s interleave: what is renamed over config.yaml is a
 *    splice of two documents, not either of them.
 *  - It treats "load, check the hash, modify, write" as atomic when every step of it
 *    yields. Both writers see the same hash, both pass the check, and the second write
 *    erases the first.
 *  - It therefore makes `expectedHash` a compare-and-swap that does not swap: the caller
 *    who lost is told the edit succeeded.
 */
describe('concurrent config edits', () => {
  let root = ''
  const slug = 'demo'
  const store = () => createLocalConfigStore(join(root, 'projects.json'))
  const configPath = () => join(root, 'repo', '.ogun', 'config.yaml')

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ogun-config-race-'))
    await mkdir(join(root, 'repo', '.ogun'), { recursive: true })
    await writeFile(configPath(), CONFIG.replace('SLUG', slug))
    await writeFile(
      join(root, 'projects.json'),
      JSON.stringify({ projects: { [slug]: join(root, 'repo') } }),
    )
  })

  test('every one of twenty simultaneous edits survives', async () => {
    // Twenty separate stores, because that is what two requests to one server get: the
    // store is constructed per call site, so anything guarding this has to be keyed on
    // the file rather than held by an instance.
    const names = Array.from({ length: 20 }, (_, i) => `w${i}`)
    await Promise.all(
      names.map((name) =>
        store().mutate(slug, undefined, (doc) => {
          doc.setIn(['workers', name], { skill: 'review', runtime: 'claude' })
        }),
      ),
    )

    const text = await readFile(configPath(), 'utf8')
    // Parses at all: the splice failure produces a file that does not.
    const parsed = parseYaml(text) as { workers: Record<string, unknown> }
    const missing = names.filter((n) => !(n in parsed.workers))
    // Against a lost update this is nineteen of twenty, not one or two — every writer
    // read the same original text, so only the last rename's content survives.
    assert.deepEqual(missing, [], `edits dropped: ${missing.join(', ')}`)
    assert.ok('nightly' in parsed.workers, 'the worker that was already there was lost')
  })

  test('nothing is left behind in the repo', async () => {
    // A staging file in the repo's own `.ogun/` shows up in `git status` as something the
    // control plane put there and never took away.
    const left = (await readdir(join(root, 'repo', '.ogun'))).filter((f) => f !== 'config.yaml')
    assert.deepEqual(left, [])
  })

  test('two edits against one hash: one wins, the other is told', async () => {
    const hash = (await store().read(slug)).hash
    const edit = (name: string) =>
      store().mutate(slug, hash, (doc) => {
        doc.setIn(['workers', name], { skill: 'review', runtime: 'claude' })
      })

    const results = await Promise.allSettled([edit('first'), edit('second')])
    const rejected = results.filter((r) => r.status === 'rejected')
    // The point of the parameter. Silently dropping one is the behaviour it exists to
    // replace, and a caller told "saved" about an edit that was not is worse than an
    // error, because there is nothing left to notice.
    assert.equal(rejected.length, 1, 'both edits claimed to succeed against one base hash')
    assert.ok(
      (rejected[0] as PromiseRejectedResult).reason instanceof ConfigConflict,
      'the loser must get a conflict, not an arbitrary error',
    )
  })
})

describe('worker api', () => {
  let h: Awaited<ReturnType<typeof startHarness>>
  let db: Awaited<ReturnType<typeof startHarness>>['db']
  const slug = `wtest-${Date.now()}`
  let root = ''
  let configPath = ''

  const send = (path: string, body: unknown, method = 'POST') =>
    h.fetch(path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  const errorOf = async (res: Response): Promise<string> =>
    ((await res.json()) as { error?: string }).error ?? ''

  /**
   * One worker's block out of the whole file.
   *
   * Needed because this file holds several workers by the time the gate tests run, and one
   * of them carries a `verify:` block of its own — so a whole-file `doesNotMatch` for
   * `skipDefaultLenses:` reads that worker's keys as the one under test and fails on a
   * file that is exactly right.
   */
  const stanza = (text: string, name: string): string => {
    const lines = text.split('\n')
    const start = lines.findIndex((l) => l.trimEnd() === `  ${name}:`)
    if (start === -1) return ''
    let end = start + 1
    while (end < lines.length && /^\s{4,}\S|^\s*$/.test(lines[end] ?? '')) end++
    return lines.slice(start, end).join('\n')
  }


  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ogun-api-'))
    configPath = join(root, '.ogun', 'config.yaml')
    await mkdir(join(root, '.ogun'), { recursive: true })
    await writeFile(configPath, CONFIG.replace('SLUG', slug))

    // A project map scoped to this test, so editing config.yaml on behalf of the UI
    // cannot reach a repository you actually work in.
    const mapPath = join(root, 'projects.json')
    await writeFile(mapPath, JSON.stringify({ projects: { [slug]: root } }))
    h = await startHarness(createLocalConfigStore(mapPath))
    db = h.db

    await send('/api/projects/sync', {
      slug,
      defaultBranch: 'main',
      configHash: 'h1',
      workers: { nightly: defaults },
      policies: {
        directPush: false,
        allowSandboxDowngrade: false,
        maxConcurrentModifiers: 1,
        failureBreakerThreshold: 3,
      },
      skills: [{ name: 'review', sourcePath: '.agents/skills/review', versionHash: 'sv1' }],
    })
  })

  after(async () => {
    await h.stop()
  })

  const state = async (name: string) => {
    const res = await h.fetch(`/api/workers?project=${slug}`)
    const body = (await res.json()) as {
      workers: Array<{
        worker: { id: string; name: string; runtime: string; model: string | null }
      }>
      editable: Record<string, boolean>
      hashes: Record<string, string>
    }
    return {
      worker: body.workers.find((w) => w.worker.name === name)?.worker,
      editable: body.editable[slug],
      hash: body.hashes[slug],
    }
  }

  test('the control plane reports whether it can edit this project', async () => {
    assert.equal((await state('nightly')).editable, true)
  })

  test('creating a worker writes it into config.yaml and indexes it', async () => {
    const res = await send('/api/workers', {
      projectSlug: slug,
      name: 'from-ui',
      skill: 'review',
      runtime: 'codex',
      model: 'claude-opus-5-5',
      prompt: 'Look at the auth boundary.',
    })
    assert.equal(res.status, 201)

    const text = await readFile(configPath, 'utf8')
    assert.match(text, /^ {2}from-ui:$/m)
    assert.match(text, /runtime: codex/)
    assert.ok((await state('from-ui')).worker, 'it should be triggerable immediately')
  })

  test('a patch does not reset fields it never mentioned', async () => {
    // zod's .partial() keeps .default() in place, so an update schema built that way
    // arrives fully populated and quietly rewrites the fields you left alone.
    const { worker } = await state('from-ui')
    await send(`/api/workers/${worker!.id}`, { sandbox: 'worktree' }, 'PATCH')

    const after = (await state('from-ui')).worker
    assert.equal(after?.runtime, 'codex', 'runtime was reset')
    assert.equal(after?.model, 'claude-opus-5-5', 'model was reset')
    assert.match(await readFile(configPath, 'utf8'), /prompt: Look at the auth boundary\./)
  })

  /**
   * The UI edits ten fields; a worker has more than ten. The PATCH handler rebuilds the
   * worker and then deletes every stored key the rebuilt node does not mention, so any
   * field the UI does not know about was erased from `.ogun/config.yaml` by an unrelated
   * edit — toggling `enabled` deleted a worker's `verify:` block, and nothing failed.
   *
   * `egress:` is the one where the silence is worst. A hand-written allowlist vanishing
   * because someone flipped a switch leaves a container reaching further than the file it
   * is configured by says it can, and the diff that did it mentions only `enabled` (§4.6).
   */
  test('a ui edit does not delete the fields the ui does not manage', async () => {
    const guarded: WorkerConfig = {
      ...defaults,
      egress: ['proxy.golang.org'],
      timezone: 'Europe/London',
      verify: { expectations: [], skipDefaultLenses: [], lensProfile: 'none' },
    }
    await reindexProject(db, slug, {
      hash: 'h-guarded',
      workers: { nightly: defaults, guarded },
    })

    const { worker } = await state('guarded')
    const res = await send(`/api/workers/${worker!.id}`, { enabled: false }, 'PATCH')
    assert.equal(res.status, 200)

    const text = await readFile(configPath, 'utf8')
    assert.match(text, /proxy\.golang\.org/, 'the egress allowlist was deleted by an unrelated edit')
    assert.match(text, /timezone: Europe\/London/, 'the timezone was deleted')
    assert.match(text, /verify:/, 'the verify block was deleted')

    const after = await db.query.workers.findFirst({ where: eq(schema.workers.id, worker!.id) })
    assert.deepEqual(
      (after?.config as { egress?: unknown }).egress,
      ['proxy.golang.org'],
      'and the index agrees with the file',
    )
  })

  /**
   * The gate, now editable through the UI — and the two writes that are not the same.
   *
   * Removing the block has to be an explicit `null`, because `verify` joined
   * `UI_MANAGED_FIELDS` the moment the form could edit it, and a managed field is one the
   * PATCH handler will delete from the file if the rebuilt worker does not mention it.
   * That is exactly the silent data loss the test above guards against, so the two
   * directions are asserted together: a body that says nothing leaves the block alone, and
   * only a body that says `null` removes it.
   */
  test('the ui can write a verify block, and only a null removes it', async () => {
    const res = await send('/api/workers', {
      projectSlug: slug,
      name: 'gated',
      skill: 'review',
      permissions: 'modifier',
      model: 'claude-opus-5',
      verify: {
        expectations: [{ name: 'review', method: 'agent' }],
        skipDefaultLenses: ['grounded'],
        lensProfile: 'default',
        reviewer: { model: 'claude-sonnet-5' },
      },
    })
    assert.equal(res.status, 201)

    const text = await readFile(configPath, 'utf8')
    assert.match(text, /model: claude-opus-5/, 'the concrete model was not written')
    assert.match(text, /name: review/)
    assert.match(text, /- grounded/)
    assert.match(text, /model: claude-sonnet-5/, 'the reviewer model was not written')

    // A patch about something else leaves it alone.
    const { worker } = await state('gated')
    await send(`/api/workers/${worker!.id}`, { enabled: false }, 'PATCH')
    assert.match(stanza(await readFile(configPath, 'utf8'), 'gated'), /skipDefaultLenses:/)

    // And `null` takes it away, which is what "back to the defaults" means.
    const res2 = await send(`/api/workers/${worker!.id}`, { verify: null }, 'PATCH')
    assert.equal(res2.status, 200)
    const cleared = await readFile(configPath, 'utf8')
    // Scoped to this worker's own stanza: another worker in this file carries a `verify:`
    // block of its own, and a whole-file match would read its keys as this one's.
    assert.doesNotMatch(stanza(cleared, 'gated'), /verify:|skipDefaultLenses:/)
    assert.match(cleared, /^ {2}gated:$/m, 'the worker itself should survive')
  })

  /**
   * What the listing says about a gate, which is the whole of what the page can show.
   *
   * The mandatory entries are the assertion worth having: a modifier gets three lenses it
   * cannot remove, they are marked as such, and they carry the sentence saying why — so a
   * person reading `lensProfile: none` on a modifier is told it changed nothing rather
   * than being left to believe they switched the gate off.
   */
  test('the listing describes each gate, mandatory lenses included', async () => {
    const res = await h.fetch(`/api/workers?project=${slug}`)
    const body = (await res.json()) as {
      workers: Array<{
        worker: { name: string }
        gate: { lenses: Array<{ name: string; origin: string; why?: string; skipped?: string }> }
      }>
      lensPolicy: { mandatory: Record<string, Array<{ name: string }>>; defaults: Array<{ name: string }> }
    }

    const gated = body.workers.find((w) => w.worker.name === 'gated')
    assert.ok(gated, 'the worker created above should be listed')
    assert.deepEqual(
      gated.gate.lenses.map((l) => [l.name, l.origin]),
      [
        ['commit-message', 'mandatory'],
        ['self-gating', 'mandatory'],
        ['tests', 'mandatory'],
      ],
      'a modifier whose verify block was just cleared is still held to its three lenses',
    )
    for (const lens of gated.gate.lenses) assert.ok((lens.why ?? '').length > 40)

    // A reviewer's gate is the standing rubric, and it is editable rather than mandatory.
    const nightly = body.workers.find((w) => w.worker.name === 'nightly')
    assert.deepEqual(
      nightly?.gate.lenses.map((l) => [l.name, l.origin]),
      [
        ['schema', 'default'],
        ['grounded', 'default'],
      ],
    )

    // The rules themselves, which the editor needs before anything has been saved.
    assert.deepEqual(body.lensPolicy.mandatory.modifier?.map((l) => l.name), [
      'commit-message',
      'self-gating',
      'tests',
    ])
    assert.deepEqual(body.lensPolicy.defaults.map((l) => l.name), ['schema', 'grounded'])
  })

  test('a reviewer on a different harness is refused rather than written', async () => {
    const res = await send('/api/workers', {
      projectSlug: slug,
      name: 'cross-house',
      skill: 'review',
      permissions: 'modifier',
      verify: { expectations: [], skipDefaultLenses: [], lensProfile: 'default', reviewer: { runtime: 'codex' } },
    })
    // The schema's refusal, not this route's: `workerSchema.parse` in `toWorkerConfig`
    // throws before anything reaches the file, which is why the assertion is that the
    // file is untouched rather than that the status is a particular number.
    assert.ok(res.status >= 400, 'it should not be accepted')
    assert.doesNotMatch(await readFile(configPath, 'utf8'), /cross-house/)
  })

  test('a stale hash from the client is refused', async () => {
    const { worker } = await state('from-ui')
    const res = await send(
      `/api/workers/${worker!.id}`,
      { runtime: 'claude', expectedHash: 'stale000stale000' },
      'PATCH',
    )
    assert.equal(res.status, 409)
    assert.match(await errorOf(res), /changed since/)
  })

  test('deleting removes it from the file and from the index', async () => {
    const { worker } = await state('from-ui')
    const res = await h.fetch(`/api/workers/${worker!.id}`, { method: 'DELETE' })
    assert.equal(res.status, 200)
    assert.ok(!(await readFile(configPath, 'utf8')).includes('from-ui'))
    assert.equal((await state('from-ui')).worker, undefined)
  })

  test('a hand-edit reaching reindex converges with what the api produces', async () => {
    // The two write paths have to meet, or the file and the index drift apart.
    await reindexProject(db, slug, {
      hash: 'h2',
      workers: { nightly: defaults, 'by-hand': defaults },
    })
    assert.ok((await state('by-hand')).worker)

    // And a worker gone from the file is gone from the index.
    await reindexProject(db, slug, { hash: 'h3', workers: { nightly: defaults } })
    assert.equal((await state('by-hand')).worker, undefined)
  })

  test('a worker pointing at a missing skill is refused before the file is touched', async () => {
    const before = await readFile(configPath, 'utf8')
    const res = await send('/api/workers', {
      projectSlug: slug,
      name: 'ghost',
      skill: 'not-a-skill',
    })
    assert.equal(res.status, 400)
    assert.match(await errorOf(res), /no skill named/)
    assert.equal(await readFile(configPath, 'utf8'), before)
  })

  /**
   * The refusal survives — but on the project's authority rather than unconditionally,
   * and the message has to say whose. "Not allowed" and "your config.yaml says not
   * allowed" send a person to two different places, and only one of them has a line they
   * can change.
   */
  test('a modifier cannot be put on a worktree sandbox by a project that forbids it', async () => {
    const res = await send('/api/workers', {
      projectSlug: slug,
      name: 'risky',
      skill: 'review',
      permissions: 'modifier',
      sandbox: 'worktree',
    })
    assert.equal(res.status, 400)
    const error = await errorOf(res)
    assert.match(error, /directly on the host/)
    assert.match(error, /allowSandboxDowngrade/)
  })
})

/**
 * `policies.allowSandboxDowngrade` reaching the API that names it.
 *
 * The route refused `modifier` + `worktree` unconditionally, from before the policy
 * existed. By the time it did exist and the runner honoured it, that refusal had become a
 * second, contradictory answer to a settled question: a project that had set the policy
 * true could create exactly that worker by hand in config.yaml, sync it, and watch it
 * run — while the UI over that same file insisted it was not permitted. The worst version
 * of a policy is one that half the system honours, because then neither half can be
 * reasoned about from the config.
 *
 * The value is read from the file rather than from the `projects` row, and that is not an
 * implementation detail. `allowSandboxDowngrade` is deliberately never stored: it is a
 * gate on what an agent's own work may become, the runner reads it from the git blob at
 * the pinned base because a modifier can write to its own checkout, and `syncSchema`
 * drops it at the door so no second copy exists anywhere a future caller could reach
 * (§4.9, ADR-0009). A naive fix reaches for `projectPolicies(db, id)` — which compiles,
 * returns a `ResolvedPolicies` that has no such key, and would send somebody to add one
 * to the database.
 *
 * This gate is not load-bearing on its own and is not meant to be. It decides whether a
 * form submission is accepted; `sandboxDowngrade` on the runner re-asks the same question
 * of a copy the agent could not have edited, and that is the one that decides whether a
 * container is skipped.
 */
describe('the api honours the project policy it refuses on behalf of', () => {
  let h: Awaited<ReturnType<typeof startHarness>>
  const slug = `dg-${Date.now()}`
  let root = ''
  let configPath = ''

  const send = (path: string, body: unknown, method = 'POST') =>
    h.fetch(path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  const config = (allow: boolean) => `project:
  name: ${slug}
  defaultBranch: main

workers:
  nightly:
    skill: review

policies:
  allowSandboxDowngrade: ${allow}
`

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ogun-downgrade-api-'))
    configPath = join(root, '.ogun', 'config.yaml')
    await mkdir(join(root, '.ogun'), { recursive: true })
    await writeFile(configPath, config(true))
    const mapPath = join(root, 'projects.json')
    await writeFile(mapPath, JSON.stringify({ projects: { [slug]: root } }))
    h = await startHarness(createLocalConfigStore(mapPath))

    await send('/api/projects/sync', {
      slug,
      defaultBranch: 'main',
      configHash: 'h1',
      workers: { nightly: defaults },
      policies: { maxConcurrentModifiers: 1, failureBreakerThreshold: 3 },
      skills: [{ name: 'review', sourcePath: '.agents/skills/review', versionHash: 'sv1' }],
    })
  })

  after(async () => {
    await h.stop()
  })

  test('a project that set the policy true can create the worker it permits', async () => {
    const res = await send('/api/workers', {
      projectSlug: slug,
      name: 'on-host',
      skill: 'review',
      permissions: 'modifier',
      sandbox: 'worktree',
    })
    assert.equal(res.status, 201, await res.text())
    assert.match(await readFile(configPath, 'utf8'), /sandbox: worktree/)
  })

  /**
   * And the same request against the same route, once the file says no. The policy is
   * re-read per request rather than captured at boot, because config.yaml is a file
   * somebody edits in an editor while the control plane is running — a cached answer
   * would keep granting permission that had been withdrawn minutes ago.
   */
  test('withdrawing the policy in the file takes effect on the next request', async () => {
    await writeFile(configPath, config(false))
    const res = await send('/api/workers', {
      projectSlug: slug,
      name: 'on-host-again',
      skill: 'review',
      permissions: 'modifier',
      sandbox: 'worktree',
    })
    assert.equal(res.status, 400)
    assert.match(((await res.json()) as { error: string }).error, /allowSandboxDowngrade/)
  })

  /**
   * The list route carries the same answer to the browser, so the form can offer what the
   * API will accept. It is sent separately from `policies` — which is the control-plane
   * half off the `projects` row — precisely because this key is not in there.
   */
  test('the worker list tells the ui which projects permit it', async () => {
    const res = await h.fetch(`/api/workers?project=${slug}`)
    const body = (await res.json()) as {
      allowSandboxDowngrade: Record<string, boolean>
      policies: Record<string, { policies: Record<string, unknown> }>
    }
    assert.equal(body.allowSandboxDowngrade[slug], false)
    assert.equal(
      Object.hasOwn(body.policies[slug]!.policies, 'allowSandboxDowngrade'),
      false,
      'the stored half must not grow a copy of a gate that is deliberately not stored',
    )
  })
})

/**
 * A cycle is defined in the same file as the workers it runs, and `reindexProject`
 * deletes any named cycle the file it is handed does not mention. So every path that
 * hands it a file has to carry the cycles too — the UI's write-through as much as
 * `ogun project sync`.
 *
 * It did not. `ConfigStore` returned workers only, so one PATCH from the Workers page
 * deleted `nightly` and, by `schedules.cycle_id`'s cascade, the 3am schedule with it,
 * while leaving the `cycles:` block in config.yaml looking untouched. Nothing failed and
 * nothing ran.
 */
describe('a ui edit does not disturb the cycles in the same file', () => {
  const slug = 'cyc'
  const CYCLE_CONFIG = `project:
  name: ${slug}
  defaultBranch: main

workers:
  reviewer-a:
    skill: review
  reviewer-b:
    skill: review
  triage:
    skill: review

cycles:
  nightly:
    workers: [reviewer-a, reviewer-b]
    then: triage
    schedule: "0 3 * * *"
`

  let h: Harness
  let root = ''
  let configPath = ''

  const cyclesNow = async (): Promise<Array<{ name: string; nodes: number; cron: string | null }>> => {
    const res = await h.fetch(`/api/projects/${slug}/cycles`)
    const body = (await res.json()) as {
      cycles: Array<{ id: string; name: string; definition: { nodes: unknown[] } }>
    }
    const rows = await h.db.select().from(schema.schedules)
    return body.cycles.map((c) => ({
      name: c.name,
      nodes: c.definition.nodes.length,
      cron: rows.find((s) => s.cycleId === c.id)?.cron ?? null,
    }))
  }

  /** What `ogun project sync` posts — sugar already expanded, as the CLI expands it. */
  const sync = (cycles: unknown, configHash = 'c1') =>
    h.fetch('/api/projects/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        slug,
        defaultBranch: 'main',
        configHash,
        workers: {
          'reviewer-a': defaults,
          'reviewer-b': defaults,
          triage: defaults,
        },
        cycles,
        policies: {
          directPush: false,
          allowSandboxDowngrade: false,
          maxConcurrentModifiers: 1,
          failureBreakerThreshold: 3,
        },
        skills: [{ name: 'review', sourcePath: '.agents/skills/review', versionHash: 'sv1' }],
      }),
    })

  const fanIn = {
    nodes: [
      { key: 'reviewer-a', worker: 'reviewer-a' },
      { key: 'reviewer-b', worker: 'reviewer-b' },
      { key: 'triage', worker: 'triage' },
    ],
    edges: [
      { from: 'reviewer-a', to: 'triage', onDepFailure: 'degrade' },
      { from: 'reviewer-b', to: 'triage', onDepFailure: 'degrade' },
    ],
    schedule: '0 3 * * *',
    onMissed: 'skip',
    enabled: true,
  }

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ogun-cycles-'))
    configPath = join(root, '.ogun', 'config.yaml')
    await mkdir(join(root, '.ogun'), { recursive: true })
    await writeFile(configPath, CYCLE_CONFIG)

    const mapPath = join(root, 'projects.json')
    await writeFile(mapPath, JSON.stringify({ projects: { [slug]: root } }))
    h = await startHarness(createLocalConfigStore(mapPath))

    await sync({ nightly: fanIn })
  })

  after(async () => {
    await h.stop()
  })

  test('the cycle and its schedule survive a worker patch', async () => {
    const before = await cyclesNow()
    const nightly = before.find((c) => c.name === 'nightly')
    assert.equal(nightly?.nodes, 3, 'precondition: the fan-in is registered')
    assert.equal(nightly?.cron, '0 3 * * *', 'precondition: the cycle owns the schedule')

    const list = (await (await h.fetch(`/api/workers?project=${slug}`)).json()) as {
      workers: Array<{ worker: { id: string; name: string } }>
      hashes: Record<string, string>
    }
    const target = list.workers.find((w) => w.worker.name === 'reviewer-a')!.worker

    const res = await h.fetch(`/api/workers/${target.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedHash: list.hashes[slug], enabled: true }),
    })
    assert.equal(res.status, 200)

    const after = (await cyclesNow()).find((c) => c.name === 'nightly')
    assert.equal(after?.nodes, 3, 'the ui edit deleted the cycle')
    assert.equal(after?.cron, '0 3 * * *', 'the cycle survived but its schedule cascaded away')
  })

  test('a graph that could never finish is refused, and nothing is written', async () => {
    /**
     * The payload schema checks the shape of a definition, not what its graph does, so a
     * loop can still arrive here from an older CLI or anything posting by hand. Stored,
     * it becomes a 3am run with every job `blocked` and no error to find in the morning.
     *
     * The refusal has to come before any write: this payload also drops `nightly`, and
     * `reindexProject` deletes cycles a file does not mention. A half-applied sync would
     * take the working fan-in down with the broken graph.
     */
    const res = await sync(
      {
        knotted: {
          nodes: [
            { key: 'reviewer-a', worker: 'reviewer-a' },
            { key: 'reviewer-b', worker: 'reviewer-b' },
          ],
          edges: [
            { from: 'reviewer-a', to: 'reviewer-b', onDepFailure: 'block' },
            { from: 'reviewer-b', to: 'reviewer-a', onDepFailure: 'block' },
          ],
          onMissed: 'skip',
          enabled: true,
        },
      },
      'c2',
    )
    // 400, not 500: the graph is wrong because of what someone typed, and the message
    // names the loop to go and cut. Reported as an internal error, it reads as "the
    // control plane is broken" and the one useful sentence looks like a stack trace.
    assert.equal(res.status, 400, 'a config someone mistyped was reported as a server fault')
    assert.match(
      ((await res.json()) as { error?: string }).error ?? '',
      /cycle "knotted" could never finish — a loop, so nothing in it can ever start: reviewer-a → reviewer-b → reviewer-a/,
    )

    const after = await cyclesNow()
    assert.ok(!after.some((c) => c.name === 'knotted'), 'the loop was stored anyway')
    assert.equal(after.find((c) => c.name === 'nightly')?.cron, '0 3 * * *', 'the sync half-applied')
  })

  test('an edge naming a node that does not exist is refused as well', async () => {
    // Same hang, quieter cause: reviewer-b waits on a key nothing will ever report against.
    const res = await sync(
      {
        dangling: {
          nodes: [{ key: 'reviewer-b', worker: 'reviewer-b' }],
          edges: [{ from: 'triaje', to: 'reviewer-b', onDepFailure: 'block' }],
          onMissed: 'skip',
          enabled: true,
        },
      },
      'c3',
    )
    assert.equal(res.status, 400, 'a config someone mistyped was reported as a server fault')
    assert.match(
      ((await res.json()) as { error?: string }).error ?? '',
      /no node has the key "triaje"/,
    )
  })

  /**
   * The CLI has always refused this before posting, but nothing on the server did, so a
   * payload from an older CLI or from the UI's own sync was stored and only failed when
   * someone pressed run — `startCycleRun` throwing `cycle references unknown worker`,
   * hours later and nowhere near the file that says it.
   */
  test('a cycle naming a worker that does not exist is refused at sync, not at trigger', async () => {
    const res = await sync(
      {
        typo: {
          nodes: [
            { key: 'reviewer-a', worker: 'reviewer-a' },
            { key: 'triage', worker: 'triaje' },
          ],
          edges: [{ from: 'reviewer-a', to: 'triage', onDepFailure: 'block' }],
          onMissed: 'skip',
          enabled: true,
        },
      },
      'c4',
    )
    assert.equal(res.status, 400, 'a cycle pointing at a worker that does not exist was stored')
    assert.match(
      ((await res.json()) as { error?: string }).error ?? '',
      /cycle "typo" refers to worker "triaje", which is not defined/,
    )

    const after = await cyclesNow()
    assert.ok(!after.some((c) => c.name === 'typo'), 'the broken cycle was stored anyway')
    assert.equal(after.find((c) => c.name === 'nightly')?.cron, '0 3 * * *', 'the sync half-applied')
  })

  /**
   * The same refusal reached through the Workers page, which catches its own errors
   * rather than falling through to `app.onError` — the two have to agree, or the fix
   * holds for `ogun project sync` and not for the UI that writes the same file.
   */
  test('a worker whose name a cycle already has is a 400 from the workers route', async () => {
    const res = await h.fetch('/api/workers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectSlug: slug, name: 'nightly', skill: 'review' }),
    })
    assert.equal(res.status, 400, 'a name collision in the file was reported as a server fault')
    assert.match(
      ((await res.json()) as { error?: string }).error ?? '',
      /cycle "nightly" has the same name as a worker — rename one/,
    )

    // Refused before anything is written, so the collision does not also leave a worker
    // row behind for a worker the page just told you it would not create.
    const list = (await (await h.fetch(`/api/workers?project=${slug}`)).json()) as {
      workers: Array<{ worker: { name: string } }>
    }
    assert.ok(
      !list.workers.some((w) => w.worker.name === 'nightly'),
      'the refused worker was inserted anyway',
    )
  })

  test('the cycles block in config.yaml is left exactly as written', async () => {
    const text = await readFile(configPath, 'utf8')
    assert.match(text, /workers: \[reviewer-a, reviewer-b\]/)
    assert.match(text, /then: triage/)
  })
})

/**
 * The same bug as the cycles one above, one block over, and worse.
 *
 * `reindexProject` treats the file as the whole truth and deletes any source the file
 * does not mention — but `ConfigFile` did not carry `sources:` at all, so every UI edit
 * told it there were none. Editing one worker deleted the project's Linear sources: the
 * row, the poll cursor, all of it, while the `sources:` block sat in config.yaml looking
 * healthy.
 *
 * Worse than the cycles case because of what the symptom looks like. A dropped schedule
 * stops a nightly run somebody notices the next morning; a dropped source stops an
 * integration whose only signal is tickets arriving, and nothing arriving is also what a
 * quiet week looks like. It would have been found by someone asking why Linear had gone
 * silent, weeks later.
 */
describe('a ui edit does not disturb the sources in the same file', () => {
  const slug = 'srcs'
  const SOURCE_CONFIG = `project:
  name: ${slug}
  defaultBranch: main

workers:
  scope:
    skill: review

sources:
  tickets:
    kind: linear
    cycle: scope
    team: ENG
    pollMinutes: 7
    filter:
      status: [Todo]
`

  let h: Harness
  let root = ''

  // Scoped to this project: the harness database is shared across the describes in this
  // file, so an unscoped select picks up another one's rows and tests something else.
  const projectId = async (): Promise<string> =>
    (await h.db.query.projects.findFirst({ where: eq(schema.projects.slug, slug) }))!.id

  const sourcesNow = async (): Promise<string[]> =>
    (await h.db.select().from(schema.sources))
      .filter((s) => s.projectId === id)
      .map((s) => s.name)
      .sort()

  let id = ''

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ogun-srcs-'))
    await mkdir(join(root, '.ogun'), { recursive: true })
    await writeFile(join(root, '.ogun', 'config.yaml'), SOURCE_CONFIG)
    // A skill on disk, or the worker edit is refused before it reaches the file.
    await mkdir(join(root, '.agents', 'skills', 'review'), { recursive: true })
    await writeFile(
      join(root, '.agents', 'skills', 'review', 'SKILL.md'),
      '---\nname: review\ndescription: a review skill\n---\n\nReview the code.\n',
    )
    const mapPath = join(root, 'projects.json')
    await writeFile(mapPath, JSON.stringify({ projects: { [slug]: root } }))
    h = await startHarness(createLocalConfigStore(mapPath))
    await h.fetch(`/api/projects/${slug}/sync-local`, { method: 'POST' })
    id = await projectId()
  })

  after(async () => {
    await h.stop()
  })

  test('the source survives a worker edit, with its cursor', async () => {
    assert.deepEqual(await sourcesNow(), ['tickets'], 'indexed by the sync')

    // A cursor, so the test can tell "survived" from "deleted and recreated" — the second
    // would re-poll immediately and spend a rate limit on every keystroke.
    const polledAt = new Date('2026-01-01T00:00:00.000Z')
    await h.db
      .update(schema.sources)
      .set({ lastPolledAt: polledAt })
      .where(eq(schema.sources.projectId, id))

    const worker = await h.db.query.workers.findFirst({
      where: and(eq(schema.workers.projectId, id), eq(schema.workers.name, 'scope')),
    })
    assert.ok(worker, 'this project has the worker the edit is about')
    const res = await h.fetch(`/api/workers/${worker.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    })
    assert.equal(res.status, 200, await res.text())

    assert.deepEqual(await sourcesNow(), ['tickets'], 'the source is still there')
    const row = await h.db.query.sources.findFirst({
      where: eq(schema.sources.projectId, id),
    })
    assert.equal(row?.lastPolledAt?.toISOString(), polledAt.toISOString(), 'and so is its cursor')
    // The definition came back off the file rather than being invented by the edit.
    assert.equal((row?.config as { pollMinutes: number }).pollMinutes, 7)
  })
})
