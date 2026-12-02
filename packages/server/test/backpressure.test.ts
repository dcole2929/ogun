import { strict as assert } from 'node:assert'
import { after, before, describe, test } from 'node:test'
import { and, eq } from 'drizzle-orm'
import { schema } from '@ogun/core/db'
import { startCycleRun } from '../src/foreman/cycles.ts'
import { finalizeRun } from '../src/foreman/finalize.ts'
import { WITHHOLD_AFTER_BATCHES } from '../src/foreman/backpressure.ts'
import { startHarness, truncate } from './harness.ts'

/**
 * The other end of the wait.
 *
 * A job whose `requires` no runner advertises is never offered to anything, so it stays
 * `queued` — and it should: a runner is restarting, an image is mid-build, somebody is
 * about to run `ogun image build`, and throwing the night's work away for a gap that closes
 * before lunch is worse than the wait. Keeping it is the behaviour these tests protect
 * first.
 *
 * What was unbounded is the schedule. Nothing drains that queue and cron keeps adding to
 * it, so a project whose image nobody builds grows a job a night forever with nothing but
 * the queue depth to show for it. The brake stops the *filling*, not the queue, and the
 * tests are weighted accordingly: more of them assert that nothing happened than assert
 * that something did, because every one of those is a night's work the brake must not
 * interfere with.
 */
describe('a queue nothing can drain stops being filled', () => {
  let h: Awaited<ReturnType<typeof startHarness>>
  const slug = 'brake'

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
        skills: [{ name: 'review', sourcePath: '.agents/skills/review', versionHash: 'sv1' }],
      }),
    })

  const worker = (over: Record<string, unknown> = {}) => ({
    skill: 'review',
    runtime: 'claude',
    model: 'worker',
    permissions: 'reviewer',
    sandbox: 'container',
    onMissed: 'skip',
    enabled: true,
    timeoutMs: 600_000,
    ...over,
  })

  const register = (name: string, labels: string[], secondsAgo = 0) =>
    h.db.insert(schema.runners).values({
      name,
      labels,
      pending: false,
      lastSeenAt: new Date(Date.now() - secondsAgo * 1000),
    })

  const cycleNamed = async (name: string) => {
    const cycle = await h.db.query.cycles.findFirst({ where: eq(schema.cycles.name, name) })
    assert.ok(cycle, `no cycle for ${name}`)
    return cycle
  }

  /** A batch the way cron produces one: unattended, so the brake applies. */
  const nightly = async (name: string) =>
    startCycleRun(h.db, { cycleId: (await cycleNamed(name)).id, trigger: 'cron' })

  const jobsOf = (cycleRunId: string) =>
    h.db.select().from(schema.jobs).where(eq(schema.jobs.cycleRunId, cycleRunId))

  const coverageFor = async (cycleRunId: string, workerName: string) =>
    (
      await h.db
        .select()
        .from(schema.coverage)
        .where(
          and(
            eq(schema.coverage.cycleRunId, cycleRunId),
            eq(schema.coverage.workerName, workerName),
          ),
        )
    )[0]

  const queuedCount = async () =>
    (
      await h.db
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.state, 'queued'))
    ).length

  /**
   * End a node the way a runner does — a claim, a run row, and `finalizeRun` — because the
   * release pass this exercises is reached from exactly there and nowhere else. Setting the
   * job state by hand would test a release nothing in production performs.
   */
  const end = async (
    cycleRunId: string,
    nodeKey: string,
    verdict: 'approved' | 'declined',
  ): Promise<void> => {
    const [job] = (await jobsOf(cycleRunId)).filter((j) => j.nodeKey === nodeKey)
    assert.ok(job, `no ${nodeKey} job`)
    await h.db
      .update(schema.jobs)
      .set({ claimedAt: new Date() })
      .where(eq(schema.jobs.id, job.id))
    const [run] = await h.db
      .insert(schema.runs)
      .values({ jobId: job.id, runnerName: 'test' })
      .returning()
    const reason = 'the ticket names no behaviour to change'
    await finalizeRun(h.db, {
      runId: run!.id,
      outcome: verdict,
      ...(verdict === 'declined' ? { detail: reason } : {}),
      gates: [{ name: 'verdict', method: 'tool', passed: true }],
      ...(verdict === 'declined'
        ? { findings: { findings: [], scope: { verdict: 'decline' as const, reason } } }
        : {}),
      coverage:
        verdict === 'declined'
          ? { outcome: 'declined' as const, reason }
          : { outcome: 'clean' as const },
      artifacts: [],
    })
  }

  const succeed = (cycleRunId: string, nodeKey: string) => end(cycleRunId, nodeKey, 'approved')
  const decline = (cycleRunId: string, nodeKey: string) => end(cycleRunId, nodeKey, 'declined')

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
   * The case this exists for: an unbuilt project image, nightly. The first batches queue
   * and are kept — that is the trade §4.3 makes deliberately — and the batch after the
   * threshold is not created, with a row that names the label, the count and the command.
   */
  test('batches queue and are kept, and then stop being created', async () => {
    await reset()
    await register('wsl', ['claude', 'docker'])
    await sync({ nightly: worker({ requires: ['project-image:brake'] }) })

    const kept: string[] = []
    for (let night = 0; night < WITHHOLD_AFTER_BATCHES; night++) {
      const { cycleRunId } = await nightly('nightly')
      const [job] = await jobsOf(cycleRunId)
      assert.equal(job?.state, 'queued', `night ${night + 1} is work worth saving`)
      assert.equal((await coverageFor(cycleRunId, 'nightly'))?.outcome, 'pending')
      kept.push(cycleRunId)
    }

    const { cycleRunId } = await nightly('nightly')
    const [withheld] = await jobsOf(cycleRunId)
    assert.equal(withheld?.state, 'skipped', 'the fourth copy of a job that cannot start')

    const row = await coverageFor(cycleRunId, 'nightly')
    assert.equal(row?.outcome, 'withheld')
    assert.equal(row?.ran, false)
    assert.match(row?.reason ?? '', /project-image:brake/)
    assert.match(row?.reason ?? '', new RegExp(`${WITHHOLD_AFTER_BATCHES} batches`))
    assert.match(row?.reason ?? '', /ogun image build \./)
    assert.doesNotMatch(
      row?.reason ?? '',
      /--labels/,
      'an image nobody built is not a label somebody forgot to declare',
    )

    // The point of the whole design: what was already queued is still queued. The brake
    // stops the filling, and never drains.
    for (const cycleRunId of kept) {
      const [job] = await jobsOf(cycleRunId)
      assert.equal(job?.state, 'queued', 'saved work stays saved')
    }
    assert.equal(await queuedCount(), WITHHOLD_AFTER_BATCHES, 'bounded, not emptied')
  })

  /**
   * The case any count of unclaimed jobs gets wrong, and the reason the brake reads
   * `reach.ts`'s verdict rather than a queue depth. A runner that is restarting, rebuilt or
   * asleep still advertises its labels, so its jobs are `offline` — a fact about the fleet's
   * uptime that resolves itself — and no number of batches converts that into a halt.
   */
  test('a fleet that is merely offline never trips it, however many batches wait', async () => {
    await reset()
    await register('wsl', ['claude', 'docker'], 600)
    await sync({ nightly: worker() })

    for (let night = 0; night < WITHHOLD_AFTER_BATCHES + 2; night++) {
      const { cycleRunId } = await nightly('nightly')
      const [job] = await jobsOf(cycleRunId)
      assert.equal(job?.state, 'queued', `night ${night + 1} is waiting for a machine, not halted`)
      assert.equal((await coverageFor(cycleRunId, 'nightly'))?.outcome, 'pending')
    }
  })

  /**
   * The fix taking effect. Somebody builds the image, the runner advertises it on its next
   * poll, and the brake is gone with nothing to reset — there is no latch, because the
   * condition was never stored. The backlog is claimable in the same breath.
   */
  test('the brake clears itself the moment a machine advertises the label', async () => {
    await reset()
    await register('wsl', ['claude', 'docker'])
    await sync({ nightly: worker({ requires: ['project-image:brake'] }) })
    // The nights that queue, and then one that does not.
    for (let night = 0; night < WITHHOLD_AFTER_BATCHES; night++) await nightly('nightly')
    const halted = await nightly('nightly')
    assert.equal((await jobsOf(halted.cycleRunId))[0]?.state, 'skipped')

    await h.db
      .update(schema.runners)
      .set({ labels: ['claude', 'docker', 'project-image:brake'], lastSeenAt: new Date() })
      .where(eq(schema.runners.name, 'wsl'))

    const after = await nightly('nightly')
    assert.equal(
      (await jobsOf(after.cycleRunId))[0]?.state,
      'queued',
      'no human had to clear anything',
    )

    /**
     * And the batches that were saved are what the fix was for: every one of them is now
     * something a machine can take. Asserted on the queue's own verdict rather than on how
     * many a claim hands back — `maxConcurrentJobs` is a property of the machine and caps a
     * single poll at two, which is a different mechanism and not this one's business.
     */
    const res = await h.fetch('/api/runs?limit=50')
    const { pending } = (await res.json()) as {
      pending: Array<{ job: { state: string }; reach: string }>
    }
    assert.equal(
      pending.length,
      WITHHOLD_AFTER_BATCHES + 1,
      'the saved batches plus tonight — and nothing for the night that was withheld, which ' +
        'was never created rather than created and lost',
    )
    assert.deepEqual(
      [...new Set(pending.map((p) => p.reach))],
      ['claimable'],
      'every saved night is runnable now',
    )
  })

  /**
   * A person pressing run is never braked. They have just done something about it and want
   * to see whether it took; answering them "withheld" is how a guard gets switched off for
   * good. Asserted through the route, because `byHand` is only true in one place and a test
   * that passed the flag itself would assert nothing about that.
   */
  test('ogun trigger still works against a braked project', async () => {
    await reset()
    await register('wsl', ['claude', 'docker'])
    await sync({ nightly: worker({ requires: ['project-image:brake'] }) })
    for (let night = 0; night < WITHHOLD_AFTER_BATCHES + 1; night++) await nightly('nightly')
    assert.equal((await jobsOf((await nightly('nightly')).cycleRunId))[0]?.state, 'skipped')

    const res = await h.fetch('/api/trigger', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectSlug: slug, worker: 'nightly' }),
    })
    const body = (await res.json()) as {
      jobs: Array<{ state: string; reach: string; missing: string[] }>
    }
    assert.equal(body.jobs[0]?.state, 'queued', 'the operator asked for this one')
    // And they are told the truth about it, which is the surface that already existed.
    assert.equal(body.jobs[0]?.reach, 'unmatched')
    assert.deepEqual(body.jobs[0]?.missing, ['project-image:brake'])
  })

  /**
   * The brake withholds a node, not a run. A nightly whose modifier waits on an unbuilt
   * image and whose reviewer runs in `ogun/base` keeps reviewing — halting work that was
   * succeeding would be a larger hole than the one being filled.
   */
  test('a node the fleet can serve is untouched by a label that is backed up', async () => {
    await reset()
    await register('wsl', ['claude', 'docker'])
    await sync({
      'needs-image': worker({ requires: ['project-image:brake'] }),
      reviewer: worker(),
    })
    for (let night = 0; night < WITHHOLD_AFTER_BATCHES + 1; night++) await nightly('needs-image')

    // A two-node graph: the braked worker and a reviewer with no unmet requirement.
    const cycle = await cycleNamed('needs-image')
    await h.db
      .update(schema.cycles)
      .set({
        definition: {
          nodes: [
            { key: 'needs-image', worker: 'needs-image' },
            { key: 'reviewer', worker: 'reviewer' },
          ],
          edges: [],
        },
      })
      .where(eq(schema.cycles.id, cycle.id))

    const { cycleRunId } = await startCycleRun(h.db, { cycleId: cycle.id, trigger: 'cron' })
    const states = Object.fromEntries((await jobsOf(cycleRunId)).map((j) => [j.nodeKey, j.state]))
    assert.deepEqual(states, { 'needs-image': 'skipped', reviewer: 'queued' })
    assert.equal((await coverageFor(cycleRunId, 'reviewer'))?.outcome, 'pending')
  })

  /**
   * One batch of four modifiers on one unbuilt image is one occasion of the problem, not
   * four. Counting jobs would halt a wide cycle on its first night, before the fact had
   * repeated even once — and the first repeat is exactly the ambiguous case the threshold
   * exists to wait out.
   */
  test('a wide cycle does not trip the brake on itself', async () => {
    await reset()
    await register('wsl', ['claude', 'docker'])
    await sync({
      'mod-a': worker({ requires: ['project-image:brake'] }),
      'mod-b': worker({ requires: ['project-image:brake'] }),
      'mod-c': worker({ requires: ['project-image:brake'] }),
      'mod-d': worker({ requires: ['project-image:brake'] }),
    })

    const cycle = await cycleNamed('mod-a')
    await h.db
      .update(schema.cycles)
      .set({
        definition: {
          nodes: (['mod-a', 'mod-b', 'mod-c', 'mod-d'] as const).map((k) => ({
            key: k,
            worker: k,
          })),
          edges: [],
        },
      })
      .where(eq(schema.cycles.id, cycle.id))

    const { cycleRunId } = await startCycleRun(h.db, { cycleId: cycle.id, trigger: 'cron' })
    const states = (await jobsOf(cycleRunId)).map((j) => j.state)
    assert.deepEqual(states, ['queued', 'queued', 'queued', 'queued'])
  })

  /**
   * Per label, not per worker: one unbuilt image is one fact with one fix however many
   * workers it stops. Counting per worker would hold the threshold *each*, which is the pile
   * the brake exists to cap, rebuilt by a wide config.
   */
  test('a second worker waiting on the same label is braked by the first one’s batches', async () => {
    await reset()
    await register('wsl', ['claude', 'docker'])
    await sync({
      first: worker({ requires: ['project-image:brake'] }),
      second: worker({ requires: ['project-image:brake'] }),
    })
    for (let night = 0; night < WITHHOLD_AFTER_BATCHES; night++) await nightly('first')

    const { cycleRunId } = await nightly('second')
    assert.equal((await jobsOf(cycleRunId))[0]?.state, 'skipped')
    assert.equal((await coverageFor(cycleRunId, 'second'))?.outcome, 'withheld')

    // A different unmet label has its own count and is nowhere near it, so the brake has no
    // opinion about it yet.
    await sync({
      first: worker({ requires: ['project-image:brake'] }),
      second: worker({ requires: ['project-image:brake'] }),
      gpu: worker({ requires: ['gpu'] }),
    })
    const other = await nightly('gpu')
    assert.equal((await jobsOf(other.cycleRunId))[0]?.state, 'queued')
  })

  /**
   * A control plane nobody has joined a runner to, which the brake deliberately has no
   * opinion about.
   *
   * There *every* label is unadvertised, including the `claude` and `docker` every worker
   * carries, so a per-label brake would halt every schedule on the box and write rows
   * blaming labels nobody forgot to declare. It is one fact with one fix — `ogun runner
   * init` — and `ogun project sync` and the Runs page both already say it off
   * `registeredRunners`. This test exists because the first draft did trip here, and the
   * sentence it produced sent a reader to put a label on a machine that does not exist.
   */
  test('an empty fleet is a different problem, and the brake stands aside', async () => {
    await reset()
    await sync({ nightly: worker() })

    for (let night = 0; night < WITHHOLD_AFTER_BATCHES + 2; night++) {
      const { cycleRunId } = await nightly('nightly')
      assert.equal((await jobsOf(cycleRunId))[0]?.state, 'queued')
      assert.equal((await coverageFor(cycleRunId, 'nightly'))?.outcome, 'pending')
    }
  })

  /**
   * **The pipeline case, and the reason the brake is asked twice.**
   *
   * `startCycleRun` only ever hands the queue a graph's entry nodes. In a ticket pipeline
   * the work with the hard requirement is behind them — `implement` needs the project image,
   * `scope` and `plan` do not — so a brake that only ran at creation would leave the
   * accumulation that actually happens untouched: scope succeeds every night, spends an
   * agent run, and queues one more `implement` nothing can claim.
   *
   * At creation the dependent is `blocked` and nothing is judged, because the queue three
   * hours from now is not the queue being read. At release it is judged, and withheld.
   */
  test('a dependent node is judged when it is released, not when the graph is written', async () => {
    await reset()
    await register('wsl', ['claude', 'docker'])
    await sync({
      backlog: worker({ requires: ['project-image:brake'] }),
      scope: worker(),
      implement: worker({ requires: ['project-image:brake'] }),
    })
    for (let night = 0; night < WITHHOLD_AFTER_BATCHES; night++) await nightly('backlog')

    const cycle = await cycleNamed('scope')
    await h.db
      .update(schema.cycles)
      .set({
        definition: {
          nodes: [
            { key: 'scope', worker: 'scope' },
            { key: 'implement', worker: 'implement' },
          ],
          edges: [{ from: 'scope', to: 'implement', onDepFailure: 'block' }],
        },
      })
      .where(eq(schema.cycles.id, cycle.id))

    const { cycleRunId } = await startCycleRun(h.db, { cycleId: cycle.id, trigger: 'cron' })
    const atCreation = Object.fromEntries(
      (await jobsOf(cycleRunId)).map((j) => [j.nodeKey, j.state]),
    )
    assert.deepEqual(atCreation, { scope: 'queued', implement: 'blocked' })

    await succeed(cycleRunId, 'scope')

    const released = Object.fromEntries((await jobsOf(cycleRunId)).map((j) => [j.nodeKey, j.state]))
    assert.deepEqual(released, { scope: 'succeeded', implement: 'skipped' })
    const row = await coverageFor(cycleRunId, 'implement')
    assert.equal(row?.outcome, 'withheld')
    assert.match(row?.reason ?? '', /project-image:brake/)
  })

  /**
   * And the brake must never be able to overwrite the sentence about the work.
   *
   * A node whose dependency declined has to read "dependency scope declined the work" — a
   * decision, already explained on its own row — even on a project whose queue is backed up
   * to the eyebrows. Telling that reader to go and build an image would send them to fix a
   * machine over a ticket Ogun deliberately turned down.
   */
  test('a dependency that declined is still the sentence on the node behind it', async () => {
    await reset()
    await register('wsl', ['claude', 'docker'])
    await sync({
      backlog: worker({ requires: ['project-image:brake'] }),
      scope: worker(),
      implement: worker({ requires: ['project-image:brake'] }),
    })
    for (let night = 0; night < WITHHOLD_AFTER_BATCHES; night++) await nightly('backlog')

    const cycle = await cycleNamed('scope')
    await h.db
      .update(schema.cycles)
      .set({
        definition: {
          nodes: [
            { key: 'scope', worker: 'scope' },
            { key: 'implement', worker: 'implement' },
          ],
          edges: [{ from: 'scope', to: 'implement', onDepFailure: 'block' }],
        },
      })
      .where(eq(schema.cycles.id, cycle.id))

    const { cycleRunId } = await startCycleRun(h.db, { cycleId: cycle.id, trigger: 'cron' })
    await decline(cycleRunId, 'scope')

    const row = await coverageFor(cycleRunId, 'implement')
    assert.equal(row?.outcome, 'blocked')
    assert.match(row?.reason ?? '', /dependency scope declined the work/)
  })

  /**
   * The by-hand exemption, at the moment the person who asked is gone.
   *
   * A release is driven by a job reporting, hours later, and the only witness to who started
   * the batch is `cycle_runs.trigger`. A pipeline somebody triggered by hand has to finish
   * the way they expected it to, so the brake reads that column and stands aside.
   */
  test('a release inside a run a person asked for is not braked', async () => {
    await reset()
    await register('wsl', ['claude', 'docker'])
    await sync({
      backlog: worker({ requires: ['project-image:brake'] }),
      scope: worker(),
      implement: worker({ requires: ['project-image:brake'] }),
    })
    for (let night = 0; night < WITHHOLD_AFTER_BATCHES; night++) await nightly('backlog')

    const cycle = await cycleNamed('scope')
    await h.db
      .update(schema.cycles)
      .set({
        definition: {
          nodes: [
            { key: 'scope', worker: 'scope' },
            { key: 'implement', worker: 'implement' },
          ],
          edges: [{ from: 'scope', to: 'implement', onDepFailure: 'block' }],
        },
      })
      .where(eq(schema.cycles.id, cycle.id))

    const { cycleRunId } = await startCycleRun(h.db, {
      cycleId: cycle.id,
      trigger: 'manual',
      byHand: true,
    })
    await succeed(cycleRunId, 'scope')

    const [implement] = (await jobsOf(cycleRunId)).filter((j) => j.nodeKey === 'implement')
    assert.equal(implement?.state, 'queued', 'their pipeline finishes the way they expected')
  })

  /**
   * Admission speaks first. A worker with its own problem — disabled here, a breaker or a
   * lapsed credential in production — must be reported as that problem: somebody sent to a
   * machine to install a capability this worker could still not use has been sent to the
   * wrong place.
   */
  test('a worker with a problem of its own is refused, not withheld', async () => {
    await reset()
    await register('wsl', ['claude', 'docker'])
    await sync({ nightly: worker({ requires: ['project-image:brake'] }) })
    for (let night = 0; night < WITHHOLD_AFTER_BATCHES + 1; night++) await nightly('nightly')

    await sync({ nightly: worker({ requires: ['project-image:brake'], enabled: false }) })
    const { cycleRunId } = await nightly('nightly')
    const row = await coverageFor(cycleRunId, 'nightly')
    assert.equal(row?.outcome, 'refused')
    assert.match(row?.reason ?? '', /disabled/)
  })
})
