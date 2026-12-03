import { strict as assert } from 'node:assert'
import { describe, test } from 'node:test'
import { isOgunReview, type FindingsDocument, type RunOutcome } from '@ogun/core'
import { publishReview } from '../src/publish-review.ts'
import type { PublishRemote } from '../src/publish.ts'

/**
 * The one write a reviewer makes, and the three conditions under which it must not happen.
 *
 * The seam is faked — `pr-comment.test.ts` drives the real `gh` for the argv question —
 * because what is asserted here is *whether* a comment is posted, which is the half that
 * puts Ogun's name on somebody else's pull request.
 */

const document: FindingsDocument = {
  findings: [
    {
      fingerprint: 'cache/account-lookup/stale-on-rename/ttl',
      title: 'the cache is not invalidated when an account is renamed',
      body: 'A renamed account keeps its old display name until the ttl expires.',
      severity: 'high',
      citations: [{ path: 'src/cache.ts', line: 41 }],
    },
  ],
}

const review = { repo: 'acme/api', number: 473, branch: 'theirs', headSha: 'a'.repeat(40), round: 2, maxRounds: 3 }

/** Records what it was asked to say, and refuses everything that would push. */
const recorder = () => {
  const comments: Array<{ repo: string; number: number; body: string }> = []
  const notes: string[] = []
  const remote: PublishRemote = {
    openPullRequestBranches: async () => assert.fail('a review asked about open branches'),
    headOf: async () => assert.fail('a review read a remote branch head'),
    publish: async () => assert.fail('a review opened a pull request'),
    revise: async () => assert.fail('a review pushed commits'),
    unlabel: async () => assert.fail('a review took a label off'),
    ready: async () => assert.fail('a review marked a pull request ready'),
    comment: async (input) => {
      comments.push(input)
    },
  }
  return {
    remote,
    comments,
    notes,
    note: (text: string) => {
      notes.push(text)
    },
  }
}

const run = async (over: {
  outcome?: RunOutcome
  document?: unknown
  remote?: Partial<PublishRemote>
}) => {
  const r = recorder()
  await publishReview({
    remote: { ...r.remote, ...over.remote },
    review,
    document: 'document' in over ? over.document : document,
    workerName: 'pr-reviewer',
    runId: 'run-1',
    outcome: over.outcome ?? 'approved',
    note: r.note,
  })
  return r
}

describe('a reviewer’s answer on the pull request', () => {
  test('an approved run posts one comment, carrying the marker and the round', async () => {
    const r = await run({})
    assert.equal(r.comments.length, 1)
    const [posted] = r.comments
    assert.equal(posted?.repo, 'acme/api')
    assert.equal(posted?.number, 473)
    assert.match(posted?.body ?? '', /round 2 of 3/)
    assert.match(posted?.body ?? '', /src\/cache\.ts:41/)
    /**
     * The marker, which is what makes this comment an instruction the revise source can
     * act on. Without it the reviewer's words are stripped by `loopGuard` and nothing
     * downstream can ever answer them.
     */
    assert.equal(isOgunReview(posted?.body ?? ''), true)
    assert.match(r.notes.join('\n'), /review posted on acme\/api#473/)
  })

  /**
   * The gate's verdict is the control plane's, not this runner's. `changes-requested`
   * means the output was rejected and **nothing was persisted** — so posting the prose
   * would put a review on a pull request that Ogun's own record does not contain, which
   * nobody can later look up, dismiss or re-adjudicate.
   */
  for (const outcome of ['changes-requested', 'unproved', 'error', 'declined'] as const) {
    test(`a run recorded as ${outcome} posts nothing`, async () => {
      const r = await run({ outcome })
      assert.deepEqual(r.comments, [])
      assert.match(r.notes.join('\n'), new RegExp(`recorded this run as "${outcome}"`))
    })
  }

  test('a document this build cannot read posts nothing rather than guessing', async () => {
    // A worker may legitimately skip the schema lens (§4.10), so "the gate passed" does
    // not by itself mean the document has a `findings` array.
    const r = await run({ document: { findings: 'all of them' } })
    assert.deepEqual(r.comments, [])
    assert.match(r.notes.join('\n'), /no findings document this build can read/)
  })

  test('a reviewer that found nothing still says so', async () => {
    const r = await run({ document: { findings: [] } satisfies FindingsDocument })
    assert.equal(r.comments.length, 1)
    assert.match(r.comments[0]?.body ?? '', /Nothing found/)
  })

  /**
   * The findings are already in the inbox — the report happens before this — so a comment
   * GitHub refused is a delivery failure for a review that exists. Throwing would mark the
   * run `error` and feed the per-worker failure breaker on a fault that is not the
   * worker's.
   */
  test('a comment GitHub refuses is recorded on the run and does not fail it', async () => {
    const r = await run({
      remote: {
        comment: async () => {
          throw new Error('HTTP 404 Not Found')
        },
      },
    })
    assert.deepEqual(r.comments, [])
    const notes = r.notes.join('\n')
    assert.match(notes, /could not be posted on acme\/api#473/)
    assert.match(notes, /404/)
    // And the honest sentence about the bound: an attempt is what costs a container.
    assert.match(notes, /still counted against the bound/)
  })
})
