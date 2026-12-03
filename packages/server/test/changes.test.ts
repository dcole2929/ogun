import { strict as assert } from 'node:assert'
import { after, before, describe, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { schema } from '@ogun/core/db'
import { singleWorkerCycle, type RunReport } from '@ogun/core'
import { startHarness } from './harness.ts'
import { startCycleRun } from '../src/foreman/cycles.ts'
import { finalizeRun } from '../src/foreman/finalize.ts'

/**
 * What the control plane records when a modifier run ends (§4.4).
 *
 * The `changes` row is an artifact record, not a work queue — which is the distinction
 * every test here is about. A row exists for a run that changed nothing and for a run
 * whose gate rejected the work, and a publisher that read "there is a row" as "open a
 * pull request" would publish both.
 */
describe('a modifier run is recorded', () => {
  let h: Awaited<ReturnType<typeof startHarness>>
  let db: Awaited<ReturnType<typeof startHarness>>['db']
  const slug = `changes-${Date.now()}`
  let projectId = ''
  let cycleId = ''

  before(async () => {
    h = await startHarness()
    db = h.db
    const [p] = await db.insert(schema.projects).values({ slug }).returning()
    projectId = p!.id
    await db.insert(schema.workers).values({
      projectId,
      name: 'fixer',
      skillRef: 'fix-the-thing',
      runtime: 'claude',
      versionHash: 'v1',
      config: { permissions: 'modifier' },
    })
    const [c] = await db
      .insert(schema.cycles)
      .values({ projectId, name: 'fixer', definition: singleWorkerCycle('fixer') })
      .returning()
    cycleId = c!.id
  })

  after(async () => {
    await db.delete(schema.projects).where(eq(schema.projects.id, projectId))
    await h.stop()
  })

  const runOnce = async (report: Omit<RunReport, 'runId'>) => {
    const { cycleRunId } = await startCycleRun(db, { cycleId, trigger: 'test' })
    const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.cycleRunId, cycleRunId))
    const [run] = await db
      .insert(schema.runs)
      .values({ jobId: job!.id, runnerName: 'test' })
      .returning()
    const result = await finalizeRun(db, { ...report, runId: run!.id })
    const rows = await db.select().from(schema.changes).where(eq(schema.changes.runId, run!.id))
    const [cov] = await db
      .select()
      .from(schema.coverage)
      .where(eq(schema.coverage.cycleRunId, cycleRunId))
    return { runId: run!.id, result, rows, cov, report: { ...report, runId: run!.id } }
  }

  const withPatch = {
    outcome: 'dispatched',
    gates: [],
    change: { baseSha: 'a'.repeat(40), filesChanged: 3, patchRef: '/scratch/patches/r/changes.patch' },
    coverage: { outcome: 'changed' },
    artifacts: [{ kind: 'patch', ref: '/scratch/patches/r/changes.patch', bytes: 4096 }],
  } satisfies Omit<RunReport, 'runId'>

  test('a patch becomes a change row, an artifact, and a dispatched run', async () => {
    const r = await runOnce(withPatch)

    assert.equal(r.result.outcome, 'dispatched')
    assert.equal(r.result.jobState, 'succeeded')
    assert.equal(r.rows.length, 1)
    assert.equal(r.rows[0]?.filesChanged, 3)
    assert.equal(r.rows[0]?.baseSha, 'a'.repeat(40))
    // The pointer, never the patch itself — blobs live on disk (§4.4).
    assert.equal(r.rows[0]?.patchRef, '/scratch/patches/r/changes.patch')
    // Host-side columns, and they stay empty until something host-side fills them: the
    // runner cannot know either, because neither exists until after the container exits.
    assert.equal(r.rows[0]?.branch, null)
    assert.equal(r.rows[0]?.prUrl, null)
    // `clean` would say the night produced nothing, and a modifier reports no findings at
    // all — so without its own value the ledger cannot tell the two nights apart.
    assert.equal(r.cov?.outcome, 'changed')
  })

  test('a modifier that changed nothing says so, rather than leaving no record', async () => {
    const r = await runOnce({
      outcome: 'approved',
      gates: [],
      change: { baseSha: 'b'.repeat(40), filesChanged: 0 },
      coverage: { outcome: 'clean' },
      artifacts: [],
    })

    assert.equal(r.result.outcome, 'approved')
    assert.equal(r.rows.length, 1, 'a run that read the code and left it alone still ran')
    assert.equal(r.rows[0]?.filesChanged, 0)
    assert.equal(r.rows[0]?.patchRef, null)
    assert.equal(r.cov?.outcome, 'clean')
  })

  /**
   * The gate decides, and for a modifier that is the sharper end of the same rule the
   * findings path already follows. `dispatched` means "there is a patch ready to
   * publish"; the modifier gate that runs the project's test suite (§9) has just said it
   * is not. Leaving the run `dispatched` would hand the publisher work the
   * gate rejected — with tests red.
   */
  test('a failed gate withdraws the claim that a patch is ready', async () => {
    const r = await runOnce({
      ...withPatch,
      gates: [{ name: 'tests', method: 'tool', passed: false, detail: '2 failing' }],
      change: { ...withPatch.change, testsRun: true, testsPassed: false },
    })

    assert.equal(r.result.outcome, 'changes-requested')
    assert.equal(r.result.jobState, 'failed')
    // `gate-failed`, and none of the three neighbours it could be confused with:
    // `errored` is a run that broke, `refused` is a run that never happened, and
    // `changed` is a patch waiting to be published (principle 6).
    assert.equal(r.cov?.outcome, 'gate-failed')
    // Recorded anyway: the patch exists on disk and a person debugging the failure needs
    // to be able to read it. What the gate withdraws is readiness, not the artefact.
    assert.equal(r.rows.length, 1)
    // And the row says which of the two it was — the suite ran, and it was red.
    assert.equal(r.rows[0]?.testsRun, true)
    assert.equal(r.rows[0]?.testsPassed, false)
  })

  /**
   * The two columns §9 asked for, which existed on this table with nothing writing them.
   * A publisher selecting work has to be able to read "the suite ran and passed" off the
   * change rather than re-deriving it from a list of gate names.
   */
  test('a proved patch records that its suite ran and was green', async () => {
    const r = await runOnce({
      ...withPatch,
      gates: [
        { name: 'tests', method: 'tool', passed: true, detail: '`pnpm -s test` passed in 41s' },
      ],
      change: { ...withPatch.change, testsRun: true, testsPassed: true },
    })

    assert.equal(r.result.outcome, 'dispatched')
    assert.equal(r.rows[0]?.testsRun, true)
    assert.equal(r.rows[0]?.testsPassed, true)
  })

  /**
   * Null is not false. A run recorded before this gate existed says nothing about tests,
   * and a publisher reading that silence as "did not pass" would be refusing on the
   * absence of evidence — right by accident, and wrong the moment the column is used for
   * anything else.
   */
  test('a run that reported no test outcome leaves the columns unsaid', async () => {
    const r = await runOnce(withPatch)
    assert.equal(r.rows[0]?.testsRun, null)
    assert.equal(r.rows[0]?.testsPassed, null)
  })

  /**
   * The retry loop's ledger (§5.2, principle 6).
   *
   * `gates` carries only the *final* round's verdict — it has to, because the derivation
   * below reads any failed gate as the gate's answer, so folding a rejected first round in
   * would turn a run that recovered into `changes-requested`. That leaves nothing in the
   * report able to say a run needed two attempts, which is why the count is its own
   * column and is copied rather than derived.
   */
  test('a run that took two rounds is not the same row as one that took one', async () => {
    const retried = await runOnce({ ...withPatch, rounds: 2 })
    const [row] = await db.select().from(schema.runs).where(eq(schema.runs.id, retried.runId))
    assert.equal(row?.rounds, 2)
    // And it is still a clean run: the retry succeeded, so no gate failed.
    assert.equal(retried.result.outcome, 'dispatched')
  })

  /**
   * Null, not one. A runner that predates the retry loop reports no count, and filling it
   * in would be the control plane inventing evidence about a night nobody measured — the
   * same distinction `tests_passed` makes one test above.
   */
  test('a run that reported no round count leaves it null', async () => {
    const r = await runOnce(withPatch)
    const [row] = await db.select().from(schema.runs).where(eq(schema.runs.id, r.runId))
    assert.equal(row?.rounds, null)
  })

  /**
   * Two callers race for every run — the runner reporting and the stale-claim sweep — and
   * the loser applies nothing. `changes` has no unique key on `run_id`, so an insert
   * outside the claim would double-count a modifier's night in every query that goes near
   * this table, with nothing to tell the copies apart.
   */
  test('a report that lost the race adds no second change row', async () => {
    const r = await runOnce(withPatch)
    const second = await finalizeRun(db, r.report)

    assert.equal(second.alreadyFinalized, true)
    const rows = await db.select().from(schema.changes).where(eq(schema.changes.runId, r.runId))
    assert.equal(rows.length, 1)
  })

  // --- a gate that did not answer is not a patch that needs work ---------------------

  /**
   * The breaker row for this describe's one worker, read as a pair.
   *
   * Every test in this block shares the worker, so the count is cumulative and nothing
   * here may assert an absolute value — what each test owns is the *change* it made. That
   * is the right shape for this property anyway: "an unproved run moves nothing" is a
   * statement about a delta, and a test that happened to know the count would start
   * failing the day somebody adds a failing run above it.
   */
  const breaker = async (): Promise<{ failures: number; openedAt: Date | null }> => {
    const [worker] = await db
      .select()
      .from(schema.workers)
      .where(eq(schema.workers.projectId, projectId))
    const [row] = await db
      .select()
      .from(schema.breakers)
      .where(eq(schema.breakers.workerId, worker!.id))
    return { failures: row?.consecutiveFailures ?? 0, openedAt: row?.openedAt ?? null }
  }

  /**
   * The run this value was added for: thirty-five turns of genuine review, then
   * `API Error: Connection lost mid-response`, then no verdict file — over a patch whose
   * suite was green. It was recorded as `changes-requested`, which is the gate's verdict
   * on the *work*, and it told its operator their patch needed changes.
   *
   * `unproved` is the same refusal with the cause attached. It still blocks — nothing is
   * published and the job failed — and the difference is entirely about where it sends the
   * person who reads it: one to a diff, this one to the gate.
   */
  test('a gate that reached no verdict is not recorded as a patch that needs work', async () => {
    const r = await runOnce({
      ...withPatch,
      gates: [
        {
          name: 'review',
          method: 'agent',
          passed: false,
          ran: false,
          detail: 'the review of this diff produced no verdict this gate can read',
        },
      ],
      change: { ...withPatch.change, testsRun: true, testsPassed: true },
    })

    assert.equal(r.result.outcome, 'unproved')
    // It blocks exactly as `changes-requested` does: an unjudged patch is not publishable,
    // and nothing downstream may proceed as though it were.
    assert.equal(r.result.jobState, 'failed')
    // Recorded anyway, with its green suite on it — which is the evidence that the patch
    // was never the problem.
    assert.equal(r.rows[0]?.testsRun, true)
    assert.equal(r.rows[0]?.testsPassed, true)
  })

  /**
   * **A reviewer that answered still produces `changes-requested`.** The whole value of
   * the split is that it is narrow: a gate that reached a verdict is a verdict about the
   * work, and an outcome that absorbed those would be a ledger in which no patch is ever
   * recorded as needing changes.
   */
  test('a gate that reached a verdict is still the gate rejecting the work', async () => {
    const r = await runOnce({
      ...withPatch,
      gates: [
        {
          name: 'review',
          method: 'agent',
          passed: false,
          ran: true,
          detail: 'the review of this diff refused it on 1 ground(s)',
        },
      ],
    })
    assert.equal(r.result.outcome, 'changes-requested')
  })

  /**
   * Silence from the gate is read as a verdict, not as an absence of one.
   *
   * A runner older than `GateResult.ran` reports no such field, and every lens that
   * existed before it reached a verdict. Taking the missing value for "inconclusive" would
   * turn every ordinary refusal from every older runner into an `unproved` run that counts
   * against nothing — so only an explicit `false` moves an outcome, which is the direction
   * that keeps refusing.
   */
  test('a runner that says nothing about the gate still gets changes-requested', async () => {
    const r = await runOnce({
      ...withPatch,
      gates: [{ name: 'tests', method: 'tool', passed: false, detail: '2 failing' }],
    })
    assert.equal(r.result.outcome, 'changes-requested')
  })

  /**
   * A red suite beside a review that never answered is a patch that needs work.
   *
   * `every` rather than `some`, and this is the case that decides which: the patch really
   * is broken, that is the fact somebody has to act on, and letting the silent reviewer
   * rename the outcome would hide a red suite behind a reviewer's outage.
   */
  test('an unreviewed patch with a red suite is still a patch that needs work', async () => {
    const r = await runOnce({
      ...withPatch,
      gates: [
        { name: 'tests', method: 'tool', passed: false, ran: true, detail: '2 failing' },
        { name: 'review', method: 'agent', passed: false, ran: false, detail: 'no verdict' },
      ],
      change: { ...withPatch.change, testsRun: true, testsPassed: false },
    })
    assert.equal(r.result.outcome, 'changes-requested')
  })

  /**
   * **A reviewer outage does not latch a worker off.** The reason the breaker has an arm
   * of its own: the run lands on `jobs.state = 'failed'`, which would otherwise count.
   *
   * The breaker is live state about one worker and its remedy is a person clearing a latch
   * on the Workers page. A reviewer that stops answering is a fact about a model provider
   * and is fleet-wide, so counting it would latch off every worker that asked for a review
   * on the night of an outage and leave somebody clearing them the next morning for a
   * cause that has already passed. It would also hide a permanently broken review seam
   * behind a disabled worker whose latch is not the problem.
   *
   * Not reset either, which is the other half: a worker with two real failures behind it
   * must not be able to launder them with one outage.
   */
  test('a gate that did not answer neither latches the breaker nor clears it', async () => {
    const silent = {
      ...withPatch,
      gates: [
        { name: 'review', method: 'agent', passed: false, ran: false, detail: 'no verdict' },
      ],
    } satisfies Omit<RunReport, 'runId'>

    // A real failure first, so there is a count for the outages to leave alone — a
    // breaker sitting at zero cannot show the difference between "not incremented" and
    // "reset".
    const before = await breaker()
    const failed = await runOnce({
      ...withPatch,
      gates: [{ name: 'tests', method: 'tool', passed: false, ran: true, detail: '2 failing' }],
    })
    assert.equal(failed.result.outcome, 'changes-requested')
    const counted = await breaker()
    assert.equal(counted.failures, before.failures + 1, 'a red suite is the worker failing')

    // Three outages in a row, which is the shape of a bad night at a model provider.
    for (let i = 0; i < 3; i++) {
      const r = await runOnce(silent)
      assert.equal(r.result.outcome, 'unproved')
    }

    const after = await breaker()
    assert.equal(after.failures, counted.failures, 'not incremented, and not reset either')
    assert.deepEqual(after.openedAt, counted.openedAt, 'and nothing was latched or unlatched')
  })
})


/**
 * The publisher's write-back: the two columns that have been on `changes` since it was
 * created with nothing writing them (§9).
 *
 * A second call rather than two more fields on the report, because the report is sent
 * *first* on purpose (ADR-0009) — the pull request does not exist yet when it goes. Which
 * means this endpoint receives a claim from a runner about something the control plane
 * cannot see, and the tests here are about what it refuses to take on trust.
 */
describe('a published patch fills in its branch and pull request', () => {
  let h: Awaited<ReturnType<typeof startHarness>>
  let db: Awaited<ReturnType<typeof startHarness>>['db']
  const slug = `published-${Date.now()}`
  let projectId = ''
  let cycleId = ''

  before(async () => {
    h = await startHarness()
    db = h.db
    const [p] = await db.insert(schema.projects).values({ slug }).returning()
    projectId = p!.id
    await db.insert(schema.workers).values({
      projectId,
      name: 'fixer',
      skillRef: 'fix-the-thing',
      runtime: 'claude',
      versionHash: 'v1',
      config: { permissions: 'modifier' },
    })
    const [c] = await db
      .insert(schema.cycles)
      .values({ projectId, name: 'fixer', definition: singleWorkerCycle('fixer') })
      .returning()
    cycleId = c!.id
  })

  after(async () => {
    await db.delete(schema.projects).where(eq(schema.projects.id, projectId))
    await h.stop()
  })

  const send = (path: string, body: unknown) =>
    h.fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  const finish = async (report: Omit<RunReport, 'runId'>): Promise<string> => {
    const { cycleRunId } = await startCycleRun(db, { cycleId, trigger: 'test' })
    const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.cycleRunId, cycleRunId))
    const [run] = await db
      .insert(schema.runs)
      .values({ jobId: job!.id, runnerName: 'test' })
      .returning()
    await finalizeRun(db, { ...report, runId: run!.id })
    return run!.id
  }

  const dispatched = {
    outcome: 'dispatched',
    gates: [{ name: 'tests', method: 'tool', passed: true }],
    change: {
      baseSha: 'c'.repeat(40),
      filesChanged: 2,
      patchRef: '/scratch/patches/r/changes.patch',
      testsRun: true,
      testsPassed: true,
    },
    coverage: { outcome: 'changed' },
    artifacts: [],
  } satisfies Omit<RunReport, 'runId'>

  test('the branch and pull request land on the run\'s existing change row', async () => {
    const runId = await finish(dispatched)
    const res = await send(`/api/runs/${runId}/published`, {
      branch: 'ogun/fixer/9f3c2a104b5e',
      prUrl: 'https://github.com/o/r/pull/7',
    })
    assert.equal(res.status, 200)

    const [row] = await db.select().from(schema.changes).where(eq(schema.changes.runId, runId))
    assert.equal(row?.branch, 'ogun/fixer/9f3c2a104b5e')
    assert.equal(row?.prUrl, 'https://github.com/o/r/pull/7')
    // Still one row. This fills a record in; it does not add a second account of the night.
    const all = await db.select().from(schema.changes).where(eq(schema.changes.runId, runId))
    assert.equal(all.length, 1)
    assert.equal(all[0]?.patchRef, '/scratch/patches/r/changes.patch')
  })

  /**
   * And the list carries it, not only the run page.
   *
   * `GET /api/runs` aggregated a findings count and nothing else, so a night's patches
   * were invisible until each `dispatched` run was opened in turn — the one output of this
   * factory that a person has to go and act on, and the only one not on the page that
   * exists to say what was produced.
   *
   * `branch` and `prUrl` travel separately from `changed` on purpose. A `changes` row with
   * no branch is a patch that was produced and *not* published (§4.4) — the publisher
   * refused, or has not run — and through a single nullable url that row is
   * indistinguishable from a run that produced no patch at all. It is the row most worth
   * noticing, so the two cases are kept apart in the payload rather than in the reader's
   * head.
   */
  test('the runs list carries the pull request, and says when there is a patch with none', async () => {
    const published = await finish(dispatched)
    await send(`/api/runs/${published}/published`, {
      branch: 'ogun/fixer/aa11bb22cc33',
      prUrl: 'https://github.com/o/r/pull/412',
    })
    const unpublished = await finish(dispatched)

    const res = await h.fetch('/api/runs?limit=50')
    const body = (await res.json()) as {
      runs: Array<{
        run: { id: string }
        produced: { findings: number; changed: boolean; branch: string | null; prUrl: string | null }
      }>
    }
    const row = (id: string) => body.runs.find((r) => r.run.id === id)?.produced

    assert.deepEqual(row(published), {
      findings: 0,
      changed: true,
      branch: 'ogun/fixer/aa11bb22cc33',
      prUrl: 'https://github.com/o/r/pull/412',
    })
    assert.deepEqual(
      row(unpublished),
      { findings: 0, changed: true, branch: null, prUrl: null },
      'a patch with nowhere to see it is still a patch, and the list must be able to say so',
    )
  })

  /**
   * A run the review refused, with a draft pull request on it — which this route used to
   * refuse and now records, and the reversal is the whole of what moved.
   *
   * The old rule was that only `dispatched` may carry a pull request, on the grounds that
   * a runner announcing one for a run this database calls failed is either confused or
   * lying. That was true while a pull request only ever appeared after the whole gate had
   * accepted the patch. The publisher now opens the draft as soon as the project's suite
   * is green and the review of the diff runs after it (ADR-0009), so a refused review
   * leaves a real draft carrying a real complaint — and refusing to record it would be
   * refusing the one row that puts the link in front of a person, and the one row a re-run
   * of the job reads to recognise its own branch rather than force-pushing over it.
   *
   * What the row must *not* say is that the work was cleared: nothing here marks anything
   * ready, and the outcome beside it is still the gate's `changes-requested`.
   */
  test('a run the review refused records the draft it left behind', async () => {
    const runId = await finish({
      ...dispatched,
      gates: [{ name: 'review', method: 'agent', passed: false, ran: true, detail: '1 high' }],
    })
    const res = await send(`/api/runs/${runId}/published`, {
      branch: 'correct-the-answer',
      prUrl: 'https://github.com/o/r/pull/8',
      headSha: 'd'.repeat(40),
    })
    assert.equal(res.status, 200)

    const [row] = await db.select().from(schema.changes).where(eq(schema.changes.runId, runId))
    assert.equal(row?.branch, 'correct-the-answer')
    assert.equal(row?.prUrl, 'https://github.com/o/r/pull/8')
    const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId))
    assert.equal(run?.outcome, 'changes-requested', 'recording a draft cleared the gate')
  })

  /**
   * And the half of the old check that did not expire: a run that has not reported cannot
   * record a publish.
   *
   * This is where "report before you record" is enforced rather than merely observed. The
   * runner opens a draft mid-run, and the reason that is safe is that the row it would be
   * filling in does not exist yet and this route will not invent one — so a crashed runner
   * leaves a branch that is recoverable, never a `changes` row describing a run nothing
   * has accounted for.
   */
  test('a run that has not reported cannot be reported as published', async () => {
    const { cycleRunId } = await startCycleRun(db, { cycleId, trigger: 'test' })
    const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.cycleRunId, cycleRunId))
    const [run] = await db
      .insert(schema.runs)
      .values({ jobId: job!.id, runnerName: 'test' })
      .returning()

    const res = await send(`/api/runs/${run!.id}/published`, {
      branch: 'correct-the-answer',
      prUrl: 'https://github.com/o/r/pull/12',
    })
    assert.equal(res.status, 409)
    const rows = await db.select().from(schema.changes).where(eq(schema.changes.runId, run!.id))
    assert.equal(rows.length, 0)
  })

  /**
   * Publishing twice means something upstream went wrong, and the first pull request is
   * the one already linked from the run page. Overwriting it would leave that one open
   * with nothing in the database pointing at it — the exact orphan the report-first
   * ordering exists to avoid, arriving by another door.
   */
  test('a second publication does not overwrite the first', async () => {
    const runId = await finish(dispatched)
    await send(`/api/runs/${runId}/published`, {
      branch: 'ogun/fixer/first',
      prUrl: 'https://github.com/o/r/pull/9',
    })
    const res = await send(`/api/runs/${runId}/published`, {
      branch: 'ogun/fixer/second',
      prUrl: 'https://github.com/o/r/pull/10',
    })
    assert.equal(res.status, 409)

    const [row] = await db.select().from(schema.changes).where(eq(schema.changes.runId, runId))
    assert.equal(row?.branch, 'ogun/fixer/first')
    assert.equal(row?.prUrl, 'https://github.com/o/r/pull/9')
  })

  /** A reviewer has no change row, so there is nothing a publication could describe. */
  test('a run with no change row is a 404, not a new row', async () => {
    const runId = await finish({
      outcome: 'dispatched',
      gates: [],
      coverage: { outcome: 'changed' },
      artifacts: [],
    })
    const res = await send(`/api/runs/${runId}/published`, {
      branch: 'ogun/fixer/nothing',
      prUrl: 'https://github.com/o/r/pull/11',
    })
    assert.equal(res.status, 404)
    const rows = await db.select().from(schema.changes).where(eq(schema.changes.runId, runId))
    assert.equal(rows.length, 0)
  })
})

/**
 * Admission, for the profile that has a prerequisite no other profile has (§4.3).
 *
 * A modifier is the only worker whose output nobody can check by reading it, so the
 * project has to supply the means: an image with its toolchain in it, and a command that
 * runs its suite. Missing either, the job is refused before it is queued — not run and
 * failed afterwards, and not run and published unproved.
 */
describe('a modifier is not dispatched into a project that cannot verify it', () => {
  let h: Awaited<ReturnType<typeof startHarness>>
  let db: Awaited<ReturnType<typeof startHarness>>['db']
  const slug = `admit-modifier-${Date.now()}`
  let projectId = ''
  let cycleId = ''

  before(async () => {
    h = await startHarness()
    db = h.db
    const [p] = await db.insert(schema.projects).values({ slug }).returning()
    projectId = p!.id
    await db.insert(schema.workers).values({
      projectId,
      name: 'fixer',
      skillRef: 'fix-the-thing',
      runtime: 'claude',
      versionHash: 'v1',
      // The column, not the config blob: this is what the claim route hands the runner,
      // and therefore what admission has to read.
      permissions: 'modifier',
      config: { permissions: 'modifier' },
    })
    const [c] = await db
      .insert(schema.cycles)
      .values({ projectId, name: 'fixer', definition: singleWorkerCycle('fixer') })
      .returning()
    cycleId = c!.id
  })

  after(async () => {
    await db.delete(schema.projects).where(eq(schema.projects.id, projectId))
    await h.stop()
  })

  const start = async (
    modifierReadiness?: Parameters<typeof startCycleRun>[1]['modifierReadiness'],
  ) => {
    const { cycleRunId } = await startCycleRun(db, {
      cycleId,
      trigger: 'test',
      ...(modifierReadiness ? { modifierReadiness } : {}),
    })
    const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.cycleRunId, cycleRunId))
    const [cov] = await db
      .select()
      .from(schema.coverage)
      .where(eq(schema.coverage.cycleRunId, cycleRunId))
    return { job, cov }
  }

  test('a project with no image and no test command gets a refusal, not a run', async () => {
    const { job, cov } = await start({
      ready: false,
      reason: `${slug} has no .ogun/Dockerfile, so a modifier would run in ogun/base`,
    })

    assert.equal(job?.state, 'skipped', 'a refused job is never queued')
    // `refused`, not `errored` and not `gate-failed`: nothing ran and nothing failed. The
    // project has not said how a patch of its own code would be checked, and that is a
    // different fact from a patch that was checked and found wanting (principle 6).
    assert.equal(cov?.outcome, 'refused')
    assert.equal(cov?.ran, false)
    assert.match(cov?.reason ?? '', /no \.ogun\/Dockerfile/)
  })

  /**
   * The default path, with nothing injected: this control plane has no local checkout for
   * a slug invented by a test, so it cannot confirm either requirement. "I could not
   * check" must refuse — reading it as "fine" is the one mistake that ends with an
   * unverifiable modifier running unattended.
   */
  test('a project this control plane cannot see is refused rather than assumed ready', async () => {
    const { job, cov } = await start()

    assert.equal(job?.state, 'skipped')
    assert.equal(cov?.outcome, 'refused')
    assert.match(cov?.reason ?? '', /no local path/)
  })

  test('a project that can build and test its own code admits the job', async () => {
    const { job, cov } = await start({ ready: true })

    assert.equal(job?.state, 'queued')
    assert.equal(cov?.outcome, 'pending')
  })
})

/**
 * The two reads the publisher makes, and the join behind both: `changes.branch` is how
 * Ogun recognises its own work (§4.4, ADR-0004).
 *
 * The runner holds the credential and can list what is open on a remote; it cannot open a
 * database. The control plane holds the record and cannot reach GitHub. So the question
 * "is this branch ours?" is split, and these cover the half that lives here — including
 * the thing the branch name used to decide, and got wrong.
 */
describe('which branches a project recorded publishing', () => {
  let h: Awaited<ReturnType<typeof startHarness>>
  let db: Awaited<ReturnType<typeof startHarness>>['db']
  const slug = `recorded-${Date.now()}`
  let projectId = ''
  let cycleId = ''
  /** A second project, so "scoped to this project" is asserted and not assumed. */
  let otherProjectId = ''
  let otherCycleId = ''

  const project = async (name: string) => {
    const [p] = await db.insert(schema.projects).values({ slug: name }).returning()
    await db.insert(schema.workers).values({
      projectId: p!.id,
      name: 'fixer',
      skillRef: 'fix-the-thing',
      runtime: 'claude',
      versionHash: 'v1',
      config: { permissions: 'modifier' },
    })
    const [c] = await db
      .insert(schema.cycles)
      .values({ projectId: p!.id, name: 'fixer', definition: singleWorkerCycle('fixer') })
      .returning()
    return { projectId: p!.id, cycleId: c!.id }
  }

  before(async () => {
    h = await startHarness()
    db = h.db
    const mine = await project(slug)
    projectId = mine.projectId
    cycleId = mine.cycleId
    const theirs = await project(`${slug}-other`)
    otherProjectId = theirs.projectId
    otherCycleId = theirs.cycleId
  })

  after(async () => {
    await db.delete(schema.projects).where(eq(schema.projects.id, projectId))
    await db.delete(schema.projects).where(eq(schema.projects.id, otherProjectId))
    await h.stop()
  })

  /**
   * One run that published a branch, through the real route — so what is read back is
   * what the publisher actually writes rather than a row a test invented.
   *
   * Returns the run and its job, because the two scopes differ: the cap asks about the
   * project and the collision rule asks about the job, and a test that could not tell
   * them apart would pass against a route that confused them.
   */
  const publishedRun = async (
    where: { cycleId: string },
    branch: string,
    headSha?: string,
  ): Promise<{ runId: string; jobId: string }> => {
    const { cycleRunId } = await startCycleRun(db, { cycleId: where.cycleId, trigger: 'test' })
    const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.cycleRunId, cycleRunId))
    const [run] = await db
      .insert(schema.runs)
      .values({ jobId: job!.id, runnerName: 'test' })
      .returning()
    await finalizeRun(db, {
      runId: run!.id,
      outcome: 'dispatched',
      gates: [{ name: 'tests', method: 'tool', passed: true }],
      change: {
        baseSha: 'c'.repeat(40),
        filesChanged: 1,
        patchRef: '/scratch/p/changes.patch',
        testsRun: true,
        testsPassed: true,
      },
      coverage: { outcome: 'changed' },
      artifacts: [],
    })
    const res = await h.fetch(`/api/runs/${run!.id}/published`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        branch,
        prUrl: `https://github.com/o/r/pull/${branch}`,
        ...(headSha ? { headSha } : {}),
      }),
    })
    assert.equal(res.status, 200, await res.text())
    return { runId: run!.id, jobId: job!.id }
  }

  const ask = async (runId: string, branches: string[]): Promise<string[]> => {
    const res = await h.fetch(`/api/runs/${runId}/branches`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branches }),
    })
    // `res.text()` as the assertion message would consume the body eagerly, and the
    // success path needs it — so the body is read once and the status checked against it.
    const body = await res.text()
    assert.equal(res.status, 200, body)
    return (JSON.parse(body) as { recorded: string[] }).recorded
  }

  test('a branch Ogun published is recognised; one merely named like it is not', async () => {
    const { runId } = await publishedRun({ cycleId }, 'share-a-document-by-email', 'a'.repeat(40))

    /**
     * The security case, and the one a branch name could not answer. `ogun/looks-real` is
     * a branch a person creates with one command, and the old rule — "does the name start
     * with `ogun/`" — said yes to it. The record says no, and that is the whole change.
     */
    const answer = await ask(runId, ['share-a-document-by-email', 'ogun/looks-real', 'main'])
    assert.deepEqual(answer, ['share-a-document-by-email'])
  })

  test('the record is scoped to the project, not to the control plane', async () => {
    const mine = await publishedRun({ cycleId }, 'pin-the-sidebar', 'b'.repeat(40))
    await publishedRun({ cycleId: otherCycleId }, 'somebody-elses-work', 'c'.repeat(40))

    /**
     * A branch another project on this machine published is not this project's. It is a
     * smaller hole than a branch name but it is still one: two projects can share a
     * repository, and `maxOpenPullRequests` is a per-project number.
     */
    const answer = await ask(mine.runId, ['pin-the-sidebar', 'somebody-elses-work'])
    assert.deepEqual(answer, ['pin-the-sidebar'])
  })

  test('nothing asked about is nothing answered, and a run nobody knows is a 404', async () => {
    const { runId } = await publishedRun({ cycleId }, 'rename-the-helper', 'd'.repeat(40))
    assert.deepEqual(await ask(runId, []), [])

    /**
     * A 404 rather than an empty list, because the publisher fails *open* on a lookup it
     * could not make: "no branches of yours are open" says publish, and "I have never
     * heard of that run" has to say something is wrong. Collapsing them would turn a
     * mistyped run id into a silently disabled cap.
     */
    const res = await h.fetch('/api/runs/00000000-0000-4000-8000-000000000000/branches', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branches: ['x'] }),
    })
    assert.equal(res.status, 404)
  })

  /**
   * The job-scoped read, which is what makes a *re-run* safe. Branch names are named after
   * the work and are not unique, so a second run of the same job wants a branch that
   * already exists — and only this row licenses force-pushing over it.
   */
  test('a job can be asked what it published, and the head it left on the branch', async () => {
    const first = await publishedRun({ cycleId }, 'correct-the-answer', 'e'.repeat(40))

    const prior = (await h
      .fetch(`/api/runs/${first.runId}/prior-publish?branch=correct-the-answer`)
      .then((r) => r.json())) as { publish?: { headSha: string | null; prUrl: string | null } }
    assert.equal(prior.publish?.headSha, 'e'.repeat(40))
    assert.equal(prior.publish?.prUrl, 'https://github.com/o/r/pull/correct-the-answer')

    /**
     * And a branch this job did not publish is `{}` rather than a 404 — "this job has
     * published nothing here" is an answer, and it is the answer that makes the publisher
     * refuse to overwrite somebody else's branch.
     */
    const none = (await h
      .fetch(`/api/runs/${first.runId}/prior-publish?branch=ogun%2Flooks-real`)
      .then((r) => r.json())) as { publish?: unknown }
    assert.equal(none.publish, undefined)

    /**
     * A different job that published a different branch does not answer for this one. Two
     * workers can pick the same name from the same commit subject, and a project-scoped
     * answer here would license one overwriting the other.
     */
    const other = await publishedRun({ cycleId }, 'correct-the-answer-again', 'f'.repeat(40))
    const crossed = (await h
      .fetch(`/api/runs/${other.runId}/prior-publish?branch=correct-the-answer`)
      .then((r) => r.json())) as { publish?: unknown }
    assert.equal(crossed.publish, undefined)
  })

  /**
   * A row written by a runner that does not send the head. Recorded, with nothing to
   * compare against — which the publisher treats as unprovable and refuses to force-push,
   * rather than reading null as "unchanged".
   */
  test('a publish that recorded no head says so, rather than inventing one', async () => {
    const { runId } = await publishedRun({ cycleId }, 'legacy-publish')
    const prior = (await h
      .fetch(`/api/runs/${runId}/prior-publish?branch=legacy-publish`)
      .then((r) => r.json())) as { publish?: { headSha: string | null } }
    assert.equal(prior.publish?.headSha, null)
  })
})
