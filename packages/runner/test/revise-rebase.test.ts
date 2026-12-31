import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { revisionBase } from '../src/pipeline.ts'
import { materializeWorkspace, rebaseOntoBase } from '../src/workspace.ts'

const run = promisify(execFile)
const git = (repo: string, args: string[]) => run('git', ['-C', repo, ...args])
const commit = (repo: string, message: string) =>
  git(repo, ['-c', 'user.name=agent', '-c', 'user.email=agent@test', 'commit', '-qm', message])

/**
 * Bringing a revision's branch up to date before anything is revised on it.
 *
 * The run this exists for: a pull request opened in November, six weeks open, every
 * `revise` run on it failing with `connect ECONNREFUSED 127.0.0.1:54321` and reporting
 * `changes-requested` — which reads as "the patch is bad". The patch was fine. The branch
 * predated the commit that added `services:` to the project's `.ogun/config.yaml`, the
 * gates read that file at the *pinned* commit on purpose (`readServices` — a command the
 * host runs inside the container must not come from the agent's workspace), so no database
 * was ever started and every test that touched one failed. Twenty-nine commits behind, and
 * permanently untestable: nothing in the loop made the base any newer.
 *
 * The fixture's default branch is called `develop`, not `main`, and that is the second
 * thing under test. `job.projectDefaultBranch` is `develop` for at least one project this
 * control plane dispatches, so a fix that reached for `main` would work everywhere except
 * where it was asked for.
 */
const factory = async () => {
  const root = await mkdtemp(join(tmpdir(), 'ogun-rebase-'))
  const origin = join(root, 'origin.git')
  const repo = join(root, 'repo')
  await run('git', ['init', '-q', '--bare', '-b', 'develop', origin])

  const seed = join(root, 'seed')
  await mkdir(join(seed, '.ogun'), { recursive: true })
  await git(seed, ['init', '-q', '-b', 'develop'])
  await writeFile(join(seed, 'app.ts'), 'export const answer = 41\n')
  await writeFile(join(seed, '.ogun', 'config.yaml'), 'project:\n  defaultBranch: develop\n')
  await git(seed, ['add', '-A'])
  await commit(seed, 'Base')
  await git(seed, ['remote', 'add', 'origin', origin])
  await git(seed, ['push', '-q', 'origin', 'develop'])
  const forkPoint = (await git(seed, ['rev-parse', 'HEAD'])).stdout.trim()

  /**
   * The pull request, cut from the fork point and pushed — Ogun's own branch, which is the
   * standing argument for replaying it rather than merging into it.
   */
  await git(seed, ['checkout', '-q', '-b', 'fix-the-answer'])
  await writeFile(join(seed, 'fix.ts'), 'export const fixed = true\n')
  await git(seed, ['add', '-A'])
  await commit(seed, 'Fix the answer')
  await git(seed, ['push', '-q', 'origin', 'fix-the-answer'])
  const headSha = (await git(seed, ['rev-parse', 'HEAD'])).stdout.trim()

  /** And `develop` moves on, as it did for six weeks — the commit the branch is missing. */
  await git(seed, ['checkout', '-q', 'develop'])
  await writeFile(
    join(seed, '.ogun', 'config.yaml'),
    'project:\n  defaultBranch: develop\nservices:\n  start: supabase start\n',
  )
  await git(seed, ['add', '-A'])
  await commit(seed, 'Start the database before the suite')
  await git(seed, ['push', '-q', 'origin', 'develop'])
  const tip = (await git(seed, ['rev-parse', 'HEAD'])).stdout.trim()

  await run('git', ['clone', '-q', origin, repo])
  await git(repo, ['fetch', '-q', 'origin', 'fix-the-answer'])
  return { root, origin, repo, forkPoint, headSha, tip, scratch: join(root, 'scratch') }
}

const rebase = (fixture: Awaited<ReturnType<typeof factory>>, head?: string) =>
  rebaseOntoBase({
    repo: fixture.repo,
    scratch: fixture.scratch,
    runId: 'run-1',
    head: head ?? fixture.headSha,
    base: 'origin/develop',
    keepRef: 'refs/ogun/revise/42',
  })

test('a revision behind its base is replayed onto the base it will merge into', async () => {
  const fixture = await factory()
  const updated = await rebase(fixture)

  assert.equal(updated.kind, 'rebased', JSON.stringify(updated))
  if (updated.kind !== 'rebased') return
  assert.equal(updated.onto, fixture.tip)
  assert.equal(updated.behind, 1, 'how far behind it was, for the sentence a person reads')

  /**
   * The whole point, stated as the thing the motivating run needed: the tree this revision
   * will be pinned to contains the `services:` block, so the gate's container starts the
   * project's database instead of failing every test that touches it.
   */
  const config = (
    await git(fixture.repo, ['show', `${updated.sha}:.ogun/config.yaml`])
  ).stdout
  assert.match(config, /services:/)
  // And the pull request's own work is still there — a replay, not a reset.
  assert.equal(
    (await git(fixture.repo, ['show', `${updated.sha}:fix.ts`])).stdout,
    'export const fixed = true\n',
  )

  // The commits were replayed rather than merged: one new commit on top of the base, no
  // merge commit, and the reviewed commit is not in the new history at all.
  const log = (await git(fixture.repo, ['log', '--format=%s', `${fixture.tip}..${updated.sha}`]))
    .stdout.trim()
  assert.equal(log, 'Fix the answer')
  await assert.rejects(
    () => git(fixture.repo, ['merge-base', '--is-ancestor', fixture.headSha, updated.sha]),
    'the reviewed commit is still in the replayed history, so this was a merge',
  )
})

/**
 * What the publisher needs from this and what a `git gc` could otherwise take.
 *
 * The replayed commits are reachable from nothing once the scratch worktree is gone — the
 * branch they will become is on the remote — and two steps still need them: the workspace
 * is cloned from this checkout at that sha, and `publishPatch` adds a worktree at it after
 * the agent has run. Losing them there would be a publish failing on a missing object
 * after the whole run had been spent.
 */
test('the replayed commits survive the run that needs them', async () => {
  const fixture = await factory()
  const updated = await rebase(fixture)
  assert.equal(updated.kind, 'rebased')
  if (updated.kind !== 'rebased') return

  assert.equal(
    (await git(fixture.repo, ['rev-parse', 'refs/ogun/revise/42'])).stdout.trim(),
    updated.sha,
    'nothing points at the replayed commits',
  )

  // The two consumers, for real: a workspace cloned at that sha, and a worktree added at
  // it the way `publishPatch` does.
  const workspace = await materializeWorkspace({
    sourceRepo: fixture.repo,
    scratch: fixture.scratch,
    runId: 'run-2',
    ref: updated.sha,
  })
  assert.equal(workspace.sha, updated.sha)
  assert.match((await git(workspace.path, ['show', 'HEAD:.ogun/config.yaml'])).stdout, /services:/)
  await workspace.cleanup()

  await git(fixture.repo, ['worktree', 'add', '--detach', join(fixture.root, 'pub'), updated.sha])
  assert.ok(existsSync(join(fixture.root, 'pub', 'fix.ts')))
  await git(fixture.repo, ['worktree', 'remove', '--force', join(fixture.root, 'pub')])
})

/**
 * A branch that is already current is left exactly as it is.
 *
 * Not an optimisation. `rebased` is reported to the pull request's own thread as a
 * force-push that moved its commits, and saying that on a branch nothing happened to would
 * be a notice about work nobody did.
 */
test('a revision that already contains its base is not touched', async () => {
  const fixture = await factory()
  // Bring the branch up to date the way a person would, then ask again.
  const updated = await rebase(fixture)
  assert.equal(updated.kind, 'rebased')
  if (updated.kind !== 'rebased') return

  const again = await rebase(fixture, updated.sha)
  assert.deepEqual(again, { kind: 'current' })
})

/**
 * A replay that conflicts changes nothing, and says which files.
 *
 * The decision this asserts is the refusal in `pipeline.ts`: a revision built on a base
 * that cannot merge produces a pull request that cannot merge and a suite verdict about a
 * tree nobody will ever have. What this file has to guarantee is the half that makes that
 * refusal safe — that the attempt leaves no trace. A half-finished rebase in a worktree of
 * somebody's checkout would be found by them, not by us.
 */
test('a conflicting replay is reported with its files and leaves nothing behind', async () => {
  const fixture = await factory()

  // Both sides change the same line: the branch is now unmergeable, not merely stale.
  const clone = join(fixture.root, 'clash')
  await run('git', ['clone', '-q', '-b', 'fix-the-answer', fixture.origin, clone])
  await writeFile(join(clone, 'app.ts'), 'export const answer = 42\n')
  await git(clone, ['add', '-A'])
  await commit(clone, 'The branch answers 42')
  await git(clone, ['push', '-q', 'origin', 'fix-the-answer'])
  const theirs = (await git(clone, ['rev-parse', 'HEAD'])).stdout.trim()

  const develop = join(fixture.root, 'onward')
  await run('git', ['clone', '-q', fixture.origin, develop])
  await writeFile(join(develop, 'app.ts'), 'export const answer = 43\n')
  await git(develop, ['add', '-A'])
  await commit(develop, 'Develop answers 43')
  await git(develop, ['push', '-q', 'origin', 'develop'])

  await git(fixture.repo, ['fetch', '-q', 'origin', 'develop'])
  await git(fixture.repo, ['fetch', '-q', 'origin', 'fix-the-answer'])

  const updated = await rebase(fixture, theirs)
  assert.equal(updated.kind, 'conflict', JSON.stringify(updated))
  if (updated.kind !== 'conflict') return
  assert.deepEqual(updated.files, ['app.ts'], 'the refusal has to be able to name the file')

  // Nothing was left in the checkout: no worktree git still believes in, no ref claiming a
  // replay that did not happen, and the branch where it was.
  const worktrees = (await git(fixture.repo, ['worktree', 'list'])).stdout.trim().split('\n')
  assert.equal(worktrees.length, 1, `a worktree was left registered: ${worktrees.join(' | ')}`)
  await assert.rejects(() => git(fixture.repo, ['rev-parse', 'refs/ogun/revise/42']))
  assert.equal(
    (await git(fixture.repo, ['rev-parse', 'origin/fix-the-answer'])).stdout.trim(),
    theirs,
  )
})

/**
 * And the decision the pipeline actually makes with all of that, sentences included.
 *
 * `revisionBase` is what `executeJob` calls before it materializes anything, so these are
 * the four answers a run can get on the revision path. The refusals are as much the
 * product as the sha is: the motivating pull request failed for six weeks with a message
 * about a refused TCP connection, and the whole repair is that a run now says *stale* when
 * it means stale.
 */
const decide = (
  fixture: Awaited<ReturnType<typeof factory>>,
  over: { headSha?: string; localPath?: string | null; defaultBranch?: string } = {},
) =>
  revisionBase({
    changeRequest: {
      branch: 'fix-the-answer',
      headSha: over.headSha ?? fixture.headSha,
      number: 42,
    },
    projectSlug: 'heirchive-api',
    projectDefaultBranch: over.defaultBranch ?? 'develop',
    runId: 'run-decide',
    ...(over.localPath === null ? {} : { localPath: over.localPath ?? fixture.repo }),
    scratch: fixture.scratch,
  })

test('a stale revision is pinned to a tree that has the default branch in it', async () => {
  const fixture = await factory()
  const decided = await decide(fixture)

  assert.equal(decided.kind, 'ready', JSON.stringify(decided))
  if (decided.kind !== 'ready') return
  assert.notEqual(decided.baseSha, fixture.headSha, 'the run was pinned to the stale head')
  // The one property the six weeks turned on: the pinned commit has the `services:` block,
  // so the gate starts the project's database instead of refusing every test that needs it.
  assert.match((await git(fixture.repo, ['show', `${decided.baseSha}:.ogun/config.yaml`])).stdout, /services:/)
  assert.deepEqual(decided.replay, {
    branch: 'develop',
    sha: decided.baseSha,
    onto: fixture.tip,
    behind: 1,
  })
  // And what the pull request itself proposes is measured from where it forked, which is
  // the only base against which that diff is not empty.
  assert.equal(decided.forkPoint, fixture.forkPoint)
})

test('a revision already on its base is pinned to the commit that was reviewed', async () => {
  const fixture = await factory()
  const first = await decide(fixture)
  assert.equal(first.kind, 'ready')
  if (first.kind !== 'ready') return

  // Push the replayed commits, the way the publisher would, and ask again.
  await git(fixture.repo, ['push', '-q', '--force', 'origin', `${first.baseSha}:refs/heads/fix-the-answer`])
  const decided = await decide(fixture, { headSha: first.baseSha })

  assert.equal(decided.kind, 'ready', JSON.stringify(decided))
  if (decided.kind !== 'ready') return
  assert.equal(decided.baseSha, first.baseSha, 'an up-to-date branch was moved anyway')
  assert.equal(decided.replay, undefined, 'a branch that did not move was reported as replayed')
})

/**
 * The guard with teeth. A commit somebody else pushed stops the run, and the replay does
 * not get to reinterpret that.
 *
 * Both sides of the comparison are facts about the remote — `origin/<branch>` against the
 * commit the review was written against — and a local replay touches neither. Had the
 * guard been rewritten to compare the replayed sha, every stale branch in the world would
 * read as "somebody pushed" and this change would refuse the runs it exists to enable;
 * had the lease been rewritten the same way, it would lease against a commit the remote
 * has never held. This asserts the first; `publish.test.ts` asserts the second.
 */
test('a push by somebody else still stops the run, and nothing is replayed', async () => {
  const fixture = await factory()

  const intruder = join(fixture.root, 'intruder')
  await run('git', ['clone', '-q', '-b', 'fix-the-answer', fixture.origin, intruder])
  await writeFile(join(intruder, 'theirs.ts'), 'export const mine = true\n')
  await git(intruder, ['add', '-A'])
  await commit(intruder, 'A change somebody else made')
  await git(intruder, ['push', '-q', 'origin', 'fix-the-answer'])
  const theirs = (await git(intruder, ['rev-parse', 'HEAD'])).stdout.trim()

  const decided = await decide(fixture)
  assert.equal(decided.kind, 'error', JSON.stringify(decided))
  if (decided.kind !== 'error') return
  assert.match(decided.detail, /has moved since the review/)
  assert.ok(decided.detail.includes(theirs.slice(0, 12)), 'the refusal does not say where the branch is')

  /**
   * And it does not promise a poll that is never coming. A round is keyed to the newest
   * comment on the thread (`requestKey`) rather than to the head — deliberately, so that
   * Ogun's own push cannot trigger the next round — and the key it already emitted emits
   * once, ever. The sentence this replaced said the next poll would pick the new head up
   * as a new round, which has not been true since revisions started pushing in place.
   */
  assert.doesNotMatch(decided.detail, /next poll/)
  assert.match(decided.detail, /keyed to the newest comment/)

  // Nothing was replayed: the attempt stops before the rebase, so no ref claims one.
  await assert.rejects(() => git(fixture.repo, ['rev-parse', 'refs/ogun/revise/42']))
})

test('a revision that cannot be replayed is a refusal that names the files', async () => {
  const fixture = await factory()

  const clone = join(fixture.root, 'clash')
  await run('git', ['clone', '-q', fixture.origin, clone])
  await writeFile(join(clone, 'app.ts'), 'export const answer = 43\n')
  await git(clone, ['add', '-A'])
  await commit(clone, 'Develop answers 43')
  await git(clone, ['push', '-q', 'origin', 'develop'])
  await git(clone, ['checkout', '-q', '-B', 'fix-the-answer', fixture.headSha])
  await writeFile(join(clone, 'app.ts'), 'export const answer = 42\n')
  await git(clone, ['add', '-A'])
  await commit(clone, 'The branch answers 42')
  await git(clone, ['push', '-q', '--force', 'origin', 'fix-the-answer'])
  const headSha = (await git(clone, ['rev-parse', 'HEAD'])).stdout.trim()

  const decided = await decide(fixture, { headSha })
  assert.equal(decided.kind, 'refusal', JSON.stringify(decided))
  if (decided.kind !== 'refusal') return
  assert.match(decided.detail, /cannot be brought up to date/)
  assert.match(decided.detail, /app\.ts/)
  // The two things a person needs from it: that nothing was touched, and that nothing is
  // coming — the round was keyed to the comment that asked, and that key is spent.
  assert.match(decided.detail, /Nothing was changed/)
  assert.match(decided.detail, /nothing retries this on its own/)
})

/**
 * A revision on a runner with no checkout of the project stops before it starts.
 *
 * It is not that the replay is impossible — `publishDraft` refuses the other end too ("a
 * branch is pushed from a worktree of one"), so the whole run could only ever end as a
 * patch in a scratch directory and a pull request nobody answered.
 */
test('a revision with no checkout refuses before it spends a container', async () => {
  const fixture = await factory()
  const decided = await decide(fixture, { localPath: null })
  assert.equal(decided.kind, 'error')
  if (decided.kind !== 'error') return
  assert.match(decided.detail, /no local checkout of "heirchive-api"/)
  assert.match(decided.detail, /ogun project add/)
})

/** A default branch this project does not have, said as that rather than as a git error. */
test('a default branch that is not there names the setting', async () => {
  const fixture = await factory()
  const decided = await decide(fixture, { defaultBranch: 'main' })
  assert.equal(decided.kind, 'error')
  if (decided.kind !== 'error') return
  assert.match(decided.detail, /could not fetch "main"/)
  assert.match(decided.detail, /project\.defaultBranch/)
})

/**
 * The base is a ref the caller names, and a missing one is an error rather than a silent
 * "already current".
 *
 * `project.defaultBranch` is a line in a config file somebody typed. A typo in it must not
 * read as "this branch has nothing to catch up to", which is the answer that would send a
 * stale revision through untouched and make the whole thing a no-op nobody notices.
 */
test('a base that is not there refuses rather than passing', async () => {
  const fixture = await factory()
  await assert.rejects(
    () =>
      rebaseOntoBase({
        repo: fixture.repo,
        scratch: fixture.scratch,
        runId: 'run-3',
        head: fixture.headSha,
        base: 'origin/main',
      }),
    /rev-parse/,
  )
})
