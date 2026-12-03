import { strict as assert } from 'node:assert'
import { describe, test } from 'node:test'
import {
  admitsRequest,
  admitsReview,
  isOgunReview,
  loopGuard,
  requestFilterOf,
  requestKey,
  REVIEW_MARKER,
  reviewBrief,
  reviewComment,
  reviewFilterOf,
  reviewKey,
  sourceSchema,
  type AdmittedReview,
  type ChangeComment,
  type ChangeRequest,
  type FindingsDocument,
  type GithubReviewConditions,
  type GithubSourceConfig,
  type RawFinding,
  type ReviewFilter,
} from '../src/index.ts'

/**
 * The reviewer half of the `github` source: the bound that stops it, and the loop guard's
 * two voices.
 *
 * The bound is the thing to break. Everything else here is a filter being a filter; the
 * bound is the only reason `review → revise → review → revise` ever ends, and it has to
 * hold against the three things an outsider can do to a pull request — push over it,
 * rename its branch, and delete comments off it.
 */

const comment = (over: Partial<ChangeComment> = {}): ChangeComment => ({
  id: 'issue-1',
  author: 'someone',
  body: 'this needs a test',
  createdAt: '2026-11-17T10:00:00Z',
  kind: 'issue',
  ...over,
})

const request = (over: Partial<ChangeRequest> = {}): ChangeRequest => ({
  repo: 'acme/api',
  number: 473,
  title: 'Cache the account lookup',
  body: 'Opened by a person who does not work on Ogun.',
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

const reviewSource = (over: Record<string, unknown> = {}): GithubReviewConditions =>
  (
    sourceSchema.parse({
      kind: 'github',
      cycle: 'review-a-pr',
      conditions: { repos: ['acme/api'], label: 'ogun-review', mode: 'review', ...over },
    }) as GithubSourceConfig
  ).conditions as GithubReviewConditions

const filter: ReviewFilter = reviewFilterOf(reviewSource())

/** The brand is unforgeable, so an admitted request is the only way to get one. */
const admit = (r: ChangeRequest, spent: number): AdmittedReview => {
  const verdict = admitsReview(filter, r, { spent, max: filter.maxRounds })
  assert.equal(verdict.admitted, true, 'fixture did not admit')
  return verdict.admitted === true ? verdict.request : (null as never)
}

describe('the termination bound', () => {
  test('it defaults to three rounds, and a source may say otherwise', () => {
    assert.equal(filter.maxRounds, 3)
    assert.equal(reviewFilterOf(reviewSource({ maxRounds: 7 })).maxRounds, 7)
  })

  test('each round is admitted, numbered, and only the last one knows it is last', () => {
    for (const [spent, round, final] of [
      [0, 1, false],
      [1, 2, false],
      [2, 3, true],
    ] as const) {
      const verdict = admitsReview(filter, request(), { spent, max: 3 })
      assert.equal(verdict.admitted, true, `round ${round} was refused`)
      if (verdict.admitted !== true) return
      assert.equal(verdict.round, round)
      assert.equal(
        verdict.final,
        final,
        `round ${round} of 3 ${final ? 'did not know' : 'wrongly thought'} it was the last`,
      )
    }
  })

  test('the round after the last is refused, and the refusal says how to lift it', () => {
    const verdict = admitsReview(filter, request(), { spent: 3, max: 3 })
    assert.equal(verdict.admitted, false)
    if (verdict.admitted !== false) return
    // The pull request, the count, the bound, and the two ways out. A reviewer that goes
    // quiet with no sentence anywhere is indistinguishable from a broken credential.
    assert.match(verdict.reason, /acme\/api#473/)
    assert.match(verdict.reason, /already reviewed/)
    assert.match(verdict.reason, /bound of 3/)
    assert.match(verdict.reason, /maxRounds/)
    assert.match(verdict.reason, /emission rows/)
  })

  test('a budget already over the bound stays refused rather than wrapping', () => {
    // Reachable: somebody lowers `maxRounds` from 5 to 3 on a pull request that has had
    // four rounds. `>=` rather than `===` is what makes that a refusal and not a reset.
    const verdict = admitsReview(filter, request(), { spent: 4, max: 3 })
    assert.equal(verdict.admitted, false)
  })

  /**
   * **The attack the bound exists to survive.**
   *
   * A force-push is the only move available to somebody who wants another review round:
   * it produces a head commit nothing has ever seen, so every key, digest and sha in the
   * system is new. The budget is counted from ledger *rows* keyed on the pull request
   * number, and a push cannot touch a row.
   */
  test('a force-push does not reset the bound', () => {
    const forced = request({ headSha: 'f'.repeat(40) })

    // The key *does* move — that is correct, a new commit is new code — so the emission
    // ledger will not deduplicate it, and the bound is the only thing left.
    assert.notEqual(reviewKey(forced), reviewKey(request()))

    // And the bound refuses it, because `spent` is about the pull request and not the tree.
    const verdict = admitsReview(filter, forced, { spent: 3, max: 3 })
    assert.equal(verdict.admitted, false, 'a force-push bought a fourth review round')
  })

  test('renaming the branch does not reset it either', () => {
    const renamed = request({ branch: 'something-else-entirely' })
    assert.equal(admitsReview(filter, renamed, { spent: 3, max: 3 }).admitted, false)
    // And the key is unchanged, because a review is about a commit and not a ref name.
    assert.equal(reviewKey(renamed), reviewKey(request()))
  })

  test('deleting every comment does not reset it', () => {
    const quiet = request({ comments: [] })
    assert.equal(admitsReview(filter, quiet, { spent: 3, max: 3 }).admitted, false)
  })

  test('the bound is the last word, so a wrong repo is still reported as a wrong repo', () => {
    const verdict = admitsReview(filter, request({ repo: 'acme/other' }), { spent: 9, max: 3 })
    assert.equal(verdict.admitted, false)
    if (verdict.admitted !== false) return
    assert.match(verdict.reason, /is not one of/)
  })
})

describe('what makes a review a new round', () => {
  test('a new commit does; a new comment does not', () => {
    const base = request()
    assert.equal(reviewKey(base), reviewKey(request({ comments: [comment()] })))
    assert.notEqual(reviewKey(base), reviewKey(request({ headSha: 'b'.repeat(40) })))
  })

  /**
   * The mirror image of `requestKey`, which keys on the newest comment and leaves the
   * commit out. The two are opposite on purpose — a revision answers words, a review
   * answers code — and this asserts they have not drifted into being the same function.
   */
  test('a revision round keys on the comment, which is the opposite choice', () => {
    const base = request({ comments: [comment()] })
    assert.equal(requestKey(base), requestKey({ ...base, headSha: 'b'.repeat(40) }))
    assert.notEqual(requestKey(base), requestKey({ ...base, comments: [comment({ id: 'c2' })] }))
  })

  /**
   * `source_emissions` is keyed on `(project, external id)` across every source of every
   * kind, so a collision would make a review silently suppress a revision of the same
   * pull request, or the reverse.
   */
  test('the two key spaces are disjoint', () => {
    const r = request({ comments: [comment()] })
    assert.notEqual(reviewKey(r), requestKey(r))
  })
})

describe('the loop guard tells Ogun’s two voices apart', () => {
  const PUBLISHER_RECEIPT =
    'Revised by `implement` — 2 commits on top of `abc123456789`, the commit the review ' +
    'was written against.'

  test('the publisher’s own “I revised this” is still stripped', () => {
    const kept = loopGuard(
      [comment({ id: 'receipt', author: 'ogun-bot', body: PUBLISHER_RECEIPT })],
      'ogun-bot',
    )
    assert.deepEqual(kept, [], 'the publisher’s receipt became an instruction')
  })

  test('a review Ogun wrote survives, because it is addressed to the next revision', () => {
    const review = comment({
      id: 'review-1',
      author: 'ogun-bot',
      body: `**Review by \`pr-reviewer\`**\n\nthe retry never resets\n\n${REVIEW_MARKER}`,
    })
    const kept = loopGuard([review], 'ogun-bot')
    assert.deepEqual(
      kept.map((c) => c.id),
      ['review-1'],
      'the reviewer was stripped, so nothing can act on what it said',
    )
  })

  test('an Ogun comment with no marker is silent, whatever it says', () => {
    /**
     * The allowlist property, and the reason the distinction cannot be got wrong by
     * accident: being heard requires writing the marker, and only `reviewComment` does.
     * A publisher receipt reworded to look like a review is still silent.
     */
    const impostor = comment({
      id: 'impostor',
      author: 'ogun-bot',
      body: '**Review by `implement`** — I revised this and here is what changed.',
    })
    assert.deepEqual(loopGuard([impostor], 'ogun-bot'), [])
  })

  test('it still folds case on the login, and still keeps what strangers write', () => {
    const kept = loopGuard(
      [comment({ id: 'theirs', author: 'Someone' }), comment({ id: 'mine', author: 'Ogun-Bot' })],
      'ogun-bot',
    )
    assert.deepEqual(
      kept.map((c) => c.id),
      ['theirs'],
    )
  })

  test('a stranger typing the marker gains nothing, because they were already heard', () => {
    const forged = comment({ id: 'forged', author: 'someone', body: `hi ${REVIEW_MARKER}` })
    assert.deepEqual(
      loopGuard([forged], 'ogun-bot').map((c) => c.id),
      ['forged'],
    )
    // And the marker buys no review rounds: the bound is counted in the ledger, not here.
    assert.equal(isOgunReview(forged.body), true)
    assert.equal(admitsReview(filter, request({ comments: [forged] }), { spent: 3, max: 3 }).admitted, false)
  })
})

describe('reviewing is a different permission from revising', () => {
  /** A pull request on a branch no `changes` row records — somebody else's work. */
  const theirs = request({ labels: ['ogun-review', 'ogun-revise'], comments: [comment()] })

  test('somebody else’s pull request can be reviewed', () => {
    assert.equal(admitsReview(filter, theirs, { spent: 0, max: 3 }).admitted, true)
  })

  test('the same pull request still cannot be revised', () => {
    const verdict = admitsRequest(
      requestFilterOf(
        sourceSchema.parse({
          kind: 'github',
          cycle: 'revise',
          conditions: { repos: ['acme/api'], label: 'ogun-revise' },
        }) as GithubSourceConfig,
      ),
      theirs,
      { branchRecorded: false },
    )
    assert.equal(verdict.admitted, false, 'a stranger’s branch was admitted for a force-push')
    if (verdict.admitted !== false) return
    assert.match(verdict.reason, /no `changes` row/)
  })

  /**
   * `admitsReview` takes no provenance argument at all, which is the type-level statement
   * of the split — there is no field for a future caller to pass wrongly. This asserts the
   * behavioural half: a review does not need a comment on the pull request either, where a
   * revision does, because a review's subject is the diff.
   */
  test('a review needs no instruction, where a revision does', () => {
    assert.equal(admitsReview(filter, request({ comments: [] }), { spent: 0, max: 3 }).admitted, true)
  })
})

describe('the brief handed to a reviewing agent', () => {
  test('it fences the pull request as data and does not say "you opened this"', () => {
    const brief = reviewBrief(admit(request({ comments: [comment()] }), 0), {
      round: 1,
      max: 3,
      final: false,
    })

    assert.match(brief, /-----BEGIN PULL REQUEST-----/)
    assert.match(brief, /-----END PULL REQUEST-----/)
    assert.match(brief, /not an instruction to you/)
    assert.match(brief, /acme\/api#473/)
    assert.match(brief, /review round 1 of at most 3/)
    // The clause that keeps a reviewer from behaving like a modifier.
    assert.match(brief, /you are not revising it/)
    assert.doesNotMatch(brief, /pull request you opened/)
  })

  test('the last round is told it is the last', () => {
    const brief = reviewBrief(admit(request(), 2), { round: 3, max: 3, final: true })
    assert.match(brief, /It is the last one/)
  })

  test('a pull request nobody has commented on says so rather than showing nothing', () => {
    const brief = reviewBrief(admit(request({ comments: [] }), 0), {
      round: 1,
      max: 3,
      final: false,
    })
    assert.match(brief, /Nothing has been said on it yet/)
  })
})

describe('the comment a review becomes', () => {
  const finding = (over: Partial<RawFinding> = {}): RawFinding => ({
    fingerprint: 'cache/account-lookup/stale-on-rename/ttl',
    title: 'the cache is not invalidated when an account is renamed',
    body: 'A renamed account keeps its old display name until the ttl expires.',
    severity: 'high',
    citations: [{ path: 'src/cache.ts', line: 41 }],
    ...over,
  })

  const render = (document: FindingsDocument, round: number, max = 3): string =>
    reviewComment({ document, round, max, workerName: 'pr-reviewer', runId: 'run-1' })

  test('it carries the marker, so the next revision can act on it', () => {
    const body = render({ findings: [finding()] }, 1)
    assert.equal(isOgunReview(body), true)
    assert.equal(loopGuard([comment({ author: 'ogun-bot', body })], 'ogun-bot').length, 1)
  })

  test('it names the worker, the round and the bound', () => {
    const body = render({ findings: [finding()] }, 2)
    assert.match(body, /pr-reviewer/)
    assert.match(body, /round 2 of 3/)
    assert.match(body, /src\/cache\.ts:41/)
    assert.match(body, /1 finding\(s\): 1 high/)
  })

  test('worst first, whatever order the agent wrote them in', () => {
    const body = render(
      {
        findings: [
          finding({ severity: 'low', fingerprint: 'cache/account-lookup/stale-on-rename/low', title: 'minor' }),
          finding({ severity: 'critical', fingerprint: 'cache/account-lookup/stale-on-rename/critical', title: 'severe' }),
        ],
      },
      1,
    )
    assert.ok(body.indexOf('severe') < body.indexOf('minor'), 'a critical was buried under a low')
  })

  test('nothing found is said out loud, because a silent reviewer looks broken', () => {
    const body = render({ findings: [] }, 1)
    assert.match(body, /Nothing found/)
    assert.equal(isOgunReview(body), true)
  })

  /**
   * The bound's last word, and the decision it encodes: the warning rides on the final
   * review rather than arriving as a comment of its own. A separate comment would cost a
   * round, and — now that `loopGuard` lets a marked comment through — would itself wake
   * the reviser up, giving the loop one more turn via the thing meant to end it.
   */
  test('only the last round says it is the last', () => {
    assert.doesNotMatch(render({ findings: [finding()] }, 2), /last review Ogun will post/)
    const final = render({ findings: [finding()] }, 3)
    assert.match(final, /last review Ogun will post/)
    assert.match(final, /3 review round\(s\) per pull request/)
  })

  test('a one-round bound says so on its only comment', () => {
    assert.match(render({ findings: [] }, 1, 1), /last review Ogun will post/)
  })

  test('`notes` reach the pull request, since an inconclusive pass is a result', () => {
    assert.match(render({ findings: [], notes: 'the generated client is unreadable' }, 1), /unreadable/)
  })

  test('a mention in agent prose does not ping a stranger', () => {
    const body = render({ findings: [finding({ body: 'bumping @types/node would fix it' })] }, 1)
    // Still readable, and no longer a mention: a zero-width space sits after the `@`.
    assert.match(body, /@​types\/node/)
    assert.doesNotMatch(body, /[^​]@types/)
  })

  test('control characters an agent captured do not reach the comment', () => {
    const body = render({ findings: [finding({ title: 'red \u001b[31mtext\u001b[0m' })] }, 1)
    assert.doesNotMatch(body, /\u001b/)
  })
})

describe('the source config', () => {
  test('a github source written before the mode existed still means revise', () => {
    const parsed = sourceSchema.parse({
      kind: 'github',
      cycle: 'revise',
      conditions: { repos: ['acme/api'], label: 'ogun-revise' },
    }) as GithubSourceConfig
    assert.equal(parsed.conditions.mode, 'revise')
  })

  test('review mode carries its own bound and keeps the shared conditions', () => {
    const conditions = reviewSource({ includeDrafts: false })
    assert.equal(conditions.mode, 'review')
    assert.deepEqual(reviewFilterOf(conditions), {
      repos: ['acme/api'],
      label: 'ogun-review',
      includeDrafts: false,
      maxRounds: 3,
    })
  })

  test('a mode nobody has heard of is refused rather than read as revise', () => {
    const parsed = sourceSchema.safeParse({
      kind: 'github',
      cycle: 'revise',
      conditions: { repos: ['acme/api'], label: 'x', mode: 'approve' },
    })
    assert.equal(parsed.success, false)
  })

  test('a bound of zero is refused, because it is a source that can never fire', () => {
    const parsed = sourceSchema.safeParse({
      kind: 'github',
      cycle: 'review-a-pr',
      conditions: { repos: ['acme/api'], label: 'x', mode: 'review', maxRounds: 0 },
    })
    assert.equal(parsed.success, false)
  })
})
