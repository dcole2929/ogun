import { strict as assert } from 'node:assert'
import { after, before, describe, test } from 'node:test'
import { and, eq, ne } from 'drizzle-orm'
import { schema } from '@ogun/core/db'
import { singleWorkerCycle, sourceSchema, type ChangeRequest } from '@ogun/core'
import { pollSource, type SourceDeps } from '../src/foreman/sources.ts'
import { reviewRoundsSpent } from '../src/foreman/review-rounds.ts'
import { startHarness } from './harness.ts'

/**
 * The termination bound, end to end through the ledger it is counted in.
 *
 * `admitsReview` is unit-tested in core against a `spent` somebody handed it. What is
 * tested here is the half that has to be true for that number to mean anything: that a
 * round leaves a row, that the row is found again by *pull request* rather than by commit
 * or branch, and that the three things an outsider can do to a pull request — force-push,
 * rename the branch, ask for a revision — do not give it another round.
 */
describe('Ogun stops reviewing a pull request after its bound', () => {
  let h: Awaited<ReturnType<typeof startHarness>>
  let db: Awaited<ReturnType<typeof startHarness>>['db']
  const slug = `review-${Date.now()}`
  const runnerName = `review-runner-${Date.now()}`
  let projectId = ''
  let cycleId = ''

  before(async () => {
    h = await startHarness()
    db = h.db
    const [p] = await db.insert(schema.projects).values({ slug }).returning()
    projectId = p!.id
    await db.insert(schema.workers).values({
      projectId,
      name: 'pr-reviewer',
      skillRef: 'review-a-pr',
      runtime: 'claude',
      versionHash: 'v1',
      // A reviewer, not a modifier: it produces findings and a comment, never a patch.
      config: { permissions: 'reviewer' },
    })
    const [c] = await db
      .insert(schema.cycles)
      .values({ projectId, name: 'pr-reviewer', definition: singleWorkerCycle('pr-reviewer') })
      .returning()
    cycleId = c!.id
    await db.insert(schema.runners).values({
      name: runnerName,
      labels: ['claude', 'docker'],
      maxConcurrency: 5,
      enrolledAt: new Date(),
      lastSeenAt: new Date(),
    })
  })

  after(async () => {
    await db.delete(schema.projects).where(eq(schema.projects.id, projectId))
    await db.delete(schema.runners).where(eq(schema.runners.name, runnerName))
    await h.stop()
  })

  /**
   * A pull request **Ogun did not open**: the branch is in no `changes` row, and this
   * fixture never records one. Reviewing it has to work anyway — that is the whole point
   * of the mode — and the revise test at the bottom asserts the other half.
   */
  const pull = (over: Partial<ChangeRequest> = {}): ChangeRequest => ({
    repo: 'acme/api',
    number: 473,
    title: 'Cache the account lookup',
    body: 'Opened by somebody who has never heard of Ogun.',
    url: 'https://github.com/acme/api/pull/473',
    headSha: 'a'.repeat(40),
    branch: 'cache-the-account-lookup',
    author: 'someone',
    isDraft: false,
    labels: ['ogun-review'],
    comments: [],
    updatedAt: '2026-11-17T10:00:00Z',
    ...over,
  })

  const source = async (name: string, conditions: Record<string, unknown> = {}) => {
    const config = sourceSchema.parse({
      kind: 'github',
      cycle: 'pr-reviewer',
      conditions: {
        repos: ['acme/api'],
        label: 'ogun-review',
        mode: 'review',
        ...conditions,
      },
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

  /** Both network seams stubbed, on the terms the rest of this suite uses them. */
  const deps = (pulls: ChangeRequest[]): SourceDeps => ({
    githubCredential: async () => ({
      state: 'ready',
      credential: { kind: 'token', token: 't', login: 'ogun-bot' },
    }),
    github: () => ({ changeRequests: async () => pulls }),
  })

  /**
   * A poll is claimed before it runs, and the claim advances `lastPolledAt`, so a second
   * poll of the same row inside a cadence would be skipped. `pollSource` is called
   * directly — it is "what a poll-now button and a test both want" — which bypasses the
   * claim and lets one test walk a pull request through several rounds.
   */
  const rounds = async (row: typeof schema.sources.$inferSelect, pulls: ChangeRequest[]) =>
    pollSource(db, row, sourceSchema.parse(row.config), deps(pulls))

  test('three rounds are reviewed and the fourth is refused, in the poll a person reads', async () => {
    const { row } = await source('bounded')

    // Round 1: nothing in the ledger, so the reviewer looks.
    const first = await rounds(row, [pull()])
    assert.equal(first.outcome, 'ok')
    assert.deepEqual(first.emitted, ['acme/api#473 (round 1)'])

    /**
     * The same poll again, with nothing changed. Refused by the emission key rather than
     * by the bound — the tree has not moved, so there is nothing new to review — and
     * therefore it does **not** spend a round.
     */
    const again = await rounds(row, [pull()])
    assert.deepEqual(again.emitted, [], 'the same commit was reviewed twice')
    assert.equal(
      (await reviewRoundsSpent(db, { projectId, pullRequests: ['acme/api#473'] })).get(
        'acme/api#473',
      ),
      1,
      're-reading the same commit spent a round',
    )

    // Rounds 2 and 3: somebody pushes, twice. Both are genuinely new code.
    const second = await rounds(row, [pull({ headSha: 'b'.repeat(40) })])
    assert.deepEqual(second.emitted, ['acme/api#473 (round 2)'])
    const third = await rounds(row, [pull({ headSha: 'c'.repeat(40) })])
    assert.deepEqual(third.emitted, ['acme/api#473 (round 3)'])

    /**
     * **The fourth push, force-pushed to a commit nothing has ever seen.**
     *
     * Every key in the system is new, the branch is renamed under it, and every comment
     * has been deleted — the whole of what somebody can do to a pull request from outside.
     * The budget is counted from rows keyed on `acme/api#473`, and none of that touches a
     * row.
     */
    const fourth = await rounds(row, [
      pull({ headSha: 'f'.repeat(40), branch: 'renamed-under-it', comments: [] }),
    ])
    assert.equal(fourth.outcome, 'ok')
    assert.equal(fourth.admitted, 0, 'a force-push bought a fourth review round')
    assert.deepEqual(fourth.emitted, [])

    // And the refusal is *visible*, on the poll, with the sentence that says how to lift it.
    assert.match(fourth.detail ?? '', /already reviewed acme\/api#473 3 time\(s\)/)
    assert.match(fourth.detail ?? '', /bound of 3/)

    /**
     * Recorded on `source_polls`, not only returned — this is where a person looks when
     * the reviewer has gone quiet, and a reason that lived only in a return value would
     * be a reason nobody can read.
     */
    const polls = await db
      .select()
      .from(schema.sourcePolls)
      .where(eq(schema.sourcePolls.sourceId, row.id))
    const last = polls.sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())[0]
    assert.match(last?.detail ?? '', /bound of 3/)

    // Exactly three rows, exactly three containers.
    assert.equal(
      (await reviewRoundsSpent(db, { projectId, pullRequests: ['acme/api#473'] })).get(
        'acme/api#473',
      ),
      3,
    )
  })

  test('a different pull request has its own budget', async () => {
    const { row } = await source('per-pull-request')
    // #474 is a new number, so a new request and a new bound, even though #473 is spent.
    const result = await rounds(row, [pull({ number: 474, headSha: 'd'.repeat(40) })])
    assert.deepEqual(result.emitted, ['acme/api#474 (round 1)'])
  })

  test('a source may raise the bound, and the extra round is taken', async () => {
    const { row } = await source('generous', { maxRounds: 5 })
    const result = await rounds(row, [pull({ headSha: 'e'.repeat(40) })])
    assert.deepEqual(
      result.emitted,
      ['acme/api#473 (round 4)'],
      'raising maxRounds did not let a spent pull request be reviewed again',
    )
  })

  test('renaming the source does not give the pull request a fresh budget', async () => {
    /**
     * The ledger is keyed on `(project, external id)` so that tidying yaml does not
     * re-emit a backlog; a budget scoped to `source_name` would reset here, which is the
     * same hole in a smaller hat.
     */
    const { row } = await source('renamed-later', { maxRounds: 4 })
    const result = await rounds(row, [pull({ headSha: '1'.repeat(40) })])
    assert.equal(result.admitted, 0, 'a new source name reset the bound')
    assert.match(result.detail ?? '', /bound of 4/)
  })

  test('a revision of the same pull request is not counted as a review', async () => {
    /**
     * Both modes write a row with `external_key = acme/api#475`, deliberately — it is the
     * handle a person searches for. They are told apart by the recorded intent, and
     * counting a revision as a review would make the reviewer go quiet because somebody
     * asked for a revision: two bounds entangled.
     */
    await db.insert(schema.sourceEmissions).values({
      projectId,
      sourceName: 'pr-feedback',
      externalId: 'revision-key-475',
      externalKey: 'acme/api#475',
      digest: 'revision-key-475',
      outcome: 'emitted',
      // No `intent`, exactly as every revision row written before this key existed.
      changeRequest: { repo: 'acme/api', number: 475, branch: 'b', headSha: 'z'.repeat(40) },
    })
    assert.equal(
      (await reviewRoundsSpent(db, { projectId, pullRequests: ['acme/api#475'] })).get(
        'acme/api#475',
      ),
      undefined,
    )
  })

  test('a round whose cycle run never started is not charged for', async () => {
    /**
     * `outcome: 'failed'` means `startCycleRun` threw — no container, no agent, no review.
     * Charging for it would let one unparseable cycle definition silently eat a pull
     * request's whole budget, and it cannot spin: that round's key is already claimed.
     */
    await db.insert(schema.sourceEmissions).values({
      projectId,
      sourceName: 'pr-reviewer',
      externalId: 'never-started-476',
      externalKey: 'acme/api#476',
      digest: 'never-started-476',
      outcome: 'failed',
      detail: 'the cycle names a worker that is gone',
      changeRequest: { repo: 'acme/api', number: 476, intent: 'review', round: 1, maxRounds: 3 },
    })
    assert.equal(
      (await reviewRoundsSpent(db, { projectId, pullRequests: ['acme/api#476'] })).get(
        'acme/api#476',
      ),
      undefined,
    )
  })
})

/**
 * The permission split, asserted against the database rather than against the pure rule:
 * one pull request, two sources, and only one of them may touch it.
 */
describe('a review source reads what a revise source will not touch', () => {
  let h: Awaited<ReturnType<typeof startHarness>>
  let db: Awaited<ReturnType<typeof startHarness>>['db']
  const slug = `split-${Date.now()}`
  const runnerName = `split-runner-${Date.now()}`
  let projectId = ''

  before(async () => {
    h = await startHarness()
    db = h.db
    const [p] = await db.insert(schema.projects).values({ slug }).returning()
    projectId = p!.id
    for (const [name, permissions, skill] of [
      ['pr-reviewer', 'reviewer', 'review-a-pr'],
      ['fixer', 'modifier', 'make-a-change'],
    ] as const) {
      await db.insert(schema.workers).values({
        projectId,
        name,
        skillRef: skill,
        runtime: 'claude',
        versionHash: 'v1',
        config: { permissions },
      })
      await db
        .insert(schema.cycles)
        .values({ projectId, name, definition: singleWorkerCycle(name) })
    }
    await db.insert(schema.runners).values({
      name: runnerName,
      labels: ['claude', 'docker'],
      maxConcurrency: 5,
      enrolledAt: new Date(),
      lastSeenAt: new Date(),
    })
  })

  after(async () => {
    await db.delete(schema.projects).where(eq(schema.projects.id, projectId))
    await db.delete(schema.runners).where(eq(schema.runners.name, runnerName))
    await h.stop()
  })

  const theirs: ChangeRequest = {
    repo: 'acme/api',
    number: 900,
    title: 'Somebody else’s work',
    body: 'Not Ogun’s.',
    url: 'https://github.com/acme/api/pull/900',
    headSha: '9'.repeat(40),
    branch: 'ogun/looks-real',
    author: 'someone',
    isDraft: false,
    // Both labels on, so neither source is refused for the uninteresting reason.
    labels: ['ogun-review', 'ogun-revise'],
    comments: [
      {
        id: 'issue-1',
        author: 'someone',
        body: 'please rename the helper',
        createdAt: '2026-11-17T10:00:00Z',
        kind: 'issue',
      },
    ],
    updatedAt: '2026-11-17T10:00:00Z',
  }

  const deps: SourceDeps = {
    githubCredential: async () => ({
      state: 'ready',
      credential: { kind: 'token', token: 't', login: 'ogun-bot' },
    }),
    github: () => ({ changeRequests: async () => [theirs] }),
  }

  const source = async (name: string, cycle: string, conditions: Record<string, unknown>) => {
    const config = sourceSchema.parse({ kind: 'github', cycle, conditions })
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

  test('reviewing it is allowed; revising it is still refused', async () => {
    const review = await source('reads-it', 'pr-reviewer', {
      repos: ['acme/api'],
      label: 'ogun-review',
      mode: 'review',
    })
    const revise = await source('would-push', 'fixer', {
      repos: ['acme/api'],
      label: 'ogun-revise',
    })

    const reviewed = await pollSource(db, review.row, review.config, deps)
    assert.equal(reviewed.admitted, 1, 'a pull request Ogun did not open could not be reviewed')
    assert.deepEqual(reviewed.emitted, ['acme/api#900 (round 1)'])

    const revised = await pollSource(db, revise.row, revise.config, deps)
    assert.equal(revised.admitted, 0, 'a stranger’s branch was admitted for a force-push')
    assert.match(revised.detail ?? '', /Ogun recorded publishing/)
  })

  test('the review job reaches a runner as a review and never as something to push to', async () => {
    const [emission] = await db
      .select()
      .from(schema.sourceEmissions)
      .where(
        and(
          eq(schema.sourceEmissions.projectId, projectId),
          eq(schema.sourceEmissions.externalKey, 'acme/api#900'),
        ),
      )
    assert.ok(emission?.cycleRunId, 'the review emitted no cycle run')

    const [job] = await db
      .select()
      .from(schema.jobs)
      .where(eq(schema.jobs.cycleRunId, emission!.cycleRunId!))
    assert.ok(job, 'the emission created no job to claim')

    // Everything else queued in this database gets out of the way first: the claim is
    // bounded by the machine's capacity and older jobs would be handed back instead.
    await db
      .update(schema.jobs)
      .set({ state: 'succeeded' })
      .where(and(eq(schema.jobs.state, 'queued'), ne(schema.jobs.id, job!.id)))
    await db.update(schema.jobs).set({ state: 'queued' }).where(eq(schema.jobs.id, job!.id))

    const res = await h.fetch('/api/jobs/claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runnerName, labels: ['claude', 'docker'], capacity: 25 }),
    })
    const body = await res.text()
    assert.equal(res.status, 200, body)
    const claimed = JSON.parse(body) as {
      jobs: Array<{
        jobId: string
        review?: { repo: string; number: number; round: number; maxRounds: number; headSha: string }
        changeRequest?: unknown
        prompt: string
      }>
    }

    const mine = claimed.jobs.find((j) => j.jobId === job!.id)
    assert.ok(mine, 'the queued review job was not claimable')

    /**
     * **The load-bearing assertion of this whole file.** `changeRequest` present on a
     * claimed job means "push to this branch", and this pull request is not Ogun's. The
     * emission row carries the same `repo`, `number`, `branch` and `headSha` a revision
     * row carries, so the only thing standing between a reviewer and a force-push over
     * somebody's work is the claim reading `intent` and sending the other field.
     */
    assert.equal(mine.changeRequest, undefined, 'a review job was handed a push target')
    assert.equal(mine.review?.repo, 'acme/api')
    assert.equal(mine.review?.number, 900)
    assert.equal(mine.review?.round, 1)
    assert.equal(mine.review?.maxRounds, 3)
    // The exact tree, so the workspace is pinned to what the round was keyed to.
    assert.equal(mine.review?.headSha, '9'.repeat(40))

    // And the brief is the reviewer's, not the reviser's.
    assert.match(mine.prompt, /You are reviewing an open pull request/)
    assert.doesNotMatch(mine.prompt, /pull request you opened/)
  })

  test('a cycle run exists for the review, so the round is a visible run', async () => {
    const [emission] = await db
      .select()
      .from(schema.sourceEmissions)
      .where(
        and(
          eq(schema.sourceEmissions.projectId, projectId),
          eq(schema.sourceEmissions.externalKey, 'acme/api#900'),
        ),
      )
    const run = await db.query.cycleRuns.findFirst({
      where: eq(schema.cycleRuns.id, emission!.cycleRunId!),
    })
    assert.ok(run, 'the review round left no cycle run behind it')
    assert.equal(run.trigger, 'source:reads-it')
  })
})
