import { strict as assert } from 'node:assert'
import { after, before, describe, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { schema } from '@ogun/core/db'
import { startCycleRun } from '../src/foreman/cycles.ts'
import { startHarness, truncate } from './harness.ts'

/**
 * An unbuilt project image is a job that waits, not a run that failed.
 *
 * What happened before this: a modifier job for a project whose image nobody had built on
 * the claiming machine was handed out like any other. The runner took it, created a `runs`
 * row, spent an attempt, started the pipeline, and `provision()` threw — "image
 * ogun/project-x:latest is not present — build it with `ogun image build`". True, and
 * filed as a verdict on a patch that had not been written yet. Then it happened again on
 * the next poll, and again, until the failure breaker opened on a worker that had never
 * run a single time.
 *
 * The fix is not to build the image at claim time; §4.6 and ADR-0016 are deliberate that
 * images are built at `ogun project add` and never at 2am, because a nightly that builds
 * first is a nightly that fails on a bad network. The fix is to stop handing out work no
 * machine here can do, through the mechanism that already exists for exactly that —
 * `jobs.requires <@ runners.labels` — and to make the wait legible everywhere a person
 * would look for it.
 *
 * Which is the half this file is really about. A queued job nothing can claim is its own
 * silent failure, so every surface that already explains an unmet label has to explain
 * this one: the Runs page (`reach: unmatched`, naming the label), `ogun project sync`, and
 * the response to a manual trigger. The claim refusal without those would be a quieter
 * version of the same bug.
 */
describe('a modifier waits for a machine that has its project image', () => {
  let h: Awaited<ReturnType<typeof startHarness>>
  const slug = 'imaged'
  const label = `project-image:${slug}`

  const sync = (workers: Record<string, unknown>) =>
    h.fetch('/api/projects/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        slug,
        defaultBranch: 'main',
        configHash: `h-${Math.random()}`,
        workers,
        policies: { maxConcurrentModifiers: 1, failureBreakerThreshold: 3 },
        skills: [{ name: 'fix', sourcePath: '.agents/skills/fix', versionHash: 'sv1' }],
      }),
    })

  const worker = (over: Record<string, unknown> = {}) => ({
    skill: 'fix',
    runtime: 'claude',
    model: 'worker',
    permissions: 'modifier',
    sandbox: 'container',
    onMissed: 'skip',
    enabled: true,
    timeoutMs: 600_000,
    ...over,
  })

  /**
   * A registered machine, up now. Inserted or re-labelled rather than inserted twice,
   * because "the same machine, once it has built the image" is the case these tests turn
   * on and a second row would be a second machine — which is a different situation with
   * the same symptom.
   */
  const register = async (name: string, labels: string[]) => {
    const existing = await h.db.query.runners.findFirst({ where: eq(schema.runners.name, name) })
    if (existing) {
      await h.db
        .update(schema.runners)
        .set({ labels, lastSeenAt: new Date() })
        .where(eq(schema.runners.id, existing.id))
      return
    }
    await h.db
      .insert(schema.runners)
      .values({ name, labels, pending: false, lastSeenAt: new Date() })
  }

  /**
   * Readiness is passed rather than probed. It answers a different question — whether the
   * *repository* has a `.ogun/Dockerfile` and a `tests.command` — and it reads the control
   * plane's own disk, which a test has no copy of. The whole point here is that a project
   * can pass readiness (the Dockerfile is committed) and still have no image on the
   * machine, which is the case that cost a run.
   */
  const queue = async (workerName: string) => {
    const cycle = await h.db.query.cycles.findFirst({ where: eq(schema.cycles.name, workerName) })
    assert.ok(cycle, `no cycle for ${workerName}`)
    const { jobIds } = await startCycleRun(h.db, {
      cycleId: cycle.id,
      trigger: 'test',
      modifierReadiness: { ready: true },
    })
    const [job] = await h.db.select().from(schema.jobs).where(eq(schema.jobs.id, jobIds[0]!))
    return job!
  }

  const claim = async (runnerName: string, labels: string[]) => {
    const res = await h.fetch('/api/jobs/claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runnerName, labels, capacity: 4 }),
    })
    return ((await res.json()) as { jobs: Array<{ jobId: string }> }).jobs
  }

  const pending = async () => {
    const res = await h.fetch('/api/runs?limit=50')
    return (await res.json()) as {
      pending: Array<{ requires: string[]; reach: string; missing: string[] }>
    }
  }

  const reset = async () => {
    await truncate(h.db)
    await h.db.insert(schema.projects).values({ slug, defaultBranch: 'main' })
  }

  before(async () => {
    h = await startHarness()
    await reset()
  })

  after(async () => {
    await truncate(h.db)
    await h.stop()
  })

  /**
   * The requirement on the row the claim query reads, keyed on the project slug — the only
   * name both ends can see (`projectImage`). A requirement derived from anything else, a
   * checkout directory in particular, is the drift that had the builder and the runner
   * naming two different images.
   */
  test('the job asks for its own project image alongside the labels it always asked for', async () => {
    await reset()
    await sync({ fixer: worker() })
    const job = await queue('fixer')
    assert.deepEqual(job.requires, ['claude', 'docker', label])
  })

  /**
   * The gate itself, and the assertion that matters most: no `runs` row. The old behaviour
   * is not merely "the job failed" — it is that admission consumed the budget at claim, so
   * a machine that was never ready spent an attempt and left a failed run in the ledger
   * for a patch that was never attempted.
   */
  test('a machine without the image is not offered the job, and spends no attempt on it', async () => {
    await register('plain', ['claude', 'docker'])
    assert.deepEqual(await claim('plain', ['claude', 'docker']), [])

    const [job] = await h.db.select().from(schema.jobs)
    assert.equal(job?.state, 'queued', 'the work is still waiting, not thrown away')
    assert.equal(job?.attempts, 0)
    assert.deepEqual(await h.db.select().from(schema.runs), [], 'no run was recorded')
  })

  /**
   * And the same machine takes it once it has built the image, with nothing else changing
   * — no re-sync, no new job, no restart. Otherwise the test above would pass just as well
   * against a queue that hands out nothing at all.
   */
  test('the same machine takes the job once it holds the image', async () => {
    await register('plain', ['claude', 'docker', label])
    const claimed = await claim('plain', ['claude', 'docker', label])
    assert.equal(claimed.length, 1)
  })

  /**
   * The operator's question — "why is nothing running?" — answered without opening a run.
   *
   * `unmatched` rather than a bare `queued`, and the label named rather than "nothing can
   * run this": the label says which project and the prefix says what to do about it, which
   * is what sends somebody to `ogun image build` instead of to a Runners page where every
   * machine is green and correct.
   */
  test('the queue says the image is what is missing, not that the job is merely queued', async () => {
    await reset()
    await register('plain', ['claude', 'docker'])
    await sync({ fixer: worker() })
    await queue('fixer')

    const [row] = (await pending()).pending
    assert.equal(row?.reach, 'unmatched')
    assert.deepEqual(row?.missing, [label])
  })

  /**
   * The same fact at the moment somebody adds the worker, which is the only surface that
   * reaches a person who never opens the UI — a headless control plane with a nightly
   * cycle being the case this is all for.
   *
   * The reviewer in the same file is the control: it runs in `ogun/base`, so a fleet with
   * no project image anywhere is a perfectly good fleet for it, and warning about it would
   * teach somebody to skim this list.
   */
  test('sync names the unbuilt image, and says nothing about the workers that do not need it', async () => {
    await reset()
    await register('plain', ['claude', 'docker'])

    const res = await sync({
      fixer: worker(),
      reviewer: worker({ permissions: 'reviewer' }),
    })
    const body = (await res.json()) as {
      unmetRequirements: Array<{ worker: string; missing: string[] }>
    }
    assert.deepEqual(body.unmetRequirements, [{ worker: 'fixer', missing: [label] }])
  })
})
