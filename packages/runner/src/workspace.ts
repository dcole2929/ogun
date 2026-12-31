import { execFile } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

/**
 * Strip the userinfo out of every URL in a string.
 *
 * A project's `remoteUrl` can carry a credential — `https://x-access-token:PAT@host/repo`
 * — and it reaches the runner as an argv element to `git clone`. Node builds a rejected
 * `execFile`'s `message` out of the whole command line, so *any* clone failure (DNS, a
 * missing branch, a refused connection) hands back a string with the token in it, and
 * that string is forwarded as the run's `detail` and persisted. Nothing after that point
 * cleans it: it ends up in run history, in console output, and in whatever a person
 * pastes when they ask why a run failed.
 *
 * Over the whole message rather than just the argv we passed, because git quotes the URL
 * back in its own stderr too (`fatal: unable to access 'https://user:PAT@host/'`).
 *
 * The entire userinfo goes, not just the password half: `https://PAT:x-oauth-basic@host`
 * is a real GitHub form, so a rule that kept the username would keep the secret.
 */
export function redactUrlCredentials(text: string): string {
  return text.replace(/([a-zA-Z][a-zA-Z\d+.-]*:\/\/)[^/\s'"@]+@/g, '$1***@')
}

export type MaterializedWorkspace = {
  path: string
  sha: string
  cleanup: () => Promise<void>
}

/**
 * A clone, not the live working copy (§5.1). Three reasons, in order of force:
 *
 *  - A nightly reviewer must not review your dirty tree. At 3am it would grade whatever
 *    half-finished edit is open and churn findings about it every night.
 *  - `repo_sha` has to mean something. Re-adjudication asks "did this change since I
 *    last saw it", which requires knowing exactly what was reviewed.
 *  - Two jobs on one project, or a job while you're editing, corrupt each other.
 *
 * `--no-hardlinks` so a container cannot corrupt the source repo's object store.
 * Full history comes along, which the grounding check needs for `git diff <base>`.
 * In a cloud-runner world this same step becomes a network clone — that is the seam,
 * and the only thing that changes.
 */
export async function materializeWorkspace(input: {
  /** A path on this machine, when the repo is checked out here. */
  sourceRepo?: string
  /** Where to clone from when it is not. */
  remoteUrl?: string
  scratch: string
  runId: string
  ref?: string
}): Promise<MaterializedWorkspace> {
  const path = join(input.scratch, 'workspaces', input.runId)
  await mkdir(path, { recursive: true })

  if (input.sourceRepo) {
    await run('git', ['clone', '--local', '--no-hardlinks', input.sourceRepo, path])
  } else if (input.remoteUrl) {
    /**
     * No local checkout, so clone from the remote. This is the seam the design always
     * anticipated, and it means a runner needs no prior knowledge of a repository — a
     * fresh machine can join and immediately work on any project, with a local path as
     * an optimisation rather than a prerequisite.
     *
     * Shallow by default: a reviewer reads the current tree, and a full history clone of
     * a large repository on every run is a lot of network for something discarded after.
     */
    const depth = process.env.OGUN_CLONE_DEPTH ?? '50'
    try {
      await run('git', [
        'clone',
        ...(depth === 'full' ? [] : ['--depth', depth]),
        ...(input.ref ? ['--branch', input.ref] : []),
        input.remoteUrl,
        path,
      ])
    } catch (err) {
      // Rethrown rather than re-wrapped: no `cause`, because the original error's own
      // message is the thing carrying the credential and a cause chain is printed by
      // `console.error`. The redacted text keeps git's stderr, which is the part that
      // says what actually went wrong.
      throw new Error(redactUrlCredentials(err instanceof Error ? err.message : String(err)))
    }
  } else {
    throw new Error('no local path and no remote url — nothing to materialize from')
  }

  // A remote clone already checked out the branch; a local one is still on whatever HEAD
  // pointed at. Detaching pins the SHA either way, which is what repo_sha has to mean.
  if (input.ref && input.sourceRepo) await run('git', ['-C', path, 'checkout', '--detach', input.ref])

  const { stdout } = await run('git', ['-C', path, 'rev-parse', 'HEAD'])
  const sha = stdout.trim()

  // No remote inside the sandbox. Every outbound git operation happens host-side after
  // the container exits, which is what makes never-pushes structural (§4.6).
  await run('git', ['-C', path, 'remote', 'remove', 'origin']).catch(() => undefined)

  return { path, sha, cleanup: () => rm(path, { recursive: true, force: true }) }
}

export async function resolveHeadSha(repo: string, ref: string): Promise<string> {
  const { stdout } = await run('git', ['-C', repo, 'rev-parse', ref])
  return stdout.trim()
}

/**
 * What `rebaseOntoBase` found, and the three states a caller has to keep apart.
 *
 * `current` and `rebased` are both success and are still not the same answer: one of them
 * moved a pull request's commits to new shas, which is a thing the pull request's own
 * thread has to be told about and which `current` must not claim.
 */
export type RebaseOutcome =
  /** The head already contains the base. Nothing was replayed and nothing moved. */
  | { kind: 'current' }
  /** Replayed. `sha` is the new tip, `behind` is how far the head was. */
  | { kind: 'rebased'; sha: string; onto: string; behind: number }
  /** The replay stopped. Nothing moved: the attempt was aborted and thrown away. */
  | { kind: 'conflict'; onto: string; files: string[]; detail: string }

/**
 * Replay a branch's commits onto the current tip of its base, host-side, without touching
 * the checkout a person is working in.
 *
 * Written for the revision path (§4.13) and used by nothing else, for a reason worth
 * stating here rather than only at the call site: this rewrites commits, so it is only
 * ever correct on a branch Ogun itself published. A pull request somebody else opened —
 * the `review` path — is read, never replayed.
 *
 * **A scratch worktree, not the checkout.** `git rebase` needs a working tree and the only
 * one this repository has is a person's. `worktree add --detach` is the same instrument
 * `publishPatch` uses for the same reason, and the same two cleanups apply: `prune` first,
 * because a runner killed mid-rebase leaves an entry git still believes in and `worktree
 * add` then refuses the path forever, and `remove --force` after.
 *
 * **`RUNNER_IDENTITY`, or the rebase does not run at all.** `GIT_ENV` blanks the global
 * config, so there is no `user.email` anywhere and the merge backend dies on the first
 * commit it tries to write — `fatal: empty ident name`, after the conflict check has
 * already passed. Measured, not assumed. The replayed commits keep their authors; what
 * this stamps is the committer, which is the same honesty `git am` gets on the way back
 * in: a person reading `git log` can see which commits the harness moved.
 *
 * **`rerere.enabled=false`.** Conflict resolutions cached in the host's own repository
 * would be applied silently here, so a replay would succeed on one machine and conflict on
 * another, and the resolution nobody reviewed would reach a pull request. A conflict has
 * to be a conflict on every runner.
 */
export async function rebaseOntoBase(input: {
  /** The project's checkout on this host. The rebase happens in a worktree of it. */
  repo: string
  scratch: string
  runId: string
  /** The commit to replay — the pull request's head as the review saw it. */
  head: string
  /** What to replay it onto, as a ref: `origin/<default branch>`, already fetched. */
  base: string
  /**
   * A ref to point at the result, so that nothing can collect the replayed commits
   * between here and the push.
   *
   * They are otherwise reachable from nothing: the scratch worktree is removed moments
   * later, and the branch they will become lives on the remote. `git gc` keeps unreachable
   * objects for two weeks by default so the window is theoretical — but the cost of losing
   * it is a publish that fails on a missing object after the agent has already run, and
   * the cost of preventing it is one `update-ref`. It also leaves the tree that was
   * actually tested where a person can `git log` it, which is worth as much again.
   */
  keepRef?: string
}): Promise<RebaseOutcome> {
  // `--verify … ^{commit}` because a plain `rev-parse` hands back whatever 40-character
  // hex string it was given, so the check that the base is really here has to ask for the
  // commit. The caller fetched it; this is what says the fetch produced what it meant to.
  const onto = (
    await gitIn(input.repo, ['rev-parse', '--verify', `${input.base}^{commit}`])
  ).stdout.trim()

  // Exit 1 is this command's way of saying "no", not a failure.
  const contains = await gitIn(
    input.repo,
    ['merge-base', '--is-ancestor', onto, input.head],
    { tolerateExit: 1 },
  )
  if (contains.code === 0) return { kind: 'current' }

  // For the sentence a person reads. "Twenty-nine commits behind" is the fact that makes
  // a six-week-old pull request's failures explicable; "was rebased" is not.
  const behind =
    Number(
      (await gitIn(input.repo, ['rev-list', '--count', `${input.head}..${onto}`])).stdout.trim(),
    ) || 0

  const worktree = join(input.scratch, 'rebase', input.runId)
  await gitIn(input.repo, ['worktree', 'prune']).catch(() => undefined)
  await rm(worktree, { recursive: true, force: true })
  await mkdir(join(input.scratch, 'rebase'), { recursive: true })

  try {
    await gitIn(input.repo, ['worktree', 'add', '--detach', worktree, input.head])
    try {
      await gitIn(worktree, [
        '-c',
        'rerere.enabled=false',
        ...RUNNER_IDENTITY,
        'rebase',
        onto,
      ])
    } catch (err) {
      /**
       * Read before the abort, which throws the index away.
       *
       * `-z` for the reason `sweepGateArtifacts` uses it: this list reaches a refusal a
       * person reads, and a path with a newline in it would otherwise arrive as two paths.
       * An empty list is possible and is not a lie — a replay can stop for reasons that
       * stage no conflict at all — which is why `detail` carries git's own words too.
       */
      const unmerged = await gitIn(worktree, [
        'diff',
        '--name-only',
        '--diff-filter=U',
        '-z',
        ...DIFF_SAFE,
      ]).catch(() => null)
      // Or the half-finished rebase state stays in the worktree, and `worktree remove`
      // below refuses a tree with an operation in progress.
      await gitIn(worktree, ['rebase', '--abort']).catch(() => undefined)
      return {
        kind: 'conflict',
        onto,
        files: (unmerged?.stdout ?? '').split('\0').filter(Boolean),
        detail: (err instanceof Error ? err.message : String(err)).slice(-600),
      }
    }

    const sha = (await gitIn(worktree, ['rev-parse', 'HEAD'])).stdout.trim()
    if (input.keepRef) await gitIn(input.repo, ['update-ref', input.keepRef, sha])
    return { kind: 'rebased', sha, onto, behind }
  } finally {
    await gitIn(input.repo, ['worktree', 'remove', '--force', worktree]).catch(() => undefined)
    await rm(worktree, { recursive: true, force: true }).catch(() => undefined)
    await gitIn(input.repo, ['worktree', 'prune']).catch(() => undefined)
  }
}

/** Files the agent added but never staged do not appear in `git diff <base>`, so the
 *  grounding check would call a real new test file a hallucination (§5.3). */
export async function stageAll(workspace: string): Promise<void> {
  await gitIn(workspace, ['add', '-A'])
}

/**
 * Take the gate's own leavings back out of the workspace, between one retry round and
 * the next.
 *
 * A suite writes into the tree it is run against — `coverage/`, a compiled `dist/`, a
 * `.pytest_cache`, a database dump. Extraction is the reason that has never mattered: it
 * takes the patch *before* the gate runs, so whatever the suite drops is deleted along
 * with the workspace moments later. A retry breaks that. The workspace is reused (§5.2),
 * so the next round's extraction begins with `git add -A` over a tree that now contains
 * both the agent's work and the previous gate's droppings, and commits the lot under
 * "work the agent left uncommitted" — into a pull request.
 *
 * The invariant that makes this cheap: extraction committed everything before the gate
 * ran, so at the moment the gate started the worktree was identical to `HEAD`. Anything
 * untracked afterwards is the gate's, and `git clean -fd` — without `-x`, so an ignored
 * `node_modules` the next round needs is left alone — is exactly the right instrument.
 *
 * **Tracked files are reported, not restored.** `git checkout`/`git restore` would put
 * them back, and both apply `.gitattributes` smudge filters, which name arbitrary
 * commands and are content the agent wrote — the same shape as the `core.fsmonitor`
 * exposure `GIT_HARDENING` exists for, and one that `-c` overrides cannot close because
 * a filter is named per attribute. So a suite that modifies tracked content is answered
 * by refusing the retry rather than by running the agent's filters as the runner. It is
 * a fact about the project's suite, it is rare, and a refusal that names the files is
 * worth more than a repair nobody would trust.
 */
export async function sweepGateArtifacts(
  workspace: string,
): Promise<{ removed: string[]; dirty: string[] }> {
  /**
   * Asked before the removal rather than read out of it. `git clean` reports what it did
   * as `Removing <path>`, which is a *translated* string — on a host with a non-English
   * locale the note would be empty or wrong, and a note nobody can trust is worse than
   * no note. `ls-files -z` is machine output and says the same thing a moment earlier.
   */
  const untracked = await gitIn(workspace, [
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
  ])
  const removed = untracked.stdout.split('\0').filter(Boolean)

  // `-d` without `-ff`, so a nested repository a suite happened to clone is left alone
  // rather than deleted from under the next round.
  await gitIn(workspace, ['clean', '-fdq'])

  const diff = await gitIn(workspace, ['diff', '--name-only', ...DIFF_SAFE, 'HEAD'])
  return { removed, dirty: diff.stdout.split('\n').filter(Boolean) }
}

/**
 * Git configuration the workspace is not allowed to supply, for every git command the
 * runner runs there **after** the container has exited.
 *
 * The workspace is mounted read-write and `.git` is inside it, so by the time the agent
 * is done the repository's configuration and hooks are agent-authored — and git executes
 * both. This is not theoretical and it is not limited to `commit`:
 *
 *   core.fsmonitor   an arbitrary command, run on every command that refreshes the
 *                    index. Measured: it fires on `add`, `ls-files`, `status` and
 *                    `diff` — which is to say on the calls this runner already made
 *                    before any of this existed.
 *   .git/hooks       pre-commit and friends, run by `commit`.
 *   diff.external    an arbitrary command, run instead of the diff machinery.
 *
 * Each of those runs on the host, as the runner, with the runner's control-plane token
 * in its environment. The container never escapes anything — it leaves a string behind
 * and waits for the host to execute it, the same shape as the symlink readback in §5.3.
 *
 * `-c` beats repository configuration, so this neutralises them wherever the command is
 * run from. Diff-producing commands additionally pass `--no-ext-diff --no-textconv`,
 * since `.gitattributes` can name a driver per path.
 */
export const GIT_HARDENING = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=',
  '-c',
  'diff.external=',
]

/**
 * Diff options that stop the *repository* deciding how a diff is produced.
 *
 * `.gitattributes` is content the agent can write, and it can name a diff driver whose
 * `textconv` or `command` is an arbitrary shell command; `diff.external` in the config it
 * also controls does the same for every diff. Those run on the host, as the runner, at
 * the moment the runner asks what changed. Demonstrated: a `diff.external` of
 * `sh -c 'echo pwned > …'` fires on a plain `git diff` and does not fire with these.
 *
 * Lives here beside `GIT_HARDENING` rather than in `patch.ts`, where it was written: it
 * is the diff-shaped half of the same rule, and the sweep between retry rounds needs it
 * too. Two copies of a hardening list is one copy that stops being updated.
 */
export const DIFF_SAFE = ['--no-ext-diff', '--no-textconv']

/**
 * And nothing from the *host's* git configuration either.
 *
 * A patch that differs depending on whose laptop the runner is on is not an artefact —
 * one developer's global `diff.noprefix` or `format.signature` is enough to change what
 * the publisher receives. `GIT_TERMINAL_PROMPT=0` because there is no remote in a
 * workspace and a git that decides to ask for a credential must fail rather than hold a
 * nightly run open until morning.
 */
export const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
}

/**
 * Identity for commits the runner makes on an agent's behalf, on both halves of the
 * crossing: the sweep-up commit extraction writes for work the agent left uncommitted,
 * and the committer `git am` stamps when the publisher replays that patch.
 *
 * Constant rather than the host user's git identity, and the reason is sharper on the
 * publishing side: a branch whose commits are committed by *you* is a branch that looks
 * like you wrote it. A person reading `git log` on a draft PR should be able to tell at a
 * glance which commits an agent authored and which the harness stamped, and that must not
 * depend on whose machine the runner happens to be.
 *
 * It also has to be spelled out because `GIT_ENV` blanks the global config: with no
 * `user.email` anywhere, `git am` refuses to run at all.
 */
export const RUNNER_IDENTITY = ['-c', 'user.name=ogun', '-c', 'user.email=ogun@localhost']

/**
 * Every git call the runner makes inside a workspace goes through this.
 *
 * `tolerateExit` is for the predicates — `diff --quiet` and `merge-base --is-ancestor`
 * report their answer as an exit code, and treating that as a failure would turn "there
 * are changes" into a thrown error.
 */
export async function gitIn(
  workspace: string,
  args: string[],
  opts: { tolerateExit?: number } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run('git', [...GIT_HARDENING, '-C', workspace, ...args], {
      maxBuffer: 32 * 1024 * 1024,
      env: GIT_ENV,
    })
    return { code: 0, stdout, stderr }
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string }
    if (typeof e.code === 'number' && e.code === opts.tolerateExit) {
      return { code: e.code, stdout: e.stdout ?? '', stderr: e.stderr ?? '' }
    }
    // Named by subcommand, not just by stderr: `fatal: bad object` says nothing about
    // which of half a dozen calls in extraction produced it.
    throw new Error(
      `git ${subcommandOf(args)} failed: ${(e.stderr || e.message || '').slice(-1000)}`,
    )
  }
}

/** The first thing in the argv that is a verb rather than a `-c key=value` override. */
function subcommandOf(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-c') i++
    else if (!args[i]!.startsWith('-')) return args[i]!
  }
  return 'command'
}
