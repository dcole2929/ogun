import { strict as assert } from 'node:assert'
import { after, before, describe, test } from 'node:test'
import { and, eq } from 'drizzle-orm'
import { schema } from '@ogun/core/db'
import { sealSecret, singleWorkerCycle, sourceSchema, type Ticket } from '@ogun/core'
import { finalizeRun } from '../src/foreman/finalize.ts'
import { reconsiderEmissions } from '../src/foreman/reconsider.ts'
import { pollSource, type SourceDeps } from '../src/foreman/sources.ts'
import { startHarness } from './harness.ts'
import { fixtureApi } from './linear-fixtures.ts'

/**
 * Letting the factory look at a ticket again.
 *
 * The case on record: of thirty-three tickets emitted in one day, six had their scope job
 * refused at admission and three had it crash, so nine were spent on nothing and could
 * never be reconsidered — the emission row is the claim, and the claim had no exit.
 * Thirteen more were declined by an evaluator whose skill has since been rewritten.
 *
 * So the property under test is end to end and only one test can state it: poll, be
 * declined, poll again and watch the ledger correctly refuse — then reconsider, poll a
 * third time, and get a *second* cycle run. Everything else here is about what must not
 * happen: a dry run that writes, a second pull request, two agents on one ticket.
 */
describe('reconsidering an emission', () => {
  let h: Awaited<ReturnType<typeof startHarness>>
  let db: Awaited<ReturnType<typeof startHarness>>['db']
  let projectId = ''
  let counter = 0

  before(async () => {
    h = await startHarness()
    db = h.db
    const [p] = await db.insert(schema.projects).values({ slug: 'reconsider' }).returning()
    projectId = p!.id
    await db.insert(schema.workers).values({
      projectId,
      name: 'scope-evaluator',
      skillRef: 'scope-evaluation',
      runtime: 'claude',
      versionHash: 'v',
      config: {},
    })
    await db
      .insert(schema.cycles)
      .values({ projectId, name: 'scope-evaluator', definition: singleWorkerCycle('scope-evaluator') })
  })

  after(async () => {
    await db.delete(schema.projects).where(eq(schema.projects.id, projectId))
    await h.stop()
  })

  const ticket = (over: Partial<Ticket> = {}): Ticket => ({
    id: `d1a7b3c2-0000-4000-8000-${String(counter++).padStart(12, '0')}`,
    identifier: `ENG-${200 + counter}`,
    title: 'The retry button does not exist',
    description: 'A declined ticket is declined forever.',
    url: 'https://linear.app/acme/issue/ENG-200/retry',
    status: 'Todo',
    statusType: 'unstarted',
    labels: ['ogun'],
    blockedBy: [],
    updatedAt: '2026-11-17T09:14:22.401Z',
    team: 'ENG',
    ...over,
  })

  /** A source row, as `ogun project sync` would have written it. */
  const source = async (name: string, over: Record<string, unknown> = {}) => {
    const config = sourceSchema.parse({
      kind: 'linear',
      cycle: 'scope-evaluator',
      team: 'ENG',
      filter: { status: ['Todo'], labels: ['ogun'] },
      ...over,
    })
    const [row] = await db
      .insert(schema.sources)
      .values({
        projectId,
        name,
        kind: config.kind,
        cycleName: config.cycle,
        config: config as unknown as Record<string, unknown>,
        enabled: config.enabled,
      })
      .returning()
    return { row: row!, config }
  }

  const deps = (tickets: Ticket[]): SourceDeps => ({
    secrets: async () => ({ state: 'present', secret: sealSecret('lin_api_test') }),
    linear: () => fixtureApi([{ tickets, next: undefined }]),
  })

  const emissionsFor = async (externalId: string) =>
    db
      .select()
      .from(schema.sourceEmissions)
      .where(
        and(
          eq(schema.sourceEmissions.projectId, projectId),
          eq(schema.sourceEmissions.externalId, externalId),
        ),
      )

  /** One attempt at the single node of the cycle, ended however the caller says. */
  const attempt = async (
    cycleRunId: string,
    report: Partial<Parameters<typeof finalizeRun>[1]> = {},
  ) => {
    const [job] = await db
      .select()
      .from(schema.jobs)
      .where(eq(schema.jobs.cycleRunId, cycleRunId))
    const [run] = await db
      .insert(schema.runs)
      .values({ jobId: job!.id, runnerName: 'test' })
      .returning()
    await finalizeRun(db, {
      runId: run!.id,
      outcome: 'declined',
      detail: 'the ticket does not say what done looks like',
      gates: [],
      usage: { costCents: 11 },
      coverage: { outcome: 'declined', reason: 'declined' },
      artifacts: [],
      ...report,
    })
    return { jobId: job!.id, runId: run!.id }
  }

  /**
   * **The property.** A declined ticket stays declined through every poll, and comes back
   * exactly once somebody says so — and the two emissions are two rows, so the run that
   * was declined in November keeps its subject.
   */
  test('a declined ticket is re-emitted after it is reconsidered, and not before', async () => {
    const { row, config } = await source('headline')
    const subject = ticket()

    const first = await pollSource(db, row, config, deps([subject]))
    assert.equal(first.emitted.length, 1)
    const [emission] = await emissionsFor(subject.id)
    await attempt(emission!.cycleRunId!)

    // Nothing moved the card, so the filter keeps admitting it — and the ledger keeps
    // refusing it. This is the at-most-once property, which must survive the new column.
    const second = await pollSource(db, row, config, deps([subject]))
    assert.equal(second.admitted, 1)
    assert.equal(second.emitted.length, 0, 'the claim still holds')

    const preview = await reconsiderEmissions(db, {
      projectId,
      selection: { kind: 'tickets', tickets: [subject.identifier] },
    })
    assert.equal(preview.candidates.length, 1)
    assert.equal(preview.candidates[0]?.fate, 'declined')
    assert.match(preview.candidates[0]?.story ?? '', /scope-evaluator \(.*\) judged it and declined/)
    assert.equal(preview.candidates[0]?.spentCents, 11, 'what the first attempt cost')
    assert.equal(
      preview.candidates[0]?.willBePolled?.source,
      'headline',
      'which source will look again, since releasing the claim alone re-emits nothing',
    )

    // A dry run is the default, and the only way to tell is to ask the poll.
    const third = await pollSource(db, row, config, deps([subject]))
    assert.equal(third.emitted.length, 0, 'a preview must not release anything')

    const applied = await reconsiderEmissions(db, {
      projectId,
      selection: { kind: 'tickets', tickets: [subject.identifier] },
      apply: true,
    })
    assert.equal(applied.applied, true)
    assert.equal(applied.candidates.length, 1)

    const fourth = await pollSource(db, row, config, deps([subject]))
    assert.equal(fourth.emitted.length, 1, 'the next poll emits it again')

    const rows = await emissionsFor(subject.id)
    assert.equal(rows.length, 2, 'two emissions, because the first one is history')
    const forgotten = rows.find((r) => r.forgottenAt !== null)
    const live = rows.find((r) => r.forgottenAt === null)
    assert.ok(forgotten && live)
    assert.equal(
      forgotten.cycleRunId,
      emission!.cycleRunId,
      'the run that was declined keeps the ticket it was about — the Runs page reads it ' +
        'by cycle run id, which a delete would have severed',
    )
    assert.notEqual(live.cycleRunId, forgotten.cycleRunId, 'a fresh cycle run, not the old one')

    /**
     * And asking about the ticket again answers about the row that is current. Both rows
     * carry its key, so a selection that returned each of them would answer one question
     * twice — once with "already reconsidered" about November, which is a true sentence
     * about the wrong row.
     */
    const asked = await reconsiderEmissions(db, {
      projectId,
      selection: { kind: 'tickets', tickets: [subject.identifier] },
    })
    assert.equal(asked.candidates.length + asked.refused.length, 1, 'one answer per ticket')
    assert.equal(asked.refused[0]?.fate, 'in-flight', 'about the emission that is live now')
  })

  /**
   * The expensive mistake, and the one refusal worth proving twice: re-emitting a ticket
   * whose work was published means a second cycle run doing the work again and opening a
   * second pull request on top of a reviewer who has already read the first.
   */
  test('a ticket that produced a pull request is refused, and stays claimed', async () => {
    const { row, config } = await source('published')
    const subject = ticket()
    await pollSource(db, row, config, deps([subject]))
    const [emission] = await emissionsFor(subject.id)
    const { runId } = await attempt(emission!.cycleRunId!, {
      outcome: 'dispatched',
      coverage: { outcome: 'changed' },
      change: { baseSha: 'b4535ea', filesChanged: 2 },
    })
    await db.insert(schema.changes).values({
      runId,
      branch: 'retry-button',
      prUrl: 'https://github.com/acme/ogun/pull/412',
      headSha: 'deadbeef',
      baseSha: 'b4535ea',
    })

    const result = await reconsiderEmissions(db, {
      projectId,
      selection: { kind: 'tickets', tickets: [subject.identifier] },
      apply: true,
    })
    assert.equal(result.candidates.length, 0)
    assert.equal(result.refused.length, 1)
    assert.match(result.refused[0]?.verdict.allowed === false ? result.refused[0].verdict.reason : '', /pull\/412/)
    assert.match(
      result.refused[0]?.verdict.allowed === false ? result.refused[0].verdict.reason : '',
      /second pull request/,
    )

    const rows = await emissionsFor(subject.id)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.forgottenAt, null, 'the claim is untouched by a refusal')

    // And the refusal is not cosmetic: the poll still skips it.
    const again = await pollSource(db, row, config, deps([subject]))
    assert.equal(again.emitted.length, 0)
  })

  /**
   * A draft is refused too, which is deliberately stricter than `rerunVerdict`. A re-run
   * is the same job updating the branch it owns under a lease; this is a *different* job
   * that owns nothing, so it would publish its own branch beside the draft.
   */
  test('a draft pull request is refused as well, unlike a re-run', async () => {
    const { row, config } = await source('draft')
    const subject = ticket()
    await pollSource(db, row, config, deps([subject]))
    const [emission] = await emissionsFor(subject.id)
    // `error` leaves the publishing run un-dispatched, which is what makes its pull
    // request a draft — see `publishedByJob`.
    const { runId } = await attempt(emission!.cycleRunId!, {
      outcome: 'error',
      coverage: { outcome: 'errored' },
    })
    await db.insert(schema.changes).values({ runId, branch: 'half-done', baseSha: 'b4535ea' })

    const result = await reconsiderEmissions(db, {
      projectId,
      selection: { kind: 'tickets', tickets: [subject.identifier] },
      apply: true,
    })
    assert.equal(result.refused.length, 1)
    assert.match(
      result.refused[0]?.verdict.allowed === false ? result.refused[0].verdict.reason : '',
      /half-done/,
      'the branch is named when there is no pull request to name',
    )
  })

  /** Two agents on one ticket is the other way this command could do damage. */
  test('an emission still being worked on is refused', async () => {
    const { row, config } = await source('inflight')
    const subject = ticket()
    await pollSource(db, row, config, deps([subject]))

    const result = await reconsiderEmissions(db, {
      projectId,
      selection: { kind: 'tickets', tickets: [subject.identifier] },
      apply: true,
    })
    assert.equal(result.candidates.length, 0)
    assert.equal(result.refused[0]?.fate, 'in-flight')
    assert.match(
      result.refused[0]?.verdict.allowed === false ? result.refused[0].verdict.reason : '',
      /two agents on one ticket/,
    )
    assert.equal((await emissionsFor(subject.id))[0]?.forgottenAt, null)
  })

  /**
   * A second release is refused rather than re-stamped, because the instant is what a
   * reader uses to work out whether the next poll has had time to come round.
   */
  test('reconsidering twice is refused, and does not move the instant', async () => {
    const { row, config } = await source('twice')
    const subject = ticket()
    await pollSource(db, row, config, deps([subject]))
    const [emission] = await emissionsFor(subject.id)
    await attempt(emission!.cycleRunId!)

    const first = await reconsiderEmissions(db, {
      projectId,
      selection: { kind: 'tickets', tickets: [subject.identifier] },
      apply: true,
    })
    assert.equal(first.candidates.length, 1)
    const stamped = (await emissionsFor(subject.id))[0]?.forgottenAt

    const second = await reconsiderEmissions(db, {
      projectId,
      selection: { kind: 'tickets', tickets: [subject.identifier] },
      apply: true,
    })
    assert.equal(second.candidates.length, 0)
    assert.equal(second.refused.length, 1)
    assert.match(
      second.refused[0]?.verdict.allowed === false ? second.refused[0].verdict.reason : '',
      /already reconsidered/,
    )
    assert.deepEqual((await emissionsFor(subject.id))[0]?.forgottenAt, stamped)
  })

  /**
   * A round of review on a pull request is bounded by `reviewRoundsSpent`, which counts
   * these rows and does not read `forgotten_at`. Releasing one would look like it lifted
   * that bound and would not, so it is refused rather than quietly misleading.
   */
  test('a change-request round is not a ticket and is refused', async () => {
    const [cycleRun] = await db
      .insert(schema.cycleRuns)
      .values({
        cycleName: 'scope-evaluator',
        definition: singleWorkerCycle('scope-evaluator'),
        trigger: 'source:reviews',
        state: 'complete',
      })
      .returning()
    await db.insert(schema.sourceEmissions).values({
      projectId,
      sourceName: 'reviews',
      externalId: 'review-key-1',
      externalKey: 'acme/ogun#473',
      digest: 'review-key-1',
      cycleRunId: cycleRun!.id,
      changeRequest: { repo: 'acme/ogun', number: 473, branch: 'b', headSha: 'c0ffee', intent: 'review' },
    })

    const result = await reconsiderEmissions(db, {
      projectId,
      selection: { kind: 'tickets', tickets: ['acme/ogun#473'] },
      apply: true,
    })
    assert.equal(result.candidates.length, 0)
    assert.match(
      result.refused[0]?.verdict.allowed === false ? result.refused[0].verdict.reason : '',
      /not a ticket/,
    )

    /**
     * And a *class* never reaches it at all. This round produced no run, so it is squarely
     * in the unjudged class by fate — and sending its refusal back once per round of review
     * a github source has emitted would bury the tickets the selection is about.
     */
    const byClass = await reconsiderEmissions(db, {
      projectId,
      selection: { kind: 'class', fate: 'unjudged' },
    })
    assert.ok(!byClass.candidates.some((c) => c.externalKey === 'acme/ogun#473'))
    assert.ok(!byClass.refused.some((c) => c.externalKey === 'acme/ogun#473'))
  })

  /**
   * The class selections, which are the ones that matter after a skill changes and the
   * ones that can queue a night's work in a keystroke.
   *
   * Asserted together because the property is that they do not overlap: `--unjudged` must
   * not pick up a decline (that is a result, and a different decision), and `--declined`
   * must not pick up a crash (nothing judged it, and the skill is not the reason).
   */
  test('the two classes select different emissions, and neither selects a published one', async () => {
    const { row, config } = await source('classes')

    const declined = ticket()
    await pollSource(db, row, config, deps([declined]))
    await attempt((await emissionsFor(declined.id))[0]!.cycleRunId!)

    const crashed = ticket()
    await pollSource(db, row, config, deps([crashed]))
    await attempt((await emissionsFor(crashed.id))[0]!.cycleRunId!, {
      outcome: 'error',
      detail: 'the sandbox image was missing',
      coverage: { outcome: 'errored' },
    })

    /**
     * The claim that was kept after `startCycleRun` threw — the emission with no cycle run
     * at all, which is the row a SQL predicate over run outcomes would silently miss.
     */
    await db.insert(schema.sourceEmissions).values({
      projectId,
      sourceName: 'classes',
      externalId: 'never-ran-1',
      externalKey: 'ENG-900',
      digest: 'd',
      outcome: 'failed',
      detail: 'cycle "ticket" names a worker that does not exist',
    })

    const unjudged = await reconsiderEmissions(db, {
      projectId,
      selection: { kind: 'class', fate: 'unjudged' },
    })
    const keys = unjudged.candidates.map((c) => c.externalKey).sort()
    assert.deepEqual(keys, [crashed.identifier, 'ENG-900'].sort())
    assert.equal(unjudged.applied, false, 'a class selection previews by default too')

    const refusedClass = await reconsiderEmissions(db, {
      projectId,
      selection: { kind: 'class', fate: 'declined' },
    })
    assert.ok(
      refusedClass.candidates.some((c) => c.externalKey === declined.identifier),
      'the decline is in the declined class',
    )
    assert.ok(
      !refusedClass.candidates.some((c) => c.externalKey === crashed.identifier),
      'and a crash is not — nothing judged it, so a changed skill is not the reason',
    )
    assert.ok(
      !refusedClass.candidates.some((c) => c.externalKey === 'ENG-900'),
      'nor is a claim that never produced a run',
    )
  })

  /**
   * "No row" is not an error and it is not "rejected" either: the filter's refusals are
   * deliberately never recorded per ticket, because a ticket refused today may be admitted
   * next week.
   */
  test('a ticket with no emission is reported as such, not as a failure', async () => {
    const result = await reconsiderEmissions(db, {
      projectId,
      selection: { kind: 'tickets', tickets: ['ENG-9999'] },
      apply: true,
    })
    assert.deepEqual(result.missing, ['ENG-9999'])
    assert.equal(result.candidates.length, 0)
    assert.equal(result.refused.length, 0)
  })

  /**
   * A claim released into a silence, which is worth saying *before* somebody waits a day
   * for a ticket that is never coming back. A source that is switched off still has rows in
   * the ledger, and releasing them re-emits nothing at all.
   */
  test('an emission whose source is disabled says that nothing will poll it back', async () => {
    const { row, config } = await source('switched-off')
    const subject = ticket()
    await pollSource(db, row, config, deps([subject]))
    await attempt((await emissionsFor(subject.id))[0]!.cycleRunId!)
    await db.update(schema.sources).set({ enabled: false }).where(eq(schema.sources.id, row.id))

    const result = await reconsiderEmissions(db, {
      projectId,
      selection: { kind: 'tickets', tickets: [subject.identifier] },
    })
    assert.equal(result.candidates.length, 1, 'still allowed — it is the operator\'s call')
    assert.equal(result.candidates[0]?.willBePolled, null, 'and nothing is polling it')
  })
})

/**
 * The route, because the two things worth proving about it are not in the function: that a
 * body naming both a class and a list is refused rather than silently resolved to one of
 * them, and that `apply` is absent-means-false on the wire.
 */
describe('the reconsider route', () => {
  let h: Awaited<ReturnType<typeof startHarness>>

  before(async () => {
    h = await startHarness()
    await h.db.insert(schema.projects).values({ slug: 'route-reconsider' })
  })

  after(async () => {
    await h.db.delete(schema.projects).where(eq(schema.projects.slug, 'route-reconsider'))
    await h.stop()
  })

  const post = (body: unknown) =>
    h.fetch('/api/projects/route-reconsider/emissions/reconsider', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  test('a body naming both a class and tickets is refused', async () => {
    const res = await post({ tickets: ['ENG-1'], fate: 'declined' })
    assert.equal(res.status, 400)
    assert.match(((await res.json()) as { error: string }).error, /either `tickets` or one `fate`/)
  })

  test('a body naming neither is refused rather than meaning everything', async () => {
    const res = await post({ apply: true })
    assert.equal(res.status, 400)
  })

  test('apply is false unless it is said', async () => {
    const res = await post({ fate: 'declined' })
    assert.equal(res.status, 200)
    assert.equal(((await res.json()) as { applied: boolean }).applied, false)
  })

  test('a project the control plane does not have is a 404', async () => {
    const res = await h.fetch('/api/projects/not-a-project/emissions/reconsider', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fate: 'declined' }),
    })
    assert.equal(res.status, 404)
  })
})
