import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { policiesSchema, type GateResult, type Policies, type RunOutcome } from '@ogun/core'
import { extractPatch } from '../src/patch.ts'
import {
  branchFor,
  markReady,
  publishPatch,
  type PriorPublish,
  type PublishRemote,
} from '../src/publish.ts'
import { materializeWorkspace, rebaseOntoBase } from '../src/workspace.ts'

const run = promisify(execFile)
const git = (repo: string, args: string[]) => run('git', ['-C', repo, ...args])
const commit = (repo: string, message: string) =>
  git(repo, ['-c', 'user.name=agent', '-c', 'user.email=agent@test', 'commit', '-qm', message])

/**
 * The other half of the crossing (ADR-0005). `patch.test.ts` asserts what survives the
 * trip *out* of a workspace the runner is about to delete; this asserts what happens to it
 * on the way back in — which is the half that touches the host's real repository, runs git
 * against agent-authored content, and holds a credential.
 *
 * Almost every test here is about a gate rather than about mechanics. Getting a branch
 * onto a remote is five git commands and is hard to get wrong for long; deciding *whether*
 * to is where a naive implementation does real damage, because the obvious version — "a
 * `changes` row exists, so open a pull request" — publishes a run whose tests failed, a run
 * whose gate rejected the work, and a run that recorded nothing about tests at all.
 *
 * The remote is faked, and that fake is the credential seam paying for itself on its first
 * day: everything up to the push is exercised for real, against real git, with no token and
 * no network. The fake's `publish` really does push — to a bare repository on disk — so the
 * assertions are about a branch that exists rather than about a function having been called.
 */

const POLICIES = (over: Partial<Policies> = {}): Policies =>
  policiesSchema.parse({ ...over })

/**
 * A project as a runner sees it: a bare repository standing in for GitHub, the host's
 * checkout of it, and a workspace cloned from that checkout exactly the way a job gets one.
 */
const factory = async () => {
  const root = await mkdtemp(join(tmpdir(), 'ogun-publish-'))
  const origin = join(root, 'origin.git')
  const repo = join(root, 'repo')
  await run('git', ['init', '-q', '--bare', '-b', 'main', origin])

  const seed = join(root, 'seed')
  await mkdir(seed, { recursive: true })
  await git(seed, ['init', '-q', '-b', 'main'])
  await writeFile(join(seed, 'app.ts'), 'export const answer = 41\n')
  await git(seed, ['add', '-A'])
  await commit(seed, 'Base')
  await git(seed, ['remote', 'add', 'origin', origin])
  await git(seed, ['push', '-q', 'origin', 'main'])

  await run('git', ['clone', '-q', origin, repo])
  const baseSha = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim()

  const workspace = await materializeWorkspace({
    sourceRepo: repo,
    scratch: join(root, 'scratch'),
    runId: 'run-1',
    ref: baseSha,
  })
  return { root, origin, repo, baseSha, workspace, scratch: join(root, 'scratch') }
}

/** What a modifier leaves behind: an edit and a commit message worth reading. */
const modify = async (
  workspace: string,
  content = 'export const answer = 42\n',
  message = 'Correct the answer',
) => {
  await writeFile(join(workspace, 'app.ts'), content)
  await git(workspace, ['add', '-A'])
  await commit(workspace, message)
}

type Recorded = {
  /** How many times the remote was asked what is open. */
  listed: number
  /** Each branch list sent to the control plane, so "it asked, and about what" is asserted. */
  lookups: string[][]
  published: Array<{ branch: string; base: string; title: string; body: string }>
  /**
   * Every comment posted, and on which pull request. Recorded so that both halves are
   * asserted rather than assumed: what the publisher says on a pull request it opened, and
   * the paths on which it says nothing at all.
   */
  commented: Array<{ number: number; body: string }>
  /** The revision path: which branch was moved, and what it was required to be at. */
  revised: Array<{ branch: string; expect: string }>
  /** Labels cleared, so "the done signal was sent" is asserted rather than assumed. */
  unlabelled: Array<{ number: number; label: string }>
  /**
   * Pull requests handed over. Recorded because this is the only claim the publisher
   * makes, so both halves have to be assertable: that it happens when the gate is
   * satisfied, and that it does not happen when a draft is waiting on a review.
   */
  readied: number[]
}

/**
 * The world a publish happens in: what GitHub has open, and what Ogun recorded opening.
 *
 * These used to be one number, `open`, and collapsing them is exactly the bug the cap
 * had. "Three pull requests are open on this repository" and "three of Ogun's pull
 * requests are open" are different facts, and a fake that could only express the first
 * could not express the case where a human pushed a branch called `ogun/wip`.
 */
type World = {
  /** Head branches of every pull request open on the fake remote, Ogun's or not. */
  openBranches?: string[]
  /**
   * What the control plane says it recorded publishing. Defaults to all of
   * `openBranches`, so a test that only cares about the cap's arithmetic says nothing.
   *
   * `'unreachable'` is the third state and not a fourth list: the control plane could not
   * be asked at all, which the publisher must not read as "none of these are yours".
   */
  recorded?: string[] | 'unreachable'
  /**
   * What this job already published to the branch about to be minted — the collision
   * rule's input. Absent is "this job has published nothing", which is every first run.
   *
   * A real `PriorPublish`, not a convenience shorthand, because the three states are the
   * whole substance of `collisionVerdict` and a fake that could only say yes or no could
   * not express "recorded, but with no head to compare against".
   */
  prior?: PriorPublish
  failUnlabel?: boolean
  /** Set by a test that needs the handover to fail after the pull request exists. */
  failReady?: boolean
  /** Set by a test that needs the comment to fail after the pull request exists. */
  failComment?: boolean
}

/**
 * The one implementation of `PublishRemote` that exists in tests, and the reason the seam
 * is a seam: no `gh`, no token, no network — but a real `git push`, so "published" means a
 * ref appeared on a remote and not that a spy was called.
 */
const fakeRemote = (
  opts: World = {},
): { remote: PublishRemote; calls: Recorded } => {
  const calls: Recorded = {
    listed: 0,
    lookups: [],
    published: [],
    commented: [],
    revised: [],
    unlabelled: [],
    readied: [],
  }
  /** Set by a test that needs the label removal to fail after the work has landed. */
  const failUnlabel = opts.failUnlabel ?? false
  return {
    calls,
    remote: {
      async openPullRequestBranches() {
        calls.listed += 1
        return opts.openBranches ?? []
      },
      /**
       * Not faked. `repo` is the host checkout, which really does have the bare
       * repository as its `origin`, so this is the production implementation running
       * against a remote on disk — which means "the branch already exists" in a test
       * below means a ref exists on a remote, not that a stub said so.
       */
      async headOf({ repo, branch }) {
        const { stdout } = await run('git', [
          '-C',
          repo,
          'ls-remote',
          '--heads',
          'origin',
          '--',
          `refs/heads/${branch}`,
        ])
        return stdout.trim().split(/\s+/)[0] || undefined
      },
      async publish({ from, branch, base, title, body }) {
        calls.published.push({ branch, base, title, body })
        await git(from, ['push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`])
        return { url: `https://github.test/ogun/pull/${calls.published.length}` }
      },
      /**
       * A real `push --force-with-lease`, like `publish`'s real push — so a test that
       * says "the branch moved" means a ref moved on a remote, and a test that says the
       * lease held means git enforced it rather than a spy agreeing to.
       */
      async revise({ from, branch, expect }) {
        calls.revised.push({ branch, expect })
        await git(from, [
          'push',
          '--quiet',
          `--force-with-lease=refs/heads/${branch}:${expect}`,
          'origin',
          `HEAD:refs/heads/${branch}`,
        ])
      },
      async unlabel({ number, label }) {
        if (failUnlabel) throw new Error('gh: HTTP 403 Resource not accessible by integration')
        calls.unlabelled.push({ number, label })
      },
      async comment({ number, body }) {
        if (opts.failComment ?? false) throw new Error('gh: HTTP 403 Must have admin rights')
        calls.commented.push({ number, body })
      },
      async ready({ number }) {
        if (opts.failReady ?? false) throw new Error('gh: HTTP 403 Must have write access')
        calls.readied.push(number)
      },
    },
  }
}

type Argument = Parameters<typeof publishPatch>[0]

/** Everything `publishPatch` needs that is not about the case under test. */
const publishing = async (
  world: World = {},
): Promise<{
  fixture: Awaited<ReturnType<typeof factory>>
  calls: Recorded
  go: (more?: Partial<Argument>) => ReturnType<typeof publishPatch>
}> => {
  const fixture = await factory()
  await modify(fixture.workspace.path)
  const extracted = await extractPatch({
    workspace: fixture.workspace.path,
    baseSha: fixture.baseSha,
    destDir: join(fixture.root, 'patches'),
  })
  assert.ok(extracted.patch, 'the fixture produced no patch to publish')
  const { remote, calls } = fakeRemote(world)

  const base: Argument = {
    repo: fixture.repo,
    scratch: fixture.scratch,
    runId: '9f3c2a10-4b5e-4c1d-8a77-000000000001',
    workerName: 'fixer',
    defaultBranch: 'main',
    baseSha: fixture.baseSha,
    patchRef: extracted.patch.ref,
    outcome: 'dispatched',
    tests: { run: true, passed: true },
    policies: POLICIES(),
    remote,
    /**
     * The control plane's half of the cap, stubbed here for the reason the remote is: the
     * join is between a live read of GitHub and `changes.branch`, and a unit test has
     * neither a token nor a database.
     *
     * The default answers "all of them are ours", so a test about the cap's arithmetic
     * does not have to restate ownership. `'unreachable'` returns `undefined`, which is
     * the wire's way of saying the question could not be asked — a different thing from
     * an empty list, and the publisher has to treat it differently.
     */
    recordedBranches: async (branches) => {
      calls.lookups.push(branches)
      const answer = world.recorded ?? world.openBranches ?? []
      return answer === 'unreachable' ? undefined : answer
    },
    /**
     * The job-scoped half. Absent in the world is `{ state: 'none' }` rather than a
     * published row, because that is what a first run sees and a fixture should default
     * to the ordinary case.
     */
    priorPublish: async () => world.prior ?? { state: 'none' },
  }
  return { fixture, calls, go: (more = {}) => publishPatch({ ...base, ...more }) }
}

const remoteBranches = async (origin: string): Promise<string[]> =>
  (await run('git', ['-C', origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads']))
    .stdout.split('\n')
    .filter(Boolean)

test('a modifier\'s work becomes a branch on the remote and a draft pull request', async () => {
  const { fixture, calls, go } = await publishing()
  const published = await go()

  assert.ok(published.pr, `expected a pull request, got: ${published.refused}`)
  assert.equal(published.pr!.url, 'https://github.test/ogun/pull/1')
  /**
   * Named after the work, with no `ogun/` prefix and no run id. The fixture's one commit
   * is "Correct the answer", so that is the branch — a name a person reading
   * `git branch -r` learns something from.
   */
  assert.equal(published.pr!.branch, 'correct-the-answer')
  // And the commit that was pushed comes back, because the control plane has to record
  // it: without it a re-run of this job cannot prove the branch is still Ogun's.
  assert.match(published.pr!.headSha, /^[0-9a-f]{40}$/)
  assert.equal(
    published.pr!.headSha,
    (await git(fixture.origin, ['rev-parse', published.pr!.branch])).stdout.trim(),
  )

  // The branch is on the remote with the agent's commit, message and authorship intact —
  // which is the entire reason extraction uses format-patch rather than a diff.
  // `for-each-ref` sorts by refname, and the branch no longer carries a prefix that put
  // it after `main`.
  assert.deepEqual(await remoteBranches(fixture.origin), [published.pr!.branch, 'main'])
  const log = await git(fixture.origin, [
    'log',
    '-1',
    '--format=%s%n%an%n%cn',
    published.pr!.branch,
  ])
  assert.equal(log.stdout.trim(), 'Correct the answer\nagent\nogun')

  // The pull request targets the default branch and is described by the agent's own words.
  assert.equal(calls.published[0]!.base, 'main')
  assert.equal(calls.published[0]!.title, 'Correct the answer')
})

/**
 * Ogun proposes. It should not also colonise your checkout to do it: no local branch, no
 * registered worktree left over, and nothing moved under you.
 *
 * The dirty file is the point of the last two assertions. A publisher that used the
 * project's own working tree instead of a detached worktree would have to stash or check
 * out to apply the patch, and it would do that at 3am while you were halfway through
 * something.
 */
test('publishing leaves the project\'s checkout exactly as it found it', async () => {
  const { fixture, go } = await publishing()
  await writeFile(join(fixture.repo, 'app.ts'), 'export const answer = 0 // mid-edit\n')
  const headBefore = (await git(fixture.repo, ['rev-parse', 'HEAD'])).stdout

  const published = await go()
  assert.ok(published.pr, published.refused)

  assert.equal(
    await readFile(join(fixture.repo, 'app.ts'), 'utf8'),
    'export const answer = 0 // mid-edit\n',
    'the publisher wrote over an uncommitted edit in the project checkout',
  )
  assert.equal((await git(fixture.repo, ['rev-parse', 'HEAD'])).stdout, headBefore)

  /**
   * Every local branch, not a glob. This used to list `ogun/*`, which only worked while
   * the publisher's branches were the only ones with that shape — without a prefix there
   * is no pattern to match on, so the assertion is that the checkout still has exactly
   * the branch it was cloned with.
   */
  const branches = (await git(fixture.repo, ['branch', '--format=%(refname:short)'])).stdout
    .trim()
    .split('\n')
  assert.deepEqual(branches, ['main'], 'a local branch was left behind; the push is HEAD:refs/heads/…')

  const worktrees = (await git(fixture.repo, ['worktree', 'list'])).stdout.trim().split('\n')
  assert.equal(worktrees.length, 1, `a scratch worktree survived: ${worktrees.join(' | ')}`)
  assert.equal(existsSync(join(fixture.scratch, 'publish', '9f3c2a10-4b5e-4c1d-8a77-000000000001')), false)
})

/**
 * The gate this whole module exists for, and the one a naive implementation collapses.
 *
 * `changes.tests_passed` is nullable, and **null is not false**. It is null for a run
 * recorded before the tests gate existed and for a run whose patch could not be extracted —
 * both of which said nothing whatsoever about tests. All three cases refuse, so a test that
 * only asserted "nothing was published" would pass against an implementation that treats
 * them as one thing. What it must not do is describe them identically: one is fixed by
 * re-running the worker, one by fixing the harness, and one by fixing the code, and the
 * person reading the timeline has to be able to tell which (principle 6).
 */
test('null tests_passed is refused as an absence, not reported as a failure', async () => {
  const { calls, go } = await publishing()

  const silent = await go({ tests: {} })
  const neverRan = await go({ tests: { run: false, passed: false } })
  const failed = await go({ tests: { run: true, passed: false } })

  for (const outcome of [silent, neverRan, failed]) {
    assert.equal(outcome.pr, undefined)
    assert.ok(outcome.refused)
  }
  assert.equal(calls.published.length, 0, 'a refused run reached the remote')

  assert.match(silent.refused!, /no test result at all/)
  assert.match(silent.refused!, /absence/)
  assert.match(neverRan.refused!, /never executed/)
  assert.match(failed.refused!, /suite failed/)

  const reasons = new Set([silent.refused, neverRan.refused, failed.refused])
  assert.equal(reasons.size, 3, 'two of the three test outcomes are reported with one sentence')
})

/**
 * A `changes` row is an artifact record, not a work queue (§4.4). A row exists for a run
 * the verify gate rejected — `finalizeRun` derives such a run's `dispatched` down to
 * `changes-requested` — and the patch is on disk either way. The outcome the *control
 * plane* recorded is the only thing that says the work is publishable.
 */
test('a run whose gate rejected the work is not published, patch on disk or not', async () => {
  const { calls, go } = await publishing()
  for (const outcome of ['changes-requested', 'approved', 'error', 'skipped'] as RunOutcome[]) {
    const result = await go({ outcome })
    assert.equal(result.pr, undefined, `${outcome} was published`)
    assert.match(result.refused!, new RegExp(`"${outcome}"`))
  }
  assert.equal(calls.published.length, 0)
})

/**
 * The PR cap (§4.6), counted against what is open on the remote right now rather than
 * against anything this run knows. Merging one has to make room immediately, which is only
 * true if the count is a live read (ADR-0004).
 *
 * Zero is included because it is the useful value nobody thinks to allow: it stops
 * publishing without stopping modifiers, which is what you want while you are still
 * deciding whether to trust a worker.
 */
test('the pr cap refuses on what is already open, and zero means publish nothing', async () => {
  // Named the way branches are named now, which is also the point: nothing about these
  // strings tells the cap whose they are. The record does.
  const three = ['share-a-document-by-email', 'pin-the-sidebar', 'rename-the-helper']

  const atCap = await publishing({ openBranches: three })
  const full = await atCap.go({ policies: POLICIES({ maxOpenPullRequests: 3 }) })
  assert.equal(full.pr, undefined)
  assert.match(full.refused!, /3 ogun pull request\(s\) are already open/)
  assert.equal(atCap.calls.published.length, 0)
  assert.equal(await remoteBranches(atCap.fixture.origin).then((b) => b.length), 1)
  // The branches it asked the control plane about are the ones GitHub said were open —
  // all of them, unfiltered, because the prefix is not what decides ownership any more.
  assert.deepEqual(atCap.calls.lookups, [three])

  const room = await publishing({ openBranches: three.slice(0, 2) })
  assert.ok((await room.go({ policies: POLICIES({ maxOpenPullRequests: 3 }) })).pr)

  const off = await publishing()
  const stopped = await off.go({ policies: POLICIES({ maxOpenPullRequests: 0 }) })
  assert.equal(stopped.pr, undefined)
  assert.match(stopped.refused!, /maxOpenPullRequests is 0/)
})

/**
 * The product owner's complaint, as an assertion: *"there's nothing stopping a human from
 * creating a branch with ogun/ prefix anyway."*
 *
 * Three pull requests are open and every one of them is named like Ogun's, so the old
 * count — `startsWith('ogun/')` — made this project full. Only one is in `changes`. A cap
 * that stops Ogun publishing because a colleague pushed `ogun/wip` is a cap enforcing
 * somebody else's work against Ogun's quota, and the branch was never the evidence: the
 * record is.
 *
 * The legacy case rides along in the same assertion deliberately. A pull request Ogun
 * opened before `changes.branch` was filled, or one whose row was lost, is
 * indistinguishable from a forged one here and is treated the same — not counted. That is
 * the fail-*open* direction, and it is the right one for a throttle: refusing to publish
 * work that passed every gate because a record is missing is worse than briefly allowing
 * one pull request too many. The revision filter makes the opposite choice, because being
 * wrong there means force-pushing over a stranger.
 */
test('a branch Ogun never recorded does not fill the cap, however it is named', async () => {
  const world = {
    openBranches: ['ogun/fixer/aaa1', 'ogun/wip', 'ogun/please-review'],
    recorded: ['ogun/fixer/aaa1'],
  }

  const { calls, go } = await publishing(world)
  const published = await go({ policies: POLICIES({ maxOpenPullRequests: 3 }) })
  assert.ok(published.pr, `expected a publish, got: ${published.refused}`)
  assert.equal(calls.published.length, 1)

  // And the one recorded branch does still count: a cap of 1 is full.
  const tight = await publishing(world)
  const refused = await tight.go({ policies: POLICIES({ maxOpenPullRequests: 1 }) })
  assert.equal(refused.pr, undefined)
  assert.match(refused.refused!, /1 ogun pull request\(s\) are already open/)
  assert.match(refused.refused!, /recorded publishing/)
})

/**
 * The cap must not switch itself off when the control plane cannot be asked.
 *
 * `undefined` from the lookup is "I could not find out", which is not "none of these are
 * yours". Reading it as the latter would count zero and publish, which means an outage
 * silently removes the only bound on how many pull requests an unattended modifier can
 * open — at the moment a runaway is least likely to be noticed. There is also no
 * name-shaped rule left to fall back on: that was the `ogun/` prefix, and it is gone
 * because it counted the wrong branches.
 *
 * So nothing is published, on exactly the reasoning `refuseBefore` already uses for a
 * policy it could not read. The patch survives on disk. Note this is *not* the
 * missing-record case above: an absent record is evidence, and an unreachable database is
 * not, and the two sentences have to differ because one is fixed by looking at GitHub and
 * the other by looking at the control plane.
 */
test('a cap that could not be established publishes nothing, rather than guessing', async () => {
  const { calls, go } = await publishing({
    openBranches: ['share-a-document-by-email'],
    recorded: 'unreachable',
  })

  const refused = await go({ policies: POLICIES({ maxOpenPullRequests: 3 }) })
  assert.equal(refused.pr, undefined)
  assert.match(refused.refused!, /could not be established/)
  assert.match(refused.refused!, /nothing is published on a guessed cap/)
  assert.equal(calls.published.length, 0, 'a cap nobody knew still let a publish through')

  // And it is a different sentence from the policy that could not be read, which is the
  // other way the cap can be unknown (principle 6).
  const noPolicy = await publishing()
  const other = await noPolicy.go({ policies: undefined })
  assert.notEqual(other.refused, refused.refused)
})

/**
 * The cap is read from the blob at the pinned base, so an agent cannot raise its own — and
 * when that blob cannot be read at all, nothing is published on a guessed policy. Fail
 * closed: the patch survives on disk and a fixed config makes the run publishable again,
 * where guessing the defaults would hand three pull requests to a project that had set the
 * cap to zero.
 */
test('a policy that could not be established publishes nothing', async () => {
  const { calls, go } = await publishing()
  const result = await go({ policies: undefined })
  assert.equal(result.pr, undefined)
  assert.match(result.refused!, /could not be read/)
  assert.equal(calls.listed, 0, 'the remote was consulted before the policy was known')
  assert.deepEqual(calls.lookups, [], 'the control plane was consulted for a cap nobody knew')
  assert.equal(calls.published.length, 0)
})

/**
 * A patch that will not apply is a real failure and must read like one — with the base it
 * failed against, so the reader can tell "the agent rewrote history" from "the mbox is
 * corrupt". It must also leave nothing behind: a registered worktree pointing at a deleted
 * scratch directory is what makes the *next* publish fail for an unrelated reason.
 */
test('a patch that does not apply refuses, and cleans up after itself', async () => {
  const { fixture, calls, go } = await publishing()
  const patchRef = join(fixture.root, 'broken.patch')
  const original = await readFile(join(fixture.root, 'patches', 'changes.patch'), 'utf8')
  await writeFile(patchRef, original.replace('export const answer = 41', 'something else entirely'))

  const result = await go({ patchRef })
  assert.equal(result.pr, undefined)
  assert.match(result.refused!, /does not apply to/)
  assert.match(result.refused!, new RegExp(fixture.baseSha.slice(0, 12)))
  assert.equal(calls.published.length, 0)

  const worktrees = (await git(fixture.repo, ['worktree', 'list'])).stdout.trim().split('\n')
  assert.equal(worktrees.length, 1, 'a failed apply left a worktree registered')

  // And the next publish of the same run still works, which is what the cleanup is for.
  assert.ok((await go()).pr)
})

/**
 * Branch names are **built**, never passed through.
 *
 * Nothing in the publisher goes near a shell, so the classic quoting attack is already
 * dead; what is not dead is argument injection. A ref beginning with `-` is read by git as
 * an option, and `--upload-pack=<command>` on a push is arbitrary code.
 *
 * **This used to say "a branch derived from something an agent wrote is one feature
 * away".** It is here: the name is a ticket key and the first commit's subject. The
 * subject is the one that matters — an agent wrote it, inside a sandbox, and a modifier
 * prompt-injected into committing `--upload-pack=sh` would otherwise be handing an
 * argument to `git push`. The ticket is less exciting and not safe either: it is whatever
 * the tracker returned as an identifier, carried through a poll and a database column.
 *
 * So every hostile string goes through all three inputs, separately and together, and the
 * shape they are checked against is the stricter one — a single component, because the
 * worker/run separators went with the prefix.
 */
test('a branch name cannot be made into an argument, a path, or an illegal ref', () => {
  const hostile = [
    '--upload-pack=touch /tmp/pwned',
    '-o ProxyCommand=sh',
    '../../../etc/passwd',
    'a b; rm -rf /',
    'refs/heads/main',
    'feature..main',
    'branch.lock',
    'HEAD@{0}',
    '...',
    '🙂',
    '',
  ]
  const safe = (branch: string, from: string) => {
    assert.match(branch, /^[a-z0-9][a-z0-9._-]*$/, `${from} -> ${branch}`)
    assert.ok(!branch.includes('..'), branch)
    assert.ok(!branch.includes('/'), branch)
    assert.ok(!branch.startsWith('-') && !branch.endsWith('.lock'), branch)
    assert.ok(branch.length <= 60, `${from} -> ${branch}`)
  }

  for (const bad of hostile) {
    safe(branchFor({ ticket: bad, workerName: 'fixer' }), `ticket ${bad}`)
    safe(branchFor({ subject: bad, workerName: 'fixer' }), `subject ${bad}`)
    safe(branchFor({ workerName: bad }), `worker ${bad}`)
    // And together, because the two are joined before they are sanitised — a pair that is
    // individually harmless can still produce `..` or a leading `-` across the seam.
    safe(branchFor({ ticket: bad, subject: bad, workerName: bad }), `all three ${bad}`)
  }
})

/**
 * What a branch is called when everything is ordinary, which is the point of the change:
 * `ogun/implement/cdba0f87811b` said which modifier ran and nothing else.
 *
 * The ticket comes first because that is the thing somebody searches for; the blurb says
 * what was done.
 */
test('a branch is named after its ticket and what was done', () => {
  assert.equal(
    branchFor({
      ticket: 'HEI-35',
      subject: 'Share a document by email',
      workerName: 'implement',
    }),
    'hei-35-share-a-document-by-email',
  )

  // No ticket — a scheduled run, or a manual trigger — is just the blurb.
  assert.equal(
    branchFor({ subject: 'Pin the sidebar so main scrolls on its own', workerName: 'implement' }),
    'pin-the-sidebar-so-main-scrolls-on-its-own',
    'the 41-character example is truncated; MAX_NAME is too small',
  )

  /**
   * And the two fallbacks, both reachable rather than defensive: nothing readable in
   * either part falls back to the worker, and a worker that is pure punctuation falls
   * back to `modifier`.
   */
  assert.equal(branchFor({ workerName: 'implement' }), 'implement')
  assert.equal(branchFor({ subject: '🙂', workerName: 'implement' }), 'implement')
  assert.equal(branchFor({ ticket: '...', subject: '...', workerName: '...' }), 'modifier')

  /**
   * **Two runs of the same work name themselves the same way**, where the run id used to
   * make them differ. That is the point of removing it, and it is why `collisionVerdict`
   * exists — asserted here so the property is recorded as intended rather than discovered
   * as a bug.
   */
  assert.equal(
    branchFor({ ticket: 'HEI-35', subject: 'Correct the answer', workerName: 'fixer' }),
    branchFor({ ticket: 'HEI-35', subject: 'Correct the answer', workerName: 'fixer' }),
  )
})

test('git accepts every branch name the sanitizer produces', async () => {
  for (const raw of ['--upload-pack=x', 'Fix The Thing', 'a/b/c', 'ünïcode', '....lock']) {
    for (const branch of [
      branchFor({ ticket: raw, workerName: 'fixer' }),
      branchFor({ subject: raw, workerName: 'fixer' }),
      branchFor({ ticket: raw, subject: raw, workerName: 'fixer' }),
      branchFor({ workerName: raw }),
    ]) {
      // Fully qualified, which is also the form the push uses: `check-ref-format` has no
      // `--` of its own, and `refs/heads/…` is the one shape that cannot begin with a dash
      // however the name was built.
      await run('git', ['check-ref-format', `refs/heads/${branch}`])
    }
  }
})

/**
 * And end to end, through the input that is now the dangerous one: a **commit subject**
 * an agent wrote becomes part of the branch name, so the canary is committed rather than
 * configured.
 *
 * This test used to pass the hostile string as the worker name, which was the only route
 * into `branchFor` when the branch was `ogun/<worker>/<run>`. The subject is the route
 * now, and it is the worse one — a worker name is project config a person committed,
 * while a commit subject is written by an agent inside a sandbox. Same assertion, harder
 * input.
 *
 * Driven through `publishPatch` rather than through `branchFor`, because the unit test
 * above proves the string is safe and this proves the safe string is the one that reaches
 * git. A ticket rides along so the published name exercises both halves of the join.
 */
test('a hostile commit subject publishes to an ordinary branch and runs nothing', async () => {
  const fixture = await factory()
  const canary = join(fixture.root, 'EXECUTED')
  await modify(fixture.workspace.path, 'export const answer = 42\n', `--upload-pack=touch ${canary}`)
  const extracted = await extractPatch({
    workspace: fixture.workspace.path,
    baseSha: fixture.baseSha,
    destDir: join(fixture.root, 'patches'),
  })
  const { remote } = fakeRemote()

  const published = await publishPatch({
    repo: fixture.repo,
    scratch: fixture.scratch,
    runId: '9f3c2a10-4b5e-4c1d-8a77-000000000004',
    workerName: 'fixer',
    defaultBranch: 'main',
    ticket: 'HEI-35',
    baseSha: fixture.baseSha,
    patchRef: extracted.patch!.ref,
    outcome: 'dispatched',
    tests: { run: true, passed: true },
    policies: POLICIES(),
    remote,
    recordedBranches: async () => [],
    priorPublish: async () => ({ state: 'none' }),
  })

  assert.ok(published.pr, published.refused)
  assert.equal(existsSync(canary), false, 'the commit subject was executed as a git option')
  // The ticket leads, the sanitised subject follows. Beyond that the name is asserted as
  // properties rather than against a literal, because restating the whole expected string
  // would be a second copy of the sanitizer agreeing with itself.
  assert.match(published.pr!.branch, /^hei-35-upload-pack-touch-/)
  assert.match(published.pr!.branch, /^[a-z0-9][a-z0-9._-]*$/)
  assert.ok(!published.pr!.branch.includes(' '), published.pr!.branch)
  assert.ok((await remoteBranches(fixture.origin)).includes(published.pr!.branch))
})

/**
 * `git am` runs hooks, and a worktree shares `.git/config` and `core.hooksPath` with the
 * repository it was made from. That repository is not agent-authored the way a workspace
 * is — but it is a repository into which agent patches get merged, and `core.fsmonitor`
 * fires on any command that refreshes the index, which `am` does repeatedly.
 *
 * The same canary `git-hardening.test.ts` uses, for the same reason: this is the guard
 * that stops the host running a string somebody left lying around, and it is invisible
 * until it is gone.
 */
test('applying a patch does not run the repository\'s hooks or fsmonitor on the host', async () => {
  const { fixture, go } = await publishing()
  const canary = join(fixture.root, 'EXECUTED')
  await git(fixture.repo, ['config', 'core.fsmonitor', `touch ${canary}; echo`])
  await mkdir(join(fixture.repo, '.git', 'hooks'), { recursive: true })
  for (const hook of ['pre-applypatch', 'post-applypatch', 'applypatch-msg']) {
    const path = join(fixture.repo, '.git', 'hooks', hook)
    await writeFile(path, `#!/bin/sh\ntouch ${canary}\n`)
    await chmod(path, 0o755)
  }

  const published = await go()
  assert.ok(published.pr, published.refused)
  assert.equal(existsSync(canary), false, 'the host ran a command the repository supplied')
})

/**
 * The pull request body is the one place agent prose is embedded in something GitHub
 * *interprets*. `Closes #12` in a body closes issue 12 on merge, and `@name` notifies a
 * person — neither of which an agent should be able to do by writing the most natural
 * sentence in the world into a commit message.
 *
 * Inside a fence GitHub does neither, so the property is that the content cannot get out
 * of the fence: a message containing its own backtick run must not be able to close it
 * early. Asserted on the fence arithmetic rather than on a fixed string, because the point
 * is that it adapts.
 */
test('commit messages cannot escape the fence in the pull request body', async () => {
  const fixture = await factory()
  const message = [
    'Fix the retry loop',
    '',
    'Closes #12, and cc @someone.',
    '```',
    'code the agent quoted',
    '`````',
  ].join('\n')
  await modify(fixture.workspace.path, 'export const answer = 42\n', message)
  const extracted = await extractPatch({
    workspace: fixture.workspace.path,
    baseSha: fixture.baseSha,
    destDir: join(fixture.root, 'patches'),
  })
  const { remote, calls } = fakeRemote()

  const published = await publishPatch({
    repo: fixture.repo,
    scratch: fixture.scratch,
    runId: '9f3c2a10-4b5e-4c1d-8a77-000000000002',
    workerName: 'fixer',
    defaultBranch: 'main',
    baseSha: fixture.baseSha,
    patchRef: extracted.patch!.ref,
    outcome: 'dispatched',
    tests: { run: true, passed: true },
    policies: POLICIES(),
    remote,
    // Nothing is open on this fixture's remote, so the cap is satisfied whatever the
    // answer is; the stubs exist because the parameters are required on purpose.
    recordedBranches: async () => [],
    priorPublish: async () => ({ state: 'none' }),
  })
  assert.ok(published.pr, published.refused)

  const body = calls.published[0]!.body
  const fence = body.match(/^(`{3,})$/m)?.[1] ?? ''
  assert.ok(fence.length >= 6, `fence "${fence}" is not longer than the message's own`)

  const [, inside = ''] = body.split(fence)
  assert.ok(inside.includes('Closes #12'), 'the closing keyword is outside the fence')
  assert.ok(inside.includes('@someone'), 'the mention is outside the fence')
  assert.ok(body.includes('draft'), 'the body does not say nobody has read this')
})

/**
 * More than one commit gets a manufactured title rather than the first subject. "Fix the
 * retry loop" on a branch that also rewrote the scheduler misleads exactly the person the
 * title exists to inform.
 */
test('a multi-commit branch is not titled after one of its commits', async () => {
  const fixture = await factory()
  await modify(fixture.workspace.path, 'export const answer = 42\n', 'Fix the retry loop')
  await modify(fixture.workspace.path, 'export const answer = 43\n', 'Rewrite the scheduler')
  const extracted = await extractPatch({
    workspace: fixture.workspace.path,
    baseSha: fixture.baseSha,
    destDir: join(fixture.root, 'patches'),
  })
  const { remote, calls } = fakeRemote()

  const published = await publishPatch({
    repo: fixture.repo,
    scratch: fixture.scratch,
    runId: '9f3c2a10-4b5e-4c1d-8a77-000000000003',
    workerName: 'fixer',
    defaultBranch: 'main',
    baseSha: fixture.baseSha,
    patchRef: extracted.patch!.ref,
    outcome: 'dispatched',
    tests: { run: true, passed: true },
    policies: POLICIES(),
    remote,
    recordedBranches: async () => [],
    priorPublish: async () => ({ state: 'none' }),
  })
  assert.ok(published.pr, published.refused)
  assert.equal(calls.published[0]!.title, 'fixer: 2 commit(s)')
  assert.ok(calls.published[0]!.body.includes('Rewrite the scheduler'))
  assert.ok(calls.published[0]!.body.includes('Fix the retry loop'))
})

/**
 * `directPush: false` means Ogun proposes and never pushes to the default branch.
 *
 * This used to cover one exotic project — the `ogun/` prefix made the collision
 * impossible unless the default branch was itself under `ogun/`. Without the prefix it is
 * ordinary: a branch named after the work can be named anything a commit subject
 * slugifies to, `main` included. So the guard now does real work for every project, and
 * it does it by comparing against `input.defaultBranch` by name rather than by relying on
 * a shape that happened to exclude it.
 */
test('a default branch that collides with the minted branch is refused, not pushed to', async () => {
  const { calls, fixture, go } = await publishing()
  // Exactly what this fixture's one commit ("Correct the answer") mints.
  const branch = branchFor({ subject: 'Correct the answer', workerName: 'fixer' })
  const result = await go({ defaultBranch: branch })
  assert.equal(result.pr, undefined)
  assert.match(result.refused!, /default branch/)
  assert.match(result.refused!, /directPush/)
  assert.equal(calls.published.length, 0)
  // Nothing reached the remote, which is the half that matters: a refusal that had
  // already pushed would be the failure §4.6 promises cannot happen.
  assert.deepEqual(await remoteBranches(fixture.origin), ['main'])
})

/**
 * Name collisions, which the run id used to make unreachable and `rerun-a-failed-run`
 * makes likely: re-running a failed job creates a new `runs` row for the same job, the
 * agent writes much the same commit subject, and `branchFor` mints the same name.
 *
 * `publish` pushes without `--force` and would fail with a message about a ref that
 * exists. These assert the three answers `collisionVerdict` gives instead, and the fake's
 * `headOf` is the real implementation against a real bare repository — so "the branch
 * already exists" here means a ref exists on a remote.
 */
test('a re-run updates the branch it already published, under a lease', async () => {
  /**
   * One world, mutated between the two publishes, because that is what actually happens:
   * the first run leaves a `changes` row and the second run's lookup finds it. Two
   * separate fixtures would be two separate remotes and could not express a collision.
   */
  const world: World = {}
  const { fixture, calls, go } = await publishing(world)

  // The first publish, which is an ordinary one: the branch does not exist yet.
  const first = await go()
  assert.ok(first.pr, first.refused)
  assert.equal(first.pr!.branch, 'correct-the-answer')
  assert.equal(calls.published.length, 1)
  assert.equal(calls.revised.length, 0, 'a first publish force-pushed')
  assert.equal(first.warning, undefined, 'a first publish warned about a collision')

  /**
   * And the re-run. Same job, so the control plane now reports the branch and the head
   * the first publish left on it — and the branch really is on the remote, at that
   * commit, because the first publish put it there.
   */
  world.prior = {
    state: 'published',
    headSha: first.pr!.headSha,
    prUrl: first.pr!.url,
  }
  const again = await go()

  assert.ok(again.pr, again.refused)
  assert.equal(again.pr!.branch, 'correct-the-answer')
  // Updated in place: no second pull request, which is the bug a unique name would hide
  // by opening one.
  assert.equal(calls.published.length, 1, 'a re-run opened a second pull request')
  assert.deepEqual(calls.revised, [
    { branch: 'correct-the-answer', expect: first.pr!.headSha },
  ])
  // The url is the first pull request's, because it is the same pull request.
  assert.equal(again.pr!.url, first.pr!.url)
  // And the timeline says what happened, since nothing else would: a re-run that
  // silently moved somebody's branch is the thing worth one sentence.
  assert.match(again.warning!, /updated in place rather than opened again/)
  assert.match(again.warning!, /correct-the-answer/)
  // The cap was not consulted, because a re-run opens no pull request.
  assert.equal(calls.listed, 1, 'the re-run counted the cap it cannot affect')

  assert.deepEqual(await remoteBranches(fixture.origin), ['correct-the-answer', 'main'])
})

/**
 * The refusals, which are the half that protects somebody else's work. All three decline
 * to force-push and each says something different, because the remedies differ: delete
 * the branch, go and look at who pushed, or merge what is there.
 */
test('a branch that exists and is not provably ours is never overwritten', async () => {
  /** Somebody else's branch under a name Ogun would pick. */
  const theirs = await publishing({ prior: { state: 'none' } })
  await git(theirs.fixture.repo, ['branch', 'correct-the-answer'])
  await git(theirs.fixture.repo, ['push', '--quiet', 'origin', 'correct-the-answer'])
  const refusedTheirs = await theirs.go()
  assert.equal(refusedTheirs.pr, undefined)
  assert.match(refusedTheirs.refused!, /no record of publishing it/)
  assert.match(refusedTheirs.refused!, /correct-the-answer/)
  assert.equal(theirs.calls.revised.length, 0, 'somebody else\'s branch was force-pushed')
  // The ref on the remote is exactly where they left it.
  assert.equal(
    (await git(theirs.fixture.origin, ['rev-parse', 'correct-the-answer'])).stdout.trim(),
    theirs.fixture.baseSha,
  )

  /** Ours, but somebody has pushed to it since Ogun left. */
  const moved = await publishing({
    prior: { state: 'published', headSha: 'f'.repeat(40), prUrl: 'https://github.test/p/1' },
  })
  await git(moved.fixture.repo, ['branch', 'correct-the-answer'])
  await git(moved.fixture.repo, ['push', '--quiet', 'origin', 'correct-the-answer'])
  const refusedMoved = await moved.go()
  assert.equal(refusedMoved.pr, undefined)
  assert.match(refusedMoved.refused!, /somebody has pushed to it since/)
  assert.equal(moved.calls.revised.length, 0)

  /** Ours, recorded before `changes.head_sha` existed — recorded, but unprovable. */
  const legacy = await publishing({
    prior: { state: 'published', headSha: null, prUrl: 'https://github.test/p/1' },
  })
  await git(legacy.fixture.repo, ['branch', 'correct-the-answer'])
  await git(legacy.fixture.repo, ['push', '--quiet', 'origin', 'correct-the-answer'])
  const refusedLegacy = await legacy.go()
  assert.equal(refusedLegacy.pr, undefined)
  assert.match(refusedLegacy.refused!, /no head commit was recorded/)
  assert.equal(legacy.calls.revised.length, 0)

  /** And a control plane that could not be asked refuses too, with its own sentence. */
  const blind = await publishing({
    prior: { state: 'unknown', detail: 'the control plane answered 503' },
  })
  await git(blind.fixture.repo, ['branch', 'correct-the-answer'])
  await git(blind.fixture.repo, ['push', '--quiet', 'origin', 'correct-the-answer'])
  const refusedBlind = await blind.go()
  assert.equal(refusedBlind.pr, undefined)
  assert.match(refusedBlind.refused!, /could not be established/)
  assert.match(refusedBlind.refused!, /503/)
  assert.equal(blind.calls.revised.length, 0)

  // Four refusals, four sentences. Reporting them alike would hide which remedy applies.
  const reasons = new Set([
    refusedTheirs.refused,
    refusedMoved.refused,
    refusedLegacy.refused,
    refusedBlind.refused,
  ])
  assert.equal(reasons.size, 4, 'two collision refusals are reported with one sentence')
})

/** A base that is not an object name never reaches `git worktree add` as a revision. */
test('a base sha that is not a sha is refused before git sees it', async () => {
  const { go } = await publishing()
  for (const baseSha of ['--help', 'main', '$(touch /tmp/x)', '']) {
    const result = await go({ baseSha })
    assert.equal(result.pr, undefined)
    assert.match(result.refused!, /not an object name/)
  }
})

/**
 * The step nothing else in the system would ever tell the operator (§4.6, ADR-0016).
 *
 * Images are built at `ogun project add` and never during a run, so that a night does not
 * fail on a bad network — which means a merged `.ogun/Dockerfile` is not an installed
 * image. Without this, the next modifier for that project fails on docker's "Unable to
 * find image": an error about a thing nobody built, arriving days later on somebody who
 * never saw the run that wrote the file. The pull request is where whoever merges it is
 * standing, so the instruction goes in the body.
 *
 * The second half is about not lying. "The project's suite passed on this tree" is what an
 * ordinary body says and is the more misleading of the two available sentences here: the
 * suite passed *inside an image this patch also proposes*, which is a stronger claim about
 * the patch and a weaker one about the repository, and a reviewer has to be told which.
 */
test('a containerisation pull request says the image still has to be built', async () => {
  const { calls, go } = await publishing()
  const published = await go({
    bootstrap: {
      image: 'ogun/project-thing:candidate-9f3c2a104b5e',
      command: 'pnpm install --frozen-lockfile && pnpm -s test',
      buildSeconds: 214,
      suiteSeconds: 61,
    },
  })
  assert.ok(published.pr, published.refused)

  const body = calls.published[0]!.body
  assert.match(body, /ogun image build/)
  assert.match(body, /pnpm install --frozen-lockfile && pnpm -s test/)
  assert.match(body, /inside the image this patch builds/)
  assert.match(body, /--network none/)
  assert.doesNotMatch(
    body,
    /suite passed on this tree/,
    'the ordinary sentence claims something this run did not check',
  )
  // The candidate is gone, and saying so is what stops somebody assuming the machine is
  // already set up because a gate built an image once.
  assert.match(body, /deleted with the run/)
})

/** And an ordinary publication is untouched by any of that. */
test('an ordinary pull request says nothing about building an image', async () => {
  const { calls, go } = await publishing()
  await go()
  const body = calls.published[0]!.body
  assert.match(body, /suite passed on this tree/)
  assert.doesNotMatch(body, /ogun image build/)
})

/**
 * The draft, published before the run has an outcome at all — which is the ordering the
 * whole of this file's gate list used to assume could not happen.
 *
 * `'unreported'` is what the round loop passes while the review of the diff has not run
 * yet (`publishDraft`). What it must not do is loosen anything: the four tests below are
 * the gate that is still a gate, the gate that was never one, and the two things an
 * early draft has to get right about a branch it has already opened.
 */
test('a draft is published for a run that has no outcome yet', async () => {
  const { fixture, calls, go } = await publishing()
  const published = await go({ outcome: 'unreported' })

  assert.ok(published.pr, `expected a draft, got: ${published.refused}`)
  assert.equal(published.pr!.branch, 'correct-the-answer')
  assert.equal(calls.published.length, 1)
  // Nothing is handed over here. The claim that the work is ready is `markReady`, after
  // the report, and this call is not in a position to make it.
  assert.deepEqual(calls.readied, [])
  assert.deepEqual(calls.commented, [])
  assert.deepEqual(await remoteBranches(fixture.origin), ['correct-the-answer', 'main'])
})

/**
 * **A patch that does not build is not published**, draft or otherwise — the first of the
 * four decisions this reordering was settled on, and the one that keeps "publish early"
 * from meaning "publish anything".
 *
 * All three of the tests lens's answers are checked on the draft path, because they are
 * three different sentences for a reason (principle 6) and the temptation when loosening
 * the outcome gate is to loosen the rest with it. A red suite, a suite that never ran, and
 * a run that said nothing about tests at all: none of them reaches the remote.
 */
test('a patch the tests lens refused is not published, not even as a draft', async () => {
  const { calls, go } = await publishing()

  const red = await go({ outcome: 'unreported', tests: { run: true, passed: false } })
  assert.equal(red.pr, undefined)
  assert.match(red.refused!, /suite failed on this tree/)

  const never = await go({ outcome: 'unreported', tests: { run: false, passed: false } })
  assert.equal(never.pr, undefined)
  assert.match(never.refused!, /never executed against this tree/)

  const silent = await go({ outcome: 'unreported', tests: {} })
  assert.equal(silent.pr, undefined)
  assert.match(silent.refused!, /no test result at all/)

  assert.equal(calls.published.length, 0, 'an unbuildable patch reached the remote')
  // And the policy is still read on this path: nothing is published on a guessed cap.
  const noPolicy = await go({ outcome: 'unreported', policies: undefined })
  assert.equal(noPolicy.pr, undefined)
  assert.match(noPolicy.refused!, /could not be established/)
})

/**
 * The second round: a review refused the patch, the agent fixed it, and the commits go
 * onto the branch the first round opened.
 *
 * This is the hard part of the reordering. The first round's publish is the only thing
 * that knows which branch the pull request is on — `changes.branch` is not written until
 * after the report, which is after the last round — so the round that answers the review
 * is handed the fact rather than re-deriving it. A publisher that re-derived it would
 * agree on this fixture and would open a second pull request the first time an agent's
 * first commit subject changed between rounds, which is the failure nobody notices
 * because both pull requests look right.
 */
test('a round answering a review revises the draft rather than opening a second one', async () => {
  const { fixture, calls, go } = await publishing()

  const first = await go({ outcome: 'unreported' })
  assert.ok(first.pr, first.refused)
  assert.equal(calls.published.length, 1)

  /**
   * The second round's patch. A new commit on top, which is what the retry prompt tells a
   * modifier to do and what keeps the patch extractable — then re-extracted, so the mbox
   * carries both commits exactly as the loop's second extraction does.
   */
  await modify(fixture.workspace.path, 'export const answer = 42\nexport const checked = true\n', 'Prove it with a test')
  const second = await extractPatch({
    workspace: fixture.workspace.path,
    baseSha: fixture.baseSha,
    destDir: join(fixture.root, 'patches-2'),
  })
  assert.ok(second.patch)

  const again = await go({
    outcome: 'unreported',
    patchRef: second.patch!.ref,
    alreadyPublished: {
      branch: first.pr!.branch,
      headSha: first.pr!.headSha,
      prUrl: first.pr!.url,
    },
  })

  assert.ok(again.pr, again.refused)
  // One pull request for the run, which is the assertion this whole test exists for.
  assert.equal(calls.published.length, 1, 'the second round opened a second pull request')
  assert.equal(again.pr!.url, first.pr!.url)
  assert.equal(again.pr!.branch, first.pr!.branch)
  // Moved under a lease against the commit the first round left on the branch.
  assert.deepEqual(calls.revised, [
    { branch: 'correct-the-answer', expect: first.pr!.headSha },
  ])
  // The branch on the remote really did move, and to the second round's work.
  assert.equal(
    (await git(fixture.origin, ['rev-parse', 'correct-the-answer'])).stdout.trim(),
    again.pr!.headSha,
  )
  // Nothing is said on the pull request and nothing warns: a round that pushes to its own
  // draft is the arrangement working, not a surprise. A re-run of a *job* warns, because
  // that one is.
  assert.deepEqual(calls.commented, [])
  assert.equal(again.warning, undefined)
  // The cap is not consulted a second time, because no pull request is being opened — a
  // project at its cap must not lose the ability to let a review finish.
  assert.equal(calls.listed, 1, 'updating a draft counted against the cap')
})

/**
 * And the refusals on that path, which are what keeps "push to the same branch" from
 * meaning "push over whatever is there".
 *
 * Somebody pushing to a draft mid-run is the case the lease exists for, and it is caught
 * twice: here, by comparing the remote against the commit this run left — and then again
 * inside `revise`, atomically, which is the one that is actually load-bearing and which
 * `a revision refuses to push over work that landed mid-run` covers. A branch that has
 * vanished is the other half: a person closed the pull request or deleted the branch while
 * the review was running, and pushing again would hand them back work they discarded.
 */
test('a draft that moved or vanished is not force-pushed over', async () => {
  const moved = await publishing()
  const first = await moved.go({ outcome: 'unreported' })
  assert.ok(first.pr, first.refused)

  // Somebody lands a commit on the draft, after this run pushed it.
  const intruder = join(moved.fixture.root, 'intruder')
  await run('git', ['clone', '-q', '-b', first.pr!.branch, moved.fixture.origin, intruder])
  await writeFile(join(intruder, 'theirs.ts'), 'export const mine = true\n')
  await git(intruder, ['add', '-A'])
  await commit(intruder, 'A change somebody else made')
  await git(intruder, ['push', '-q', 'origin', first.pr!.branch])
  const theirs = (await git(intruder, ['rev-parse', 'HEAD'])).stdout.trim()

  const refused = await moved.go({
    outcome: 'unreported',
    alreadyPublished: {
      branch: first.pr!.branch,
      headSha: first.pr!.headSha,
      prUrl: first.pr!.url,
    },
  })
  assert.equal(refused.pr, undefined)
  assert.match(refused.refused!, /somebody has pushed to the draft since/)
  assert.equal(moved.calls.revised.length, 0, 'their commit was discarded')
  assert.equal(
    (await git(moved.fixture.origin, ['rev-parse', first.pr!.branch])).stdout.trim(),
    theirs,
  )

  /** And the branch that is no longer there at all. */
  const gone = await publishing()
  const opened = await gone.go({ outcome: 'unreported' })
  assert.ok(opened.pr, opened.refused)
  await run('git', ['-C', gone.fixture.origin, 'update-ref', '-d', `refs/heads/${opened.pr!.branch}`])

  const orphaned = await gone.go({
    outcome: 'unreported',
    alreadyPublished: {
      branch: opened.pr!.branch,
      headSha: opened.pr!.headSha,
      prUrl: opened.pr!.url,
    },
  })
  assert.equal(orphaned.pr, undefined)
  assert.match(orphaned.refused!, /no longer on the remote/)
  // Not re-opened as a second pull request, which is the tempting repair and the wrong one.
  assert.equal(gone.calls.published.length, 1)
})

/**
 * The handover, which is the only claim this module makes and therefore the only thing
 * that waits for the control plane.
 *
 * `markReady` takes the pull request's url because that is what the publisher returned and
 * what the `changes` row holds; the number is read back out of it rather than threaded
 * through `publish`, so the parse is testable with no credential. The failure half is the
 * point of the shape: a draft that could not be marked ready is a presentation problem on
 * work that landed, so it comes back as a sentence rather than a rejection.
 */
test('marking a draft ready is a number read out of its url, and never a failure', async () => {
  const { calls, remote } = fakeRemote()
  assert.equal(
    await markReady({ repo: '/repo', remote, prUrl: 'https://github.com/o/r/pull/42' }),
    undefined,
  )
  assert.deepEqual(calls.readied, [42])

  // A trailing path is tolerated, because a url that did not come from `gh pr create` may
  // carry one; anything that is not a pull request url gives up rather than guessing,
  // since the cost of guessing is a write to somebody else's pull request.
  assert.equal(
    await markReady({ repo: '/repo', remote, prUrl: 'https://github.com/o/r/pull/7/files' }),
    undefined,
  )
  assert.deepEqual(calls.readied, [42, 7])

  const unreadable = await markReady({
    repo: '/repo',
    remote,
    prUrl: 'https://github.com/o/r/pulls',
  })
  assert.match(unreadable!, /stays a draft/)
  assert.match(unreadable!, /no pull request number/)
  assert.deepEqual(calls.readied, [42, 7], 'a url nobody could read still reached the remote')

  const broken = fakeRemote({ failReady: true })
  const warned = await markReady({
    repo: '/repo',
    remote: broken.remote,
    prUrl: 'https://github.com/o/r/pull/9',
  })
  assert.match(warned!, /could not be marked ready/)
  assert.match(warned!, /still a draft/)
})

/**
 * A review the gate actually produced, as `review.ts` hands it over: a passing verdict
 * whose detail is the non-blocking observations and the reviewer's own note.
 *
 * Built here rather than by calling `reviewVerdict`, on purpose. What this file is
 * asserting is that the publisher reports whatever the gate gave it — so the input has to
 * be stated, including the two fields that decide whether anything is said at all.
 */
const REVIEWED = (over: Partial<GateResult> = {}): GateResult => ({
  name: 'review',
  method: 'agent',
  passed: true,
  ran: true,
  detail: [
    'the review of this diff raised 2 non-blocking observation(s), none of them a reason ' +
      'to withhold the pull request:',
    '- [medium] The retry budget is read twice',
    '- [low] `answer` is not a name anybody can search for',
    'the reviewer also noted: the suite covers the new branch, and the commit message ' +
      'says what was wrong',
  ].join('\n'),
  ...over,
})

/**
 * The review that let a patch through, on the pull request it let through.
 *
 * This is the thing that was invisible: the gate's agent lens produces real findings, and
 * before this they reached `runs.detail` and nowhere else — so the person reading the draft
 * saw a pull request nothing had looked at but the suite, with no way to know a second
 * agent had read the diff and could have stopped it.
 */
test('the gate\'s review is posted on the pull request it approved', async () => {
  const { calls, go } = await publishing()
  const published = await go({ review: REVIEWED() })

  assert.ok(published.pr, published.refused)
  // Nothing went wrong after the work landed, so there is no warning to read.
  assert.equal(published.warning, undefined)

  assert.equal(calls.commented.length, 1, 'the review was not posted')
  // The number is read back out of the url `publish` returned — the fake's first pull
  // request is `.../pull/1` — because that is the only thing identifying what was made.
  assert.equal(calls.commented[0]?.number, 1)

  const body = calls.commented[0]?.body ?? ''
  // The findings, with their severities, so a person can see what was and was not checked.
  assert.match(body, /\[medium\] The retry budget is read twice/)
  assert.match(body, /\[low\]/)
  assert.match(body, /the reviewer also noted/)
  // And the three things the list cannot say for itself: that it did not block, where the
  // severity cut is, and that this is not a person signing the work off.
  assert.match(body, /not blocked/)
  assert.match(body, /`critical` or `high`/)
  assert.match(body, /not a merge decision/)
})

/**
 * A clean review is still posted, and that is a decision rather than an oversight.
 *
 * "The gate looked and found nothing" is the whole argument behind the `clean` coverage
 * outcome, and it is one sentence. The alternative — silence — is indistinguishable from
 * the case below it, where no review ran at all, which leaves the reader guessing at
 * exactly the fact the comment exists to settle.
 */
test('a review that found nothing says so, rather than saying nothing', async () => {
  const { calls, go } = await publishing()
  const published = await go({
    review: REVIEWED({
      detail: 'the review of this diff raised nothing that would stop it being published',
    }),
  })

  assert.ok(published.pr, published.refused)
  assert.equal(calls.commented.length, 1, 'a clean review was thrown away')
  assert.match(calls.commented[0]?.body ?? '', /raised nothing that would stop it/)
})

/**
 * The three silences, kept as one test because they are one rule: a comment is posted when
 * there is a judgement to report and a pull request of ours to report it on.
 *
 * **No review expectation** is most workers, and the case this protects hardest. A comment
 * reading "no review was configured" on every pull request is true, useless and repeated,
 * and a comment people learn to skip hides the next one that matters.
 *
 * **A reviewer that reached no verdict** must never be reported as having approved
 * anything — `ran: false` is a lens that did not answer, not a lens that said yes. Such a
 * run does not reach the publisher at all in practice, because an unjudged patch fails the
 * gate; this asserts that the sentence cannot be written even if one did.
 *
 * **A refused run** is the sibling of the test this replaced, and its argument is
 * untouched: the tempting wiring is the refusal ("tell them why there is no pull request"),
 * and a refused modifier run has no pull request of ours to say it on.
 */
test('nothing is said when there is no review, no verdict, or no pull request', async () => {
  const { calls, go } = await publishing()

  const noLens = await go()
  assert.ok(noLens.pr, noLens.refused)
  assert.deepEqual(calls.commented, [], 'a worker that asked for no review was commented on')
  assert.equal(noLens.warning, undefined)

  // A refusal, on the same fixture, because a refused run pushes nothing and so cannot
  // collide with the publish above it.
  const refused = await go({ tests: { run: true, passed: false }, review: REVIEWED() })
  assert.equal(refused.pr, undefined)
  assert.deepEqual(calls.commented, [], 'a refusal posted a comment on a pull request that does not exist')

  // A fixture of its own: this one publishes, and the branch the first publish minted is
  // already on that remote.
  const unanswered = await publishing()
  const noVerdict = await unanswered.go({ review: REVIEWED({ ran: false, passed: false }) })
  assert.ok(noVerdict.pr, noVerdict.refused)
  assert.deepEqual(
    unanswered.calls.commented,
    [],
    'a reviewer that never answered was reported as one that did',
  )
})

/**
 * By the time the comment is attempted the branch is pushed and the pull request is open,
 * so a comment that fails must not fail the publish — the same call `unlabel` gets on the
 * revision path, for the same reason. Reporting landed work as a failed run would be the
 * worse of the two available lies, and the review is still on the run timeline.
 */
test('a review that cannot be posted is a warning, not a failed publish', async () => {
  const { calls, go } = await publishing({ failComment: true })
  const published = await go({ review: REVIEWED() })

  assert.ok(published.pr, 'the publish still counts as published')
  assert.equal(calls.published.length, 1, 'the pull request was opened')
  assert.match(published.warning ?? '', /review could not be posted/)
  assert.match(published.warning ?? '', /403/)
  // And it says where to read the review instead, because that is the remedy.
  assert.match(published.warning ?? '', /run timeline/)
})

/**
 * The review's prose was written by an agent inside the sandbox, and a comment is
 * interpreted exactly as a pull request body is — so it is fenced for the reason
 * `bodyFor`'s log is fenced, and the fence is sized to the content it holds. "Fixes #14"
 * is the most natural sentence in the world for a reviewer describing a bug, and it must
 * not close somebody's ticket when this branch merges.
 */
test('a review cannot close an issue or notify anybody from inside its comment', async () => {
  const { calls, go } = await publishing()
  const published = await go({
    review: REVIEWED({
      detail: [
        'the review of this diff raised 1 non-blocking observation(s):',
        '- [low] Closes #12, and cc @someone',
        '```',
        'the reviewer quoted code',
        '`````',
      ].join('\n'),
    }),
  })

  assert.ok(published.pr, published.refused)
  const body = calls.commented[0]?.body ?? ''
  const fence = body.match(/^(`{3,})$/m)?.[1] ?? ''
  assert.ok(fence.length >= 6, `fence "${fence}" is not longer than the review's own`)

  const [, inside = ''] = body.split(fence)
  assert.ok(inside.includes('Closes #12'), 'the closing keyword is outside the fence')
  assert.ok(inside.includes('@someone'), 'the mention is outside the fence')
})

/**
 * Revising a pull request, which is the path `comment` was written for and had no caller
 * on until now.
 *
 * What a revision has to be, and what it had been doing instead: the commits belong on
 * the branch the pull request already has, and the result belongs on that pull request.
 * Before this, a run answering a review minted `ogun/<worker>/<new-run>` and opened a
 * second pull request — built on the default branch, so without the first one's commits.
 * Two rival pull requests, and nothing linking either to the review that asked.
 */
test('a revision moves the pull request branch and says so there', async () => {
  const { fixture, calls, go } = await publishing()

  // The pull request's branch, as it exists on the remote before the revision.
  const prBranch = 'ogun/fixer/aaaabbbbcccc'
  await run('git', ['-C', fixture.repo, 'push', '-q', 'origin', `${fixture.baseSha}:refs/heads/${prBranch}`])

  const result = await go({
    changeRequest: {
      repo: 'owner/name',
      number: 42,
      branch: prBranch,
      headSha: fixture.baseSha,
    },
  })

  assert.ok(result.pr, `refused: ${result.refused}`)
  assert.equal(result.pr.branch, prBranch, 'the branch is the pull request’s, not a new one')
  assert.match(result.pr.url, /\/owner\/name\/pull\/42$/)

  // No second pull request. This is the bug, stated as an assertion.
  assert.equal(calls.published.length, 0, 'a revision opens no pull request')
  assert.equal(calls.revised.length, 1)
  assert.equal(calls.revised[0]?.expect, fixture.baseSha, 'the lease names the reviewed commit')

  // The branch on the remote actually moved, and moved to the revision.
  const moved = (
    await run('git', ['-C', fixture.repo, 'ls-remote', 'origin', `refs/heads/${prBranch}`])
  ).stdout.trim()
  assert.ok(moved.length > 0, 'the branch still exists on the remote')
  assert.ok(!moved.startsWith(fixture.baseSha), 'and is no longer at the commit it started from')

  // And the reviewer was told, on the pull request they are reading.
  assert.equal(calls.commented.length, 1)
  assert.equal(calls.commented[0]?.number, 42)
  assert.match(calls.commented[0]?.body ?? '', /Revised by `fixer`/)
  // The fact that settles "does this answer *my* review": what it was built on.
  assert.ok(
    (calls.commented[0]?.body ?? '').includes(fixture.baseSha.slice(0, 12)),
    'the comment names the commit the review was written against',
  )
})

/**
 * The lease, which is the only check here that is actually load-bearing.
 *
 * The pipeline refuses earlier when the branch has moved, and that check is a courtesy —
 * it saves an agent twenty minutes, and it is not atomic. Between it and the push a
 * person can land a commit, and a plain `--force` would throw their work away without
 * either of them finding out. `--force-with-lease=<branch>:<sha>` makes the refusal git's
 * and makes it race-free.
 */
test('a revision refuses to push over work that landed mid-run', async () => {
  const { fixture, calls, go } = await publishing()

  const prBranch = 'ogun/fixer/ddddeeeeffff'
  await run('git', ['-C', fixture.repo, 'push', '-q', 'origin', `${fixture.baseSha}:refs/heads/${prBranch}`])

  // Somebody pushes to the pull request after the review was written, which is the state
  // the run cannot see because it started before this happened.
  const intruder = join(fixture.root, 'intruder')
  await run('git', ['clone', '-q', '-b', prBranch, fixture.origin, intruder])
  await writeFile(join(intruder, 'theirs.ts'), 'export const mine = true\n')
  await git(intruder, ['add', '-A'])
  await commit(intruder, 'A change somebody else made')
  await git(intruder, ['push', '-q', 'origin', prBranch])
  const theirs = (await git(intruder, ['rev-parse', 'HEAD'])).stdout.trim()

  await assert.rejects(
    () =>
      go({
        changeRequest: {
          repo: 'owner/name',
          number: 42,
          branch: prBranch,
          // Still the commit the review was written against, which is the point.
          headSha: fixture.baseSha,
        },
      }),
    'the push is refused rather than discarding their commit',
  )

  // Their work is still there.
  const tip = (
    await run('git', ['-C', fixture.repo, 'ls-remote', 'origin', `refs/heads/${prBranch}`])
  ).stdout.trim()
  assert.ok(tip.startsWith(theirs), 'the branch is still at the commit they pushed')

  // And nothing was said on the pull request, because nothing was done to it. A comment
  // claiming a revision that was refused is worse than silence.
  assert.equal(calls.commented.length, 0, 'no comment claims a revision that did not happen')
})

/**
 * The label comes off when the revision lands, and it is the last thing to happen.
 *
 * A labelled pull request is one Ogun owes a revision; an unlabelled one has been
 * answered. That is the only state on this surface a person reads rather than an output,
 * and without clearing it the label says "pending" forever on work that is done.
 */
test('a revision clears the label that asked for it', async () => {
  const { fixture, calls, go } = await publishing()
  const prBranch = 'ogun/fixer/111122223333'
  await run('git', [
    '-C', fixture.repo, 'push', '-q', 'origin', `${fixture.baseSha}:refs/heads/${prBranch}`,
  ])

  const result = await go({
    changeRequest: {
      repo: 'owner/name',
      number: 42,
      branch: prBranch,
      headSha: fixture.baseSha,
      label: 'ogun-revise',
    },
  })

  assert.ok(result.pr, `refused: ${result.refused}`)
  assert.deepEqual(calls.unlabelled, [{ number: 42, label: 'ogun-revise' }])
  assert.equal(result.warning, undefined, 'nothing to warn about when it worked')
})

/**
 * A label that cannot be removed does not fail a revision that landed.
 *
 * By that point the commits are on the branch and the reviewer has been told. Failing the
 * run would record a revision that happened as one that did not, and the patch is not
 * re-publishable anyway — the branch has already moved to it.
 *
 * It is safe to merely warn because the label is **not** what stops a re-trigger. The
 * emission key does, and no longer moves when Ogun pushes. A stale label means somebody
 * sees "pending" on an answered pull request, which is a sentence on the timeline, not a
 * loop.
 */
test('a label that cannot be removed is a warning, not a failed revision', async () => {
  const { fixture, calls, go } = await publishing({ failUnlabel: true })
  const prBranch = 'ogun/fixer/444455556666'
  await run('git', [
    '-C', fixture.repo, 'push', '-q', 'origin', `${fixture.baseSha}:refs/heads/${prBranch}`,
  ])

  const result = await go({
    changeRequest: {
      repo: 'owner/name',
      number: 42,
      branch: prBranch,
      headSha: fixture.baseSha,
      label: 'ogun-revise',
    },
  })

  assert.ok(result.pr, 'the revision still counts as published')
  assert.equal(calls.revised.length, 1, 'the branch moved')
  assert.equal(calls.commented.length, 1, 'and the reviewer was told')
  assert.match(result.warning ?? '', /could not be removed/)
  assert.match(result.warning ?? '', /ogun-revise/)
})

/** A job carrying no label — an older control plane — publishes and touches nothing. */
test('a revision with no label leaves labels alone', async () => {
  const { fixture, calls, go } = await publishing()
  const prBranch = 'ogun/fixer/777788889999'
  await run('git', [
    '-C', fixture.repo, 'push', '-q', 'origin', `${fixture.baseSha}:refs/heads/${prBranch}`,
  ])

  const result = await go({
    changeRequest: {
      repo: 'owner/name',
      number: 42,
      branch: prBranch,
      headSha: fixture.baseSha,
    },
  })

  assert.ok(result.pr, `refused: ${result.refused}`)
  assert.deepEqual(calls.unlabelled, [])
  assert.equal(result.warning, undefined)
})

/**
 * A stale pull request, brought up to date and then revised — the two halves meeting.
 *
 * `revise-rebase.test.ts` asserts the replay; this asserts what the publisher does with
 * one, and in particular the thing a rebase is most likely to break. The lease is
 * `--force-with-lease=refs/heads/<branch>:<headSha>`, and after a replay the commits being
 * pushed no longer descend from `headSha` — which is fine, because the lease is an
 * assertion about what the *remote* still holds and not a fast-forward check. Leasing
 * against the replayed sha instead would be a lease against a commit the remote has never
 * had, and git would refuse every revision; the bare `--force-with-lease` would be worse
 * still, since its expectation is a remote-tracking ref the runner has just fetched.
 */
test('a revision that was replayed pushes the new base and still leases on the reviewed commit', async () => {
  const { fixture, calls, go } = await publishing()

  // The pull request: its own commit, cut from the base, pushed as Ogun's own branch.
  const prBranch = 'fix-the-answer'
  const pr = join(fixture.root, 'pr')
  await run('git', ['clone', '-q', fixture.origin, pr])
  await git(pr, ['checkout', '-q', '-b', prBranch])
  await writeFile(join(pr, 'fix.ts'), 'export const fixed = true\n')
  await git(pr, ['add', '-A'])
  await commit(pr, 'Fix the answer')
  await git(pr, ['push', '-q', 'origin', prBranch])
  const headSha = (await git(pr, ['rev-parse', 'HEAD'])).stdout.trim()

  // And `main` moves on without it — the commit whose absence made the motivating pull
  // request untestable for six weeks.
  const onward = join(fixture.root, 'onward')
  await run('git', ['clone', '-q', fixture.origin, onward])
  await mkdir(join(onward, '.ogun'), { recursive: true })
  await writeFile(join(onward, '.ogun', 'config.yaml'), 'services:\n  start: supabase start\n')
  await git(onward, ['add', '-A'])
  await commit(onward, 'Start the database before the suite')
  await git(onward, ['push', '-q', 'origin', 'main'])

  await git(fixture.repo, ['fetch', '-q', 'origin', 'main'])
  await git(fixture.repo, ['fetch', '-q', 'origin', prBranch])
  const updated = await rebaseOntoBase({
    repo: fixture.repo,
    scratch: fixture.scratch,
    runId: 'run-rebase',
    head: headSha,
    base: 'origin/main',
    keepRef: `refs/ogun/revise/42`,
  })
  assert.equal(updated.kind, 'rebased', JSON.stringify(updated))
  if (updated.kind !== 'rebased') return

  const result = await go({
    // What the pipeline pins a replayed revision to, and what the patch is applied onto.
    baseSha: updated.sha,
    changeRequest: { repo: 'owner/name', number: 42, branch: prBranch, headSha },
    rebasedOnto: { branch: 'main', sha: updated.sha, onto: updated.onto, behind: updated.behind },
  })

  assert.ok(result.pr, `refused: ${result.refused}`)
  assert.equal(calls.revised[0]?.expect, headSha, 'the lease named something other than the reviewed commit')

  /**
   * What is on the branch now: the base's missing commit, the pull request's own work, and
   * the revision — in one history, with no merge commit and nothing of the agent's lost.
   */
  const tip = (await git(fixture.origin, ['rev-parse', prBranch])).stdout.trim()
  assert.match((await git(fixture.origin, ['show', `${tip}:.ogun/config.yaml`])).stdout, /services:/)
  assert.equal((await git(fixture.origin, ['show', `${tip}:fix.ts`])).stdout, 'export const fixed = true\n')
  assert.equal((await git(fixture.origin, ['show', `${tip}:app.ts`])).stdout, 'export const answer = 42\n')
  assert.deepEqual(
    (await git(fixture.origin, ['log', '--format=%s', `${updated.onto}..${tip}`])).stdout
      .trim()
      .split('\n'),
    ['Correct the answer', 'Fix the answer'],
  )

  /**
   * And the thread is told, because the first sentence of that comment would otherwise be
   * false: it names the commit the review was written against as the one the new commits
   * sit on top of, and after a replay that commit is not on the branch at all.
   */
  const body = calls.commented[0]?.body ?? ''
  assert.match(body, /brought up to date with `main`/)
  assert.ok(body.includes(headSha.slice(0, 12)), 'the comment does not say what was replayed')
  assert.ok(body.includes(updated.onto.slice(0, 12)), 'the comment does not say what it was replayed onto')
})

/**
 * The guard with teeth, after a replay: somebody else's push is still refused.
 *
 * The one failure this whole change could cause is a rebase quietly becoming a licence to
 * overwrite, so it is asserted on the rebased path too and not only on the plain one.
 */
test('a replayed revision still refuses to push over work that landed mid-run', async () => {
  const { fixture, calls, go } = await publishing()

  const prBranch = 'fix-the-answer'
  const pr = join(fixture.root, 'pr')
  await run('git', ['clone', '-q', fixture.origin, pr])
  await git(pr, ['checkout', '-q', '-b', prBranch])
  await writeFile(join(pr, 'fix.ts'), 'export const fixed = true\n')
  await git(pr, ['add', '-A'])
  await commit(pr, 'Fix the answer')
  await git(pr, ['push', '-q', 'origin', prBranch])
  const headSha = (await git(pr, ['rev-parse', 'HEAD'])).stdout.trim()

  const onward = join(fixture.root, 'onward')
  await run('git', ['clone', '-q', fixture.origin, onward])
  await writeFile(join(onward, 'notes.md'), '# later\n')
  await git(onward, ['add', '-A'])
  await commit(onward, 'Something later on main')
  await git(onward, ['push', '-q', 'origin', 'main'])

  await git(fixture.repo, ['fetch', '-q', 'origin', 'main'])
  await git(fixture.repo, ['fetch', '-q', 'origin', prBranch])
  const updated = await rebaseOntoBase({
    repo: fixture.repo,
    scratch: fixture.scratch,
    runId: 'run-rebase-2',
    head: headSha,
    base: 'origin/main',
  })
  assert.equal(updated.kind, 'rebased')
  if (updated.kind !== 'rebased') return

  // Somebody pushes to the pull request while the revision is running — after the replay,
  // which is the window a rebase adds and the one a weakened lease would lose.
  await writeFile(join(pr, 'theirs.ts'), 'export const mine = true\n')
  await git(pr, ['add', '-A'])
  await commit(pr, 'A change somebody else made')
  await git(pr, ['push', '-q', 'origin', prBranch])
  const theirs = (await git(pr, ['rev-parse', 'HEAD'])).stdout.trim()

  await assert.rejects(
    () =>
      go({
        baseSha: updated.sha,
        changeRequest: { repo: 'owner/name', number: 42, branch: prBranch, headSha },
        rebasedOnto: {
          branch: 'main',
          sha: updated.sha,
          onto: updated.onto,
          behind: updated.behind,
        },
      }),
    'the replayed push was not refused',
  )

  assert.equal(
    (await git(fixture.origin, ['rev-parse', prBranch])).stdout.trim(),
    theirs,
    'their commit was discarded by a rebased push',
  )
  assert.equal(calls.commented.length, 0, 'no comment claims a revision that did not happen')
})

/**
 * The pull request says which model wrote it.
 *
 * On the body because this is where somebody decides whether to trust the patch, and
 * "which model wrote this" is part of that judgement — a run on sonnet and a run on opus
 * are different evidence. Until this line existed, that distinction survived only on a
 * run detail page nobody opens from a diff.
 */
test('the body names the model that wrote the commits', async () => {
  const { calls, go } = await publishing()
  const published = await go({ model: 'claude-opus-5-5', runtime: 'claude' })
  assert.ok(published.pr, published.refused)
  assert.match(calls.published[0]!.body, /written by `claude-opus-5-5` on `claude`/)
})

/**
 * A run whose model resolved to nothing is real — `model: ""` sends no `-m` and lets the
 * account's own default decide. No line is honest where a guess would not be, so the
 * body omits it rather than naming what the harness probably picked.
 */
test('a run with no model named omits the line rather than guessing', async () => {
  const { calls, go } = await publishing()
  const published = await go()
  assert.ok(published.pr, published.refused)
  assert.doesNotMatch(calls.published[0]!.body, /written by/)
})
