import { strict as assert } from 'node:assert'
import { after, before, beforeEach, describe, test } from 'node:test'
import { and, eq } from 'drizzle-orm'
import { schema } from '@ogun/core/db'
import { startHarness } from './harness.ts'
import { resetBreaker } from '../src/foreman/admission.ts'
import { releaseDependents, startCycleRun } from '../src/foreman/cycles.ts'
import { finalizeRun } from '../src/foreman/finalize.ts'
import { rerunRun } from '../src/foreman/rerun.ts'

/**
 * Running a failed job again — and, as hard, refusing to.
 *
 * The case this exists for is on record: a `revise` run died on a missing project image,
 * the operator built the image, and there was no way to ask for the work again. The ticket
 * had been emitted and `source_emissions` is at most once per ticket forever, so the only
 * honest answer is to repeat the job that already exists rather than to emit a second
 * time. Half of these tests are therefore about what *stays the same* — the emission row,
 * the prompt, the pull request the job was revising — and the other half about the two
 * things that must be refused.
 */
describe('running a finished job again', () => {
  let h: Awaited<ReturnType<typeof startHarness>>
  let db: Awaited<ReturnType<typeof startHarness>>['db']
  const slug = `rerun-${Date.now()}`
  let projectId = ''
  let cycleId = ''
  const workerIds = new Map<string, string>()

  /** scope → plan → implement: the chain a ticket runs through (§4.13). */
  const CHAIN = {
    nodes: [
      { key: 'scope', worker: 'scope' },
      { key: 'plan', worker: 'plan' },
      { key: 'implement', worker: 'implement' },
    ],
    edges: [
      { from: 'scope', to: 'plan', onDepFailure: 'block' },
      { from: 'plan', to: 'implement', onDepFailure: 'block' },
    ],
    onMissed: 'skip',
    enabled: true,
  }

  before(async () => {
    h = await startHarness()
    db = h.db
    const [p] = await db.insert(schema.projects).values({ slug }).returning()
    projectId = p!.id

    for (const name of ['scope', 'plan', 'implement']) {
      const [w] = await db
        .insert(schema.workers)
        .values({
          projectId,
          name,
          skillRef: name,
          runtime: 'claude',
          versionHash: 'v1',
          config: {},
        })
        .returning()
      workerIds.set(name, w!.id)
    }

    const [c] = await db
      .insert(schema.cycles)
      .values({ projectId, name: 'ticket', definition: CHAIN })
      .returning()
    cycleId = c!.id
  })

  after(async () => {
    await db.delete(schema.projects).where(eq(schema.projects.id, projectId))
    await h.stop()
  })

  beforeEach(async () => {
    /**
     * Each test starts from a project whose workers admission will take, because a re-run
     * asks admission again — which is the feature and is also what makes these tests
     * share state. Every `attempt` below reports `error`, so three tests in sequence open
     * the failure breaker on one worker and the fourth is refused for a reason that
     * belongs to the third. That the breaker *does* refuse a re-run is asserted on
     * purpose, once, in its own test.
     */
    for (const id of workerIds.values()) {
      await db.update(schema.workers).set({ enabled: true }).where(eq(schema.workers.id, id))
      await resetBreaker(db, id)
    }
  })

  const jobAt = async (cycleRunId: string, nodeKey: string) => {
    const [job] = await db
      .select()
      .from(schema.jobs)
      .where(and(eq(schema.jobs.cycleRunId, cycleRunId), eq(schema.jobs.nodeKey, nodeKey)))
    return job!
  }

  const coverageFor = async (cycleRunId: string, workerName: string) => {
    const [row] = await db
      .select()
      .from(schema.coverage)
      .where(
        and(
          eq(schema.coverage.cycleRunId, cycleRunId),
          eq(schema.coverage.workerName, workerName),
        ),
      )
    return row
  }

  /** One attempt at a node, ended however the caller says. */
  const attempt = async (
    cycleRunId: string,
    nodeKey: string,
    report: Partial<Parameters<typeof finalizeRun>[1]> = {},
  ) => {
    const job = await jobAt(cycleRunId, nodeKey)
    const [run] = await db
      .insert(schema.runs)
      .values({ jobId: job.id, runnerName: 'test' })
      .returning()
    await finalizeRun(db, {
      runId: run!.id,
      outcome: 'error',
      detail: 'image ogun/project-x:latest is not present',
      gates: [],
      coverage: { outcome: 'errored', reason: 'the image was missing' },
      artifacts: [],
      ...report,
    })
    await releaseDependents(db, cycleRunId)
    return { job, runId: run!.id }
  }

  /**
   * A cycle run as a source makes one: the ticket's words appended to each node's prompt,
   * and an emission row claiming the ticket. Written directly rather than by polling
   * Linear — `sources.test.ts` is where the poll is tested; what matters here is the
   * ledger's shape.
   */
  const fromTicket = async (key: string) => {
    const { cycleRunId } = await startCycleRun(db, {
      cycleId,
      trigger: 'source:tickets',
      promptContext: Object.fromEntries(
        CHAIN.nodes.map((n) => [n.key, `-----BEGIN TICKET-----\n${key}: do the thing`]),
      ),
    })
    await db.insert(schema.sourceEmissions).values({
      projectId,
      sourceName: 'tickets',
      externalId: `uuid-of-${key}`,
      externalKey: key,
      digest: 'digest',
      cycleRunId,
      changeRequest: { repo: 'o/r', number: 42, branch: 'ogun/implement/abc', headSha: 'deadbeef' },
    })
    return cycleRunId
  }

  test('the failed job is queued again, in the cycle run it already had', async () => {
    const cycleRunId = await fromTicket('ENG-1')
    const before = await attempt(cycleRunId, 'scope')
    assert.equal((await jobAt(cycleRunId, 'scope')).state, 'failed')

    const result = await rerunRun(db, before.runId)
    assert.equal(result.ok, true)
    assert.equal(result.ok && result.cycleRunId, cycleRunId, 'no second cycle run')
    assert.equal(result.ok && result.jobId, before.job.id, 'the same job, not a new one')

    const job = await jobAt(cycleRunId, 'scope')
    assert.equal(job.state, 'queued')
    assert.equal(job.claimedBy, null, 'a queued job must not still name the machine that failed')
    assert.equal(job.claimedAt, null)
    assert.equal(
      job.prompt,
      before.job.prompt,
      "the ticket's words are in the prompt, frozen at creation — a re-run must not rebuild it",
    )

    // The attempt that failed is still on record. The point of repeating a job is not to
    // forget that it broke.
    const runs = await db.select().from(schema.runs).where(eq(schema.runs.jobId, job.id))
    assert.equal(runs.length, 1)
    assert.equal(runs[0]?.outcome, 'error')
    assert.match(runs[0]?.detail ?? '', /image ogun\/project-x:latest/)
  })

  test('the emission ledger is not written to at all', async () => {
    const cycleRunId = await fromTicket('ENG-2')
    const { runId } = await attempt(cycleRunId, 'scope')

    const [emissionBefore] = await db
      .select()
      .from(schema.sourceEmissions)
      .where(eq(schema.sourceEmissions.externalId, 'uuid-of-ENG-2'))

    assert.equal((await rerunRun(db, runId)).ok, true)

    const after = await db
      .select()
      .from(schema.sourceEmissions)
      .where(eq(schema.sourceEmissions.projectId, projectId))
    const mine = after.filter((e) => e.externalId === 'uuid-of-ENG-2')
    assert.equal(mine.length, 1, 'at most once per ticket, still')
    assert.deepEqual(mine[0], emissionBefore, 'not one column of it moved')

    /**
     * And the revision's address is still reachable the way the claim reaches it: through
     * `cycleRunId`, which is why a re-run must not create a second cycle run. A second one
     * would leave this join with two rows and the claim takes the first.
     */
    const byCycleRun = await db
      .select()
      .from(schema.sourceEmissions)
      .where(eq(schema.sourceEmissions.cycleRunId, cycleRunId))
    assert.equal(byCycleRun.length, 1)
    assert.equal(
      (byCycleRun[0]?.changeRequest as { branch: string }).branch,
      'ogun/implement/abc',
    )
  })

  test('the cycle run is reopened, so a successful retry can be graded', async () => {
    const cycleRunId = await fromTicket('ENG-3')
    const { runId } = await attempt(cycleRunId, 'scope')

    const [failed] = await db
      .select()
      .from(schema.cycleRuns)
      .where(eq(schema.cycleRuns.id, cycleRunId))
    assert.equal(failed?.state, 'failed', 'the whole chain was blocked by the failure')
    assert.notEqual(failed?.endedAt, null)

    assert.equal((await rerunRun(db, runId)).ok, true)

    const [reopened] = await db
      .select()
      .from(schema.cycleRuns)
      .where(eq(schema.cycleRuns.id, cycleRunId))
    assert.equal(reopened?.state, 'running')
    assert.equal(
      reopened?.endedAt,
      null,
      'finalizeCycleIfDone only writes to a running cycle, so a batch left on failed keeps that grade forever',
    )
  })

  test('nodes skipped because this one failed are blocked again, and run after it', async () => {
    const cycleRunId = await fromTicket('ENG-4')
    const { runId } = await attempt(cycleRunId, 'scope')
    assert.equal((await jobAt(cycleRunId, 'plan')).state, 'skipped')
    assert.equal((await jobAt(cycleRunId, 'implement')).state, 'skipped')

    const result = await rerunRun(db, runId)
    assert.equal(result.ok, true)
    assert.deepEqual(
      result.ok && [...result.reopened].sort(),
      ['implement', 'plan'],
      'a transitive dependent counts: implement is two edges out',
    )
    assert.equal((await jobAt(cycleRunId, 'plan')).state, 'blocked')
    assert.equal((await jobAt(cycleRunId, 'implement')).state, 'blocked')

    // And the release pass does the rest, which is the whole reason they were reopened.
    await attempt(cycleRunId, 'scope', {
      outcome: 'approved',
      detail: undefined,
      findings: { findings: [] },
      coverage: { outcome: 'clean' },
    })
    assert.equal((await jobAt(cycleRunId, 'plan')).state, 'queued')
  })

  test('a node admission refused is left refused', async () => {
    // `plan` disabled when the cycle run is created, so admission writes it `skipped` with
    // a `refused` coverage row — the other way a dependent ends up on `skipped`.
    await db
      .update(schema.workers)
      .set({ enabled: false })
      .where(eq(schema.workers.id, workerIds.get('plan')!))
    const cycleRunId = await fromTicket('ENG-5')
    await db
      .update(schema.workers)
      .set({ enabled: true })
      .where(eq(schema.workers.id, workerIds.get('plan')!))

    assert.equal((await coverageFor(cycleRunId, 'plan'))?.outcome, 'refused')
    const { runId } = await attempt(cycleRunId, 'scope')

    const result = await rerunRun(db, runId)
    assert.equal(result.ok, true)
    assert.deepEqual(
      result.ok && result.reopened,
      [],
      'admission refused plan for a reason re-running scope changes nothing about',
    )
    assert.equal((await jobAt(cycleRunId, 'plan')).state, 'skipped')
  })

  test('the coverage row says it is being looked at again, not that it errored', async () => {
    const cycleRunId = await fromTicket('ENG-6')
    const { runId } = await attempt(cycleRunId, 'scope')
    assert.equal((await coverageFor(cycleRunId, 'scope'))?.outcome, 'errored')

    assert.equal((await rerunRun(db, runId)).ok, true)
    const row = await coverageFor(cycleRunId, 'scope')
    assert.equal(row?.outcome, 'pending')
    assert.equal(row?.ran, false)
    assert.match(row?.reason ?? '', /again/)
  })

  // ── The refusals ─────────────────────────────────────────────────────────

  test('a job that has not finished is refused, so two runners cannot hold it', async () => {
    const cycleRunId = await fromTicket('ENG-7')
    const job = await jobAt(cycleRunId, 'scope')
    const [run] = await db
      .insert(schema.runs)
      .values({ jobId: job.id, runnerName: 'test' })
      .returning()
    await db
      .update(schema.jobs)
      .set({ state: 'running', claimedBy: 'test', claimedAt: new Date() })
      .where(eq(schema.jobs.id, job.id))

    const result = await rerunRun(db, run!.id)
    assert.equal(result.ok, false)
    assert.equal(!result.ok && result.status, 409)
    assert.match(!result.ok ? result.reason : '', /has not finished/)

    // Untouched: a refusal must not half-move the job it refused.
    const after = await jobAt(cycleRunId, 'scope')
    assert.equal(after.state, 'running')
    assert.equal(after.claimedBy, 'test')
  })

  test('a job whose work was handed over is refused, naming the pull request', async () => {
    const cycleRunId = await fromTicket('ENG-8')
    const { runId } = await attempt(cycleRunId, 'implement', {
      outcome: 'dispatched',
      detail: undefined,
      change: { baseSha: 'abc', filesChanged: 2, testsRun: true, testsPassed: true },
      coverage: { outcome: 'changed' },
    })
    await db
      .update(schema.changes)
      .set({ branch: 'ogun/implement/abc', prUrl: 'https://github.com/o/r/pull/412' })
      .where(eq(schema.changes.runId, runId))

    const result = await rerunRun(db, runId)
    assert.equal(result.ok, false)
    assert.equal(!result.ok && result.status, 409)
    assert.match(!result.ok ? result.reason : '', /pull\/412/)
    assert.match(!result.ok ? result.reason : '', /already been asked to read/)
    assert.equal((await jobAt(cycleRunId, 'implement')).state, 'succeeded')
  })

  /**
   * And the case that had to be given back: a pull request that is still a *draft* does
   * not refuse a re-run.
   *
   * The publisher opens a modifier's pull request while the gate is still judging it, so
   * from here on every refused modifier has a branch — and reading a branch as "somebody
   * was told" would withdraw the button from exactly the runs whose remedy it is. This run
   * is `unproved`: a reviewer that never answered, over a patch whose suite was green, and
   * running the job again is the whole of the repair (§4.10). What makes it safe is that
   * `collisionVerdict` recognises its own branch and moves it under a lease rather than
   * opening a second pull request.
   */
  test('a draft nobody was handed does not refuse a re-run', async () => {
    const cycleRunId = await fromTicket('ENG-20')
    const { runId } = await attempt(cycleRunId, 'implement', {
      outcome: 'dispatched',
      detail: undefined,
      gates: [{ name: 'review', method: 'agent', passed: false, ran: false }],
      change: { baseSha: 'abc', filesChanged: 2, testsRun: true, testsPassed: true },
      coverage: { outcome: 'changed' },
    })
    // The gate derives it down to `unproved`, which is what makes the pull request a
    // draft: `markReady` only ever runs on a `dispatched` one.
    const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId))
    assert.equal(run?.outcome, 'unproved')
    await db
      .update(schema.changes)
      .set({ branch: 'retry-the-webhook-send', prUrl: 'https://github.com/o/r/pull/414' })
      .where(eq(schema.changes.runId, runId))

    assert.equal((await rerunRun(db, runId)).ok, true)
    assert.equal((await jobAt(cycleRunId, 'implement')).state, 'queued')
  })

  /**
   * The same job, addressed by its *earlier* run. This is the case a page deriving the
   * rule from the row in front of it would get wrong: run one failed, so its own row says
   * `error` and has no change attached, and offering a re-run on it would open the second
   * pull request the rule exists to prevent.
   */
  test('a failed first attempt is refused once a later attempt published', async () => {
    const cycleRunId = await fromTicket('ENG-9')
    const first = await attempt(cycleRunId, 'implement')

    const job = await jobAt(cycleRunId, 'implement')
    const [second] = await db
      .insert(schema.runs)
      .values({ jobId: job.id, runnerName: 'test' })
      .returning()
    await finalizeRun(db, {
      runId: second!.id,
      outcome: 'dispatched',
      gates: [],
      change: { baseSha: 'abc', filesChanged: 1, testsRun: true, testsPassed: true },
      coverage: { outcome: 'changed' },
      artifacts: [],
    })
    await db
      .update(schema.changes)
      .set({ branch: 'ogun/implement/def', prUrl: 'https://github.com/o/r/pull/500' })
      .where(eq(schema.changes.runId, second!.id))

    const result = await rerunRun(db, first.runId)
    assert.equal(result.ok, false)
    assert.match(!result.ok ? result.reason : '', /pull\/500/)
  })

  test('a patch that was never published can be run again', async () => {
    const cycleRunId = await fromTicket('ENG-10')
    const { runId } = await attempt(cycleRunId, 'implement', {
      outcome: 'dispatched',
      detail: undefined,
      change: { baseSha: 'abc', filesChanged: 2, testsRun: true, testsPassed: true },
      coverage: { outcome: 'changed' },
    })
    // No branch: the publisher refused or never ran, so nothing outside Ogun exists yet.
    const [change] = await db
      .select()
      .from(schema.changes)
      .where(eq(schema.changes.runId, runId))
    assert.equal(change?.branch, null)

    assert.equal((await rerunRun(db, runId)).ok, true)
    assert.equal((await jobAt(cycleRunId, 'implement')).state, 'queued')
  })

  test('admission refusing the retry leaves the job where it was', async () => {
    const cycleRunId = await fromTicket('ENG-11')
    const { runId } = await attempt(cycleRunId, 'scope')
    await db
      .update(schema.workers)
      .set({ enabled: false })
      .where(eq(schema.workers.id, workerIds.get('scope')!))

    const result = await rerunRun(db, runId)
    assert.equal(result.ok, false)
    assert.match(!result.ok ? result.reason : '', /admission refuses/)

    assert.equal(
      (await jobAt(cycleRunId, 'scope')).state,
      'failed',
      'overwriting the failure with `skipped` would destroy the fact the caller was just told',
    )
    const [cycleRun] = await db
      .select()
      .from(schema.cycleRuns)
      .where(eq(schema.cycleRuns.id, cycleRunId))
    assert.equal(cycleRun?.state, 'failed', 'and the batch keeps its grade')
  })

  /**
   * The guard a button must not be a way around.
   *
   * The breaker latches across restarts on purpose (§4.3) — three runs failing in a row is
   * how a broken worker stops being dispatched — and a re-run that queued the job anyway
   * would be a fourth, by hand, with nothing recording that the guard had been stepped
   * over. Clearing it is a separate deliberate act, which is what the sentence points at.
   */
  test('an open failure breaker refuses the re-run rather than being bypassed', async () => {
    const cycleRunId = await fromTicket('ENG-13')
    const { runId } = await attempt(cycleRunId, 'scope')
    await db
      .insert(schema.breakers)
      .values({ workerId: workerIds.get('scope')!, consecutiveFailures: 3, openedAt: new Date() })
      .onConflictDoUpdate({
        target: schema.breakers.workerId,
        set: { consecutiveFailures: 3, openedAt: new Date() },
      })

    const result = await rerunRun(db, runId)
    assert.equal(result.ok, false)
    assert.match(!result.ok ? result.reason : '', /admission refuses/)
    assert.equal((await jobAt(cycleRunId, 'scope')).state, 'failed')
  })

  test('a run nobody has heard of is a 404', async () => {
    const result = await rerunRun(db, '00000000-0000-4000-8000-000000000000')
    assert.equal(result.ok, false)
    assert.equal(!result.ok && result.status, 404)
  })

  // ── Over the wire ────────────────────────────────────────────────────────

  test('the route offers the verdict with each run, and honours the press', async () => {
    const cycleRunId = await fromTicket('ENG-12')
    const { runId } = await attempt(cycleRunId, 'scope')

    const detail = (await (await h.fetch(`/api/runs/${runId}`)).json()) as {
      rerun: { available: boolean; reason: string | null }
    }
    assert.equal(detail.rerun.available, true)
    assert.equal(detail.rerun.reason, null)

    const pressed = await h.fetch(`/api/runs/${runId}/rerun`, { method: 'POST' })
    assert.equal(pressed.status, 200)
    const body = (await pressed.json()) as { nodeKey: string; reopened: string[]; reach?: string }
    assert.equal(body.nodeKey, 'scope')
    assert.deepEqual([...body.reopened].sort(), ['implement', 'plan'])
    // No runner has joined this harness, so nothing can claim it — and saying `queued`
    // without saying that is the thing `reach` exists for.
    assert.equal(body.reach, 'unmatched')

    // Pressed twice: the job is queued now, so the second press is the in-flight refusal.
    const again = await h.fetch(`/api/runs/${runId}/rerun`, { method: 'POST' })
    assert.equal(again.status, 409)
    assert.match(((await again.json()) as { error: string }).error, /has not finished/)

    const after = (await (await h.fetch(`/api/runs/${runId}`)).json()) as {
      rerun: { available: boolean; reason: string | null }
    }
    assert.equal(after.rerun.available, false, 'the control goes away while it is queued')
    assert.match(after.rerun.reason ?? '', /queued/)
  })
})
