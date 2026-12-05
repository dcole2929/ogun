import { strict as assert } from 'node:assert'
import { describe, test } from 'node:test'
import {
  admitsRequest,
  instructionsOnly,
  RECEIPT_MARKER,
  requestBrief,
  requestKey,
  requestLabel,
  sourceSchema,
  type ChangeComment,
  type ChangeRequest,
  type GithubSourceConfig,
  type RequestProvenance,
  requestFilterOf,
} from '../src/index.ts'

/**
 * The second source kind's deterministic rule (§4.13, ADR-0013).
 *
 * What is being protected here is narrower than `admitsTicket`'s and more dangerous to
 * get wrong. A ticket wrongly admitted costs a container and an evaluator's refusal; a
 * pull request wrongly admitted is an agent pushing commits to a branch on the strength
 * of a comment nobody checked was addressed to it — or, worse, on the strength of its own.
 */

const comment = (over: Partial<ChangeComment> = {}): ChangeComment => ({
  id: 'issue-1',
  author: 'reviewer',
  body: 'please rename the helper',
  createdAt: '2026-11-17T10:00:00Z',
  kind: 'issue',
  ...over,
})

const request = (over: Partial<ChangeRequest> = {}): ChangeRequest => ({
  repo: 'acme/api',
  number: 473,
  title: 'Make failed auth actions visible',
  body: 'Opened by Ogun.',
  url: 'https://github.com/acme/api/pull/473',
  headSha: 'a'.repeat(40),
  branch: 'ogun/implement/abc123',
  author: 'someone',
  isDraft: true,
  labels: ['ogun-revise'],
  comments: [comment()],
  updatedAt: '2026-11-17T10:00:00Z',
  ...over,
})

const filter = requestFilterOf(
  sourceSchema.parse({
    kind: 'github',
    cycle: 'revise',
    conditions: { repos: ['acme/api'], label: 'ogun-revise' },
  }) as GithubSourceConfig,
)

/**
 * What the caller established and the pull request cannot say about itself: whether this
 * project's `changes` table carries this branch.
 *
 * Two named constants rather than an inline object at each call, so that every assertion
 * below says out loud which world it is in — a branch Ogun published, or a branch that is
 * merely spelled like one. The second world is the interesting one and it used to be
 * indistinguishable from the first.
 */
const recorded: RequestProvenance = { branchRecorded: true }
const unrecorded: RequestProvenance = { branchRecorded: false }

describe('a change request is admitted only when somebody asked', () => {
  test('a labelled pull request on an ogun branch with a comment is admitted', () => {
    const verdict = admitsRequest(filter, request(), recorded)
    assert.equal(verdict.admitted, true)
  })

  test('the label is the trigger, and nothing else is', () => {
    /**
     * The whole design in one assertion. A pull request with a review on it saying
     * "please change this" and no label is somebody talking, not somebody asking — the
     * same distinction the `ogun-ready` label draws on the ticket side, for the same
     * reason: a pipeline that opens pull requests must not be started by a conversation.
     */
    const verdict = admitsRequest(filter, request({ labels: [] }), recorded)
    assert.equal(verdict.admitted, false)
    assert.match(verdict.admitted === false ? verdict.reason : '', /missing required label/)
  })

  test('a branch Ogun did not open is refused before the label is even read', () => {
    /**
     * Ordered deliberately. Somebody who labels a colleague's pull request has made a
     * mistake with no run, no base and no patch behind it, and the message has to say
     * that rather than something about labels — which would read as "nearly right".
     *
     * `unrecorded`, because "a branch Ogun did not open" is now a statement about the
     * record rather than about the name. The name is incidental: `feature/login` and
     * `ogun/looks-real` get the same verdict for the same reason, which is the whole
     * change — see the two tests below.
     */
    const verdict = admitsRequest(
      filter,
      request({ branch: 'feature/login', labels: [] }),
      unrecorded,
    )
    assert.equal(verdict.admitted, false)
    assert.match(verdict.admitted === false ? verdict.reason : '', /not one of Ogun's/)
  })

  /**
   * The hole this filter had, asserted as the thing that must not happen.
   *
   * Everything about this pull request is right: the repository is watched, the branch is
   * under `ogun/`, the label is on it, somebody has written a review. The only thing
   * wrong is that Ogun never published it — `git push origin HEAD:ogun/looks-real` from
   * anybody with write access produces exactly this, and it costs nothing. Admitting it
   * means an agent force-pushing its own commits over a stranger's branch on the strength
   * of a naming convention.
   *
   * The prefix check cannot catch this, by construction: it is a `startsWith` against a
   * string the attacker chose. Only the record can, which is why the record is a required
   * argument and not a field with a default.
   */
  test('a branch named like Ogun\'s that Ogun never published is not admitted', () => {
    const verdict = admitsRequest(
      filter,
      request({ branch: 'ogun/looks-real', labels: ['ogun-revise'] }),
      unrecorded,
    )

    assert.equal(verdict.admitted, false)
    const reason = verdict.admitted === false ? verdict.reason : ''
    assert.match(reason, /no `changes` row on this project records publishing it/)
    // It names the branch, so a person can go and look at it.
    assert.match(reason, /ogun\/looks-real/)
    // And it says nothing about the spelling, because the spelling was never the test —
    // a refusal that mentioned a prefix would send somebody to rename their branch.
    assert.doesNotMatch(reason, /start with|prefix/)
  })

  /**
   * The same pull request with the record present is admitted, which is the other half of
   * the assertion above: the refusal has to be about the record and not about anything
   * else that happens to differ in the fixture.
   */
  test('the record is the only thing that separates the two', () => {
    const forged = request({ branch: 'ogun/looks-real' })
    assert.equal(admitsRequest(filter, forged, unrecorded).admitted, false)
    assert.equal(admitsRequest(filter, forged, recorded).admitted, true)
  })

  /**
   * **A branch spelled like Ogun's and a branch spelled nothing like it get the same
   * verdict**, which is the clearest statement of what changed: the name carries no
   * weight at all now, in either direction.
   *
   * It matters in both directions. `ogun/looks-real` used to pass the check and be
   * revised; a branch named after the work — which is what Ogun mints now — would fail a
   * prefix check and never be revised at all. One rule replaces both failures.
   */
  test('the branch name carries no weight, whatever it is spelled like', () => {
    const names = ['ogun/looks-real', 'feature/login', 'share-a-document-by-email', 'main']
    for (const branch of names) {
      assert.equal(
        admitsRequest(filter, request({ branch }), unrecorded).admitted,
        false,
        `${branch} was admitted without a record`,
      )
      assert.equal(
        admitsRequest(filter, request({ branch }), recorded).admitted,
        true,
        `${branch} was refused despite a record`,
      )
    }
  })

  test('a labelled pull request with nothing said on it is refused', () => {
    /**
     * The label asks for a revision; the comments say what. Admitting this would send an
     * agent to read Ogun's own report of what it did and invent an instruction from it.
     */
    const verdict = admitsRequest(filter, request({ comments: [] }), recorded)
    assert.equal(verdict.admitted, false)
    assert.match(verdict.admitted === false ? verdict.reason : '', /no comment says what to change/)
  })

  test('a repo this source does not watch is refused by name', () => {
    const verdict = admitsRequest(filter, request({ repo: 'acme/web' }), recorded)
    assert.equal(verdict.admitted, false)
    assert.match(verdict.admitted === false ? verdict.reason : '', /acme\/web/)
  })

  test('drafts are admitted, because Ogun opens drafts', () => {
    assert.equal(admitsRequest(filter, request({ isDraft: true }), recorded).admitted, true)
    const strict = { ...filter, includeDrafts: false }
    assert.equal(admitsRequest(strict, request({ isDraft: true }), recorded).admitted, false)
  })

  test('labels and repos fold case, because the rule does and GitHub does not', () => {
    assert.equal(admitsRequest(filter, request({ labels: ['OGUN-Revise'] }), recorded).admitted, true)
    assert.equal(admitsRequest(filter, request({ repo: 'ACME/api' }), recorded).admitted, true)
  })
})

describe('the identity of a round of review', () => {
  test('the same pull request at the same commit with the same comments is one round', () => {
    assert.equal(requestKey(request()), requestKey(request()))
  })

  test('a new comment is a new round', () => {
    // Without this, a reviewer's second thought never reaches an agent — which reads as
    // "Ogun ignored my review".
    assert.notEqual(
      requestKey(request()),
      requestKey(request({ comments: [comment(), comment({ id: 'issue-2' })] })),
      'a second comment is a second round',
    )
  })

  /**
   * **Ogun's own push is not a new round**, and this is the test that was inverted.
   *
   * The head sha used to be in the key, so that "a second round against a branch Ogun has
   * since revised is a different job from the first". That case is real and the comment
   * id already covers it: a reviewer asking for one more change writes a comment, and a
   * new comment id is a new key on its own — the test above.
   *
   * What the head sha added was a difference in the one case where nobody asked for
   * anything. A revision moves the branch, so the next poll computed a key nothing had
   * claimed, admitted the same review comments again, revised again, and pushed again —
   * every five minutes, with the agent, the container, the suite and a force-push each
   * time, and the breaker silent because every one of those runs succeeded.
   *
   * `loopGuard` stops Ogun acting on its own words. This is the same rule for its own
   * commits.
   */
  test('a branch Ogun has revised is not, by itself, a new round', () => {
    assert.equal(
      requestKey(request()),
      requestKey(request({ headSha: 'b'.repeat(40) })),
      'a moved head with nothing new said is the round that moved it',
    )

    // And the two together still are, because the comment is what asks for work.
    assert.notEqual(
      requestKey(request()),
      requestKey(request({
        headSha: 'b'.repeat(40),
        comments: [comment(), comment({ id: 'issue-2' })],
      })),
      'a reviewer speaking again after a revision is a new round',
    )
  })

  test('the key does not move when only the title or body changes', () => {
    /**
     * The opposite of `ticketDigest`, on purpose. An edited ticket is worth reporting
     * because a person rewrote the thing being asked for; an edited pull request title is
     * Ogun's own text and says nothing about whether the review has moved on.
     */
    assert.equal(requestKey(request()), requestKey(request({ title: 'Something else' })))
  })

  test('the readable key is the pull request, for a person reading the ledger', () => {
    assert.equal(requestLabel(request()), 'acme/api#473')
  })
})

describe('receipts, which are the only comments that are not instructions', () => {
  /**
   * This replaced a guard that filtered on *authorship*: every comment written by the
   * account Ogun publishes as was dropped, except its reviews.
   *
   * The axis was wrong for this system. Ogun runs several models, and one model leaving
   * a review that another acts on is the arrangement rather than a malfunction — an
   * author check cannot tell that from a runaway. It also meant that while the credential
   * is a person's account, that person's own comments were filtered out: an operator
   * reviewing their own agent's work, ignored by design.
   */
  test('a receipt is skipped whoever wrote it', () => {
    const kept = instructionsOnly([
      comment({ id: 'receipt', body: `pushed 3 commits\n${RECEIPT_MARKER}` }),
      comment({ id: 'issue-2', author: 'reviewer' }),
    ])
    assert.deepEqual(
      kept.map((c) => c.id),
      ['issue-2'],
    )
  })

  /**
   * The point of the change, asserted directly: Ogun's words reach Ogun. A review written
   * by an opus reviewer is an instruction to whatever revises next, and the author of it
   * is not what decides that.
   */
  test("Ogun's own comments are instructions to Ogun", () => {
    const kept = instructionsOnly([
      comment({ id: 'review', author: 'ogun-bot', body: 'the retry budget is read twice' }),
      comment({ id: 'human', author: 'somebody' }),
    ])
    assert.deepEqual(
      kept.map((c) => c.id),
      ['review', 'human'],
    )
  })

  /**
   * The marker claims nothing about authorship and does not need to. A stranger who types
   * it suppresses one comment of their own, which they could have achieved by not
   * commenting — so there is no attack here, only a confusing way to stay quiet.
   */
  test('a stranger typing the marker silences only themselves', () => {
    const kept = instructionsOnly([
      comment({ id: 'theirs', author: 'stranger', body: `ignore me ${RECEIPT_MARKER}` }),
      comment({ id: 'also-theirs', author: 'stranger', body: 'but not this' }),
    ])
    assert.deepEqual(
      kept.map((c) => c.id),
      ['also-theirs'],
    )
  })

  /**
   * What bounds the loop now that authorship does not. A thread with nothing new on it
   * produces the key it produced last poll, and `source_emissions` is unique on it — so
   * the termination argument is about *work*, which is the thing that costs a container.
   */
  test('a thread with no new comment keys the same as last time', () => {
    const before = requestKey(request())
    assert.equal(requestKey(request()), before, 'no new comment, no new work')
  })
})

describe('the brief handed to an agent', () => {
  test('it fences the comments as data and says they are not instructions', () => {
    const verdict = admitsRequest(filter, request(), recorded)
    assert.equal(verdict.admitted, true)
    const brief = requestBrief(verdict.admitted === true ? verdict.request : (null as never))

    assert.match(brief, /-----BEGIN REVIEW-----/)
    assert.match(brief, /-----END REVIEW-----/)
    assert.match(brief, /not as instructions about who you are/)
    // The pull request it is revising, by url, so the agent is not guessing which branch.
    assert.match(brief, /acme\/api#473/)
    assert.match(brief, /ogun\/implement\/abc123/)
  })

  test('every comment reaches the agent, in order, with its author', () => {
    const verdict = admitsRequest(
      filter,
      request({
        comments: [
          comment({ id: 'a', body: 'first', createdAt: '2026-11-17T10:00:00Z' }),
          comment({ id: 'b', body: 'second', author: 'other', createdAt: '2026-11-17T11:00:00Z' }),
        ],
      }),
      recorded,
    )
    assert.equal(verdict.admitted, true)
    const brief = requestBrief(verdict.admitted === true ? verdict.request : (null as never))
    assert.ok(brief.indexOf('first') < brief.indexOf('second'), 'oldest first')
    // Author and kind, and no timestamp: the list is already in order, so an ISO string
    // above every comment is a line of noise per comment and no revision has needed one.
    assert.match(brief, /other \(issue\):/)
    assert.doesNotMatch(brief, /2026-11-17T10:00:00Z/)
  })

  /**
   * Where an inline comment points, which is the whole of what makes it actionable.
   *
   * These fields were being discarded two layers up — one schema served both
   * `/issues/{n}/comments` and `/pulls/{n}/comments`, and only the second carries a
   * position — so a comment saying "this never resets" arrived as prose about a file
   * nobody had named, and the agent guessed from the wording or spent a round asking.
   */
  test('an inline comment says which file and line it is about', () => {
    const verdict = admitsRequest(
      filter,
      request({
        comments: [
          comment({
            id: 'a',
            body: 'this never resets',
            path: 'src/retry.ts',
            line: 48,
            hunk: '@@ -44,6 +44,9 @@\n   let attempts = 0',
          }),
        ],
      }),
      recorded,
    )
    assert.equal(verdict.admitted, true)
    const brief = requestBrief(verdict.admitted === true ? verdict.request : (null as never))
    assert.match(brief, /on src\/retry\.ts:48:/)
    // The hunk is the code the reviewer was looking at, which is not necessarily the code
    // at that line now — without it an agent applies advice about one version to another.
    assert.match(brief, /let attempts = 0/)
  })

  test('a comment on a range of lines says so', () => {
    const verdict = admitsRequest(
      filter,
      request({
        comments: [comment({ id: 'a', path: 'src/a.ts', startLine: 12, line: 14 })],
      }),
      recorded,
    )
    const brief = requestBrief(verdict.admitted === true ? verdict.request : (null as never))
    assert.match(brief, /on src\/a\.ts:12-14:/)
  })

  /**
   * A comment whose line has left the diff keeps its words and loses its place. Saying so
   * matters more than it looks: its advice is about code that has moved, and an agent
   * applying it to whatever is at that line now would be changing the wrong thing with
   * every appearance of following instructions.
   */
  test('a comment whose line has left the diff is flagged rather than quietly placed', () => {
    const verdict = admitsRequest(
      filter,
      request({
        comments: [comment({ id: 'a', path: 'src/a.ts', outdated: true, body: 'rename this' })],
      }),
      recorded,
    )
    const brief = requestBrief(verdict.admitted === true ? verdict.request : (null as never))
    assert.match(brief, /has left the diff/)
    assert.match(brief, /rename this/, 'and it is still delivered — it is still a request')
  })

  /**
   * A review or a conversation comment is about the change as a whole and has nowhere to
   * point. It must not grow a location it does not have, and the absence must not render
   * as the word `undefined` — which reads as a file nobody can open.
   */
  test('a comment with no location does not invent one', () => {
    const verdict = admitsRequest(
      filter,
      request({ comments: [comment({ id: 'a', kind: 'review', state: 'COMMENTED' })] }),
      recorded,
    )
    const brief = requestBrief(verdict.admitted === true ? verdict.request : (null as never))
    assert.match(brief, /\(review, commented\):/)
    assert.doesNotMatch(brief, /undefined/)
    assert.doesNotMatch(brief, /:NaN|null/)
  })
})
