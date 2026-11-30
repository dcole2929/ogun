import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { PinnedPolicies, RunOutcome } from '@ogun/core'
import { GIT_HARDENING, RUNNER_IDENTITY, gitIn } from './workspace.ts'

const run = promisify(execFile)

/**
 * Putting a modifier's work back into a repository, on the host, after the container has
 * exited (ADR-0005, §5.3's second half).
 *
 * The mirror of `patch.ts`. Extraction turns a workspace the runner is about to delete
 * into an mbox on disk; this turns that mbox into a branch on the remote and a draft pull
 * request. Between them they are the whole of the crossing, and the container is on
 * neither end of it: it has no remote and no credential, so the only way its work reaches
 * GitHub is through these two files.
 *
 *   patch → scratch worktree → git am → push → gh pr create --draft
 *
 * **A scratch worktree of the project's own checkout, not a fresh clone.** The worktree
 * shares the object store, so `git am` costs nothing to set up and the commits it writes
 * are already in the repository the push reads from. It is also the only arrangement in
 * which the user's actual working tree is never touched: `git worktree add --detach`
 * checks the base out somewhere else entirely, so a publish that lands while you are
 * mid-edit does not stage, stash, or check out anything under you.
 *
 * **Nothing is rebased.** The branch is the agent's commits on top of the commit the
 * workspace was pinned to, even when the default branch has moved since. A pull request
 * from a slightly stale base is what every human contributor opens; resolving conflicts
 * unattended, at 3am, against a tree nobody reviewed, is not something this should be
 * able to do.
 *
 * **No local branch is created.** The push is `HEAD:refs/heads/<branch>` from the scratch
 * worktree, so the branch exists on the remote and nowhere else. Ogun proposes; it does
 * not leave forty stale branches in your checkout to prove it.
 */

/**
 * Every branch this ever creates begins here, and the prefix is load-bearing twice over.
 *
 * It is how the PR cap recognises Ogun's own pull requests without asking who authored
 * them — the three planned credential implementations authenticate as three different
 * identities (a personal `gh` login, a GitHub App installation, a proxy), and a cap that
 * counted by author would silently start counting nothing the first time that changed.
 * The branch name is the one part that stays the same.
 *
 * It is also what makes "never push to the default branch" true by construction rather
 * than by a check: a ref under `ogun/` is not `main`.
 */
export const BRANCH_PREFIX = 'ogun/'

/**
 * What the publisher did, in the same shape `PatchExtraction` uses: the thing it produced
 * when it worked, and a reason when it did not.
 *
 * `refused` is set for every non-publish, including the ordinary ones — a run the gate
 * rejected, a project whose cap is full. It is not an error channel. A caller that wants
 * to know why there is no pull request has exactly one place to look, and the difference
 * between "the suite failed" and "no suite result was recorded" survives to the timeline
 * instead of being flattened into a boolean (principle 6).
 */
export type Publication = {
  pr?: { branch: string; url: string }
  /** Always set when `pr` is absent. Written to be read by a person, on the run timeline. */
  refused?: string
  /**
   * Something that went wrong *after* the work landed, and so is not a refusal.
   *
   * One case today: a revision whose label could not be removed. The commits are on the
   * branch and the reviewer has been told, so the run succeeded — but a person looking at
   * that pull request sees a label saying work is pending, and the only place that can be
   * explained is here. A third state, because flattening it into either of the two above
   * would report a landed revision as a failure or lose the sentence entirely.
   */
  warning?: string
}

/**
 * The one thing in the publisher that holds a credential.
 *
 * Everything else in this file — the gates, the worktree, `git am`, the branch name — is
 * ordinary local work that needs no secret and can be tested without one. This type is
 * where that stops, and it is deliberately the smallest surface that can still do the
 * job: count what Ogun already has open, get one branch to the remote with a draft pull
 * request on it, and say something on a pull request that is already there.
 *
 * There is exactly one implementation today, `githubCli`, which shells out to the host's
 * `git` and `gh`. Two more are expected, and the seam exists so that they arrive as new
 * implementations of these methods rather than as a rewrite of the publisher:
 *
 *   - **A short-lived, repo-scoped GitHub App installation token.** The condition is a
 *     runner that is not the machine you are sitting at. `gh`'s credential is a person's,
 *     it is long-lived, and it can reach every repository that person can — fine while
 *     the runner is your laptop and the blast radius is your own account, wrong the
 *     moment a runner is a box in a cupboard. An installation token is scoped to one
 *     repository and expires in an hour.
 *   - **A credential-injecting proxy**, when a runner should not hold a credential at
 *     all — the same argument ADR-0005 makes about the container, applied one level out.
 *
 * Neither is built, and neither should be built before its condition is met. What matters
 * now is that adding one means writing these methods against a token instead of against
 * a CLI, and touching nothing that decides *whether* to publish.
 */
export type PublishRemote = {
  /**
   * Pull requests open on this repository right now whose head branch starts with
   * `branchPrefix`. Read live and written down nowhere (ADR-0004) — merging or closing one
   * has to make room immediately, and a mirrored count would be the copy that is wrong.
   */
  countOpenPullRequests(input: { repo: string; branchPrefix: string }): Promise<number>
  /** Get `from`'s HEAD to the remote as `branch`, and open a draft pull request for it. */
  publish(input: {
    /** The project's checkout on this host. How the remote and its credential are found. */
    repo: string
    /** The scratch worktree holding the applied commits. Its HEAD is what goes up. */
    from: string
    branch: string
    /** The branch the pull request targets — the project's default branch. */
    base: string
    title: string
    body: string
  }): Promise<{ url: string }>
  /**
   * Say something on a pull request that already exists.
   *
   * On this seam rather than at a call site because commenting is a write to GitHub, and
   * a write to GitHub needs the credential this type is the only holder of. A caller that
   * reached for `gh pr comment` where it stood would be the "ambient `gh` at every call
   * site" ADR-0009 rejected — undiscoverable, and one more thing to unpick the day the
   * installation token arrives. Three methods, still one credential path.
   *
   * Called on one path: a revision, after its commits are on the branch (§4.13). That
   * was the change to the job wire this comment used to predict — `changeRequest` on a
   * claimed job, carrying the number as far as the runner.
   *
   * Still only that one path, and for the reason it always gave: a decline and a
   * gate-refused patch are both rounds in which no pull request of ours exists to comment
   * on. Posting on somebody's pull request stays a side effect a caller decides to want.
   */
  /**
   * Put new commits on a pull request that already exists.
   *
   * `publish`'s sibling, and separate from it because the two differ in the only way that
   * matters here: `publish` creates a branch and refuses to overwrite one, while this one
   * is *required* to move a branch somebody else can see. Folding them into one method
   * with a flag would put "never overwrite" and "overwrite exactly this" behind the same
   * argument list, which is the kind of seam that eventually overwrites the wrong thing.
   *
   * `expect` is the commit the branch must still be at. It becomes
   * `--force-with-lease=<branch>:<expect>`, so the refusal is git's and is atomic against
   * the remote — the pipeline's earlier check is a courtesy that saves an agent's time,
   * and this is the one that is actually load-bearing. A plain `--force` here would
   * silently discard whatever a person pushed while the revision was running.
   */
  revise(input: {
    /** The project's checkout on this host. How the remote and its credential are found. */
    repo: string
    /** The scratch worktree holding the applied commits. Its HEAD is what goes up. */
    from: string
    /** The pull request's head branch. */
    branch: string
    /** The commit that branch must still point at, or the push is refused. */
    expect: string
  }): Promise<void>
  /**
   * Take a label off a pull request.
   *
   * The "done" signal, and the only write here a person reads as state rather than as
   * output: a labelled pull request is one Ogun owes a revision, and an unlabelled one
   * has been answered. It is not what stops a revision re-triggering — the emission key
   * does that, and has to, because a label removal can fail.
   */
  unlabel(input: {
    /** The project's checkout on this host. How the remote and its credential are found. */
    repo: string
    number: number
    label: string
  }): Promise<void>
  comment(input: {
    /** The project's checkout on this host. How the remote and its credential are found. */
    repo: string
    /** The pull request's number on that repository. */
    number: number
    /**
     * Markdown, posted as written. Nothing here fences it, and a comment is interpreted
     * exactly as a pull request body is — so a caller passing agent prose owns the
     * `Closes #12` and `@mention` problem `bodyFor` solves for the body. There is no
     * agent prose on this path today because there is no path today.
     */
    body: string
  }): Promise<void>
}

/**
 * Branch-name characters, and the reason this is an allowlist rather than an escape.
 *
 * The name reaches `git push` and `gh pr create` as argv. Nothing here is interpolated
 * into a shell — every call in this file is `execFile` — so the classic quoting attack is
 * already dead. What is not dead is **argument injection**: a name beginning with `-` is
 * read by git as an option, and `--upload-pack=<command>` on a push is arbitrary code on
 * whatever the other end is. A worker name is project config today, but a branch derived
 * from anything an agent wrote is one feature away, and by then this file will not be the
 * one anybody re-reads.
 *
 * So the name is *built*, never *passed through*: everything outside `[a-z0-9._-]`
 * becomes a hyphen, and `BRANCH_SHAPE` below re-checks the finished string. Two layers
 * because the sanitizer is what produces the name and the shape is what proves it — an
 * edit that quietly widens the first is caught by the second, and the test suite asserts
 * against the second.
 */
const MAX_COMPONENT = 40

/** The only branch names this module is allowed to emit, checked after they are built. */
/**
 * `ogun/<what>-<run>`, where `<what>` may itself contain `-` and `.`.
 *
 * One path separator, not two. The old shape was `ogun/<worker>/<run>`, which put the
 * worker's name in a directory component nobody was reading — `ogun/implement/` told you
 * which of two modifiers made the branch, and that is on the pull request.
 */
const BRANCH_SHAPE = /^ogun\/[a-z0-9][a-z0-9._-]*-[a-z0-9]{6,}$/

/** A base commit is a hex object name and nothing else — it is also handed to git. */
const SHA_SHAPE = /^[0-9a-f]{7,40}$/

function slug(raw: string): string {
  let out = raw
    .toLowerCase()
    // Anything not in the allowlist, which includes every leading `-`, every quote,
    // every space, every path separator, and everything git's ref rules forbid.
    .replace(/[^a-z0-9._-]+/g, '-')
    // `..` and `@{` are illegal in a ref; `..` is also how a path escapes a directory,
    // and this string ends up in one.
    .replace(/\.{2,}/g, '.')
    .replace(/-{2,}/g, '-')
    .slice(0, MAX_COMPONENT)

  // Loop rather than one pass: trimming `.lock` can expose a separator and trimming a
  // separator can expose `.lock`. Git rejects a ref component that ends either way.
  let previous = ''
  while (out !== previous) {
    previous = out
    out = out.replace(/^[-._]+/, '').replace(/[-._]+$/, '').replace(/\.lock$/, '')
  }
  return out
}

/**
 * `ogun/<worker>/<run>` — the prefix that identifies Ogun's branches, the worker so a
 * person can tell what opened it, and the run id so two nights of the same worker never
 * collide. Nothing is derived from the diff or from anything the agent wrote.
 */
export function branchFor(input: {
  workerName: string
  runId: string
  /** `HEI-35`. Absent on a scheduled run, which answers to no ticket. */
  ticket?: string
  /** The commits' subjects, newest last. The first is what the branch is named after. */
  subjects?: string[]
}): string {
  /**
   * What the branch is *about*, in the order somebody would want to read it: the ticket
   * first, because that is the thing being searched for, then a few words of what was
   * done.
   *
   * `ogun/implement/cdba0f87811b` said two things and neither was useful — which modifier
   * ran, which is on the pull request, and a run id, which is in the database. A branch
   * name is read in a list of branches, in a pull request title, and in `git log --all`,
   * and in all three the question is "what is this".
   *
   * The subject is the agent's own first commit message, already sanitised by `slug` for
   * git's ref rules. It is the best short description of the work that exists at this
   * point and it costs nothing to use — `publishPatch` has already read the log.
   *
   * Falls back to the worker's name, which is what every branch used to be named after,
   * for a run with no ticket and no readable subject. `modifier` rather than a throw if
   * even that sanitises to nothing: a worker whose entire name is punctuation is a silly
   * config, not a reason to strand a patch that already passed every gate.
   */
  const about =
    [input.ticket, input.subjects?.[0]]
      .filter((part): part is string => typeof part === 'string' && part.trim() !== '')
      .map((part) => slug(part))
      .filter(Boolean)
      .join('-')
      .slice(0, MAX_COMPONENT) || slug(input.workerName) || 'modifier'

  /**
   * And the run, still — shortened, and at the end where it reads as a disambiguator
   * rather than as the name.
   *
   * Not decoration. `publish` pushes without `--force`, so a branch that already exists
   * fails the publish; two runs against one ticket — a manual trigger beside a source
   * emission, or a ticket re-emitted after an edit — would otherwise collide and the
   * second would be refused for a reason that reads like a bug.
   */
  const run = input.runId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8)
  const branch = `${BRANCH_PREFIX}${about}-${run}`
  if (!BRANCH_SHAPE.test(branch)) {
    // Reached only if the sanitizer above stops doing its job, which is the case worth
    // failing loudly on — a branch name that got here unsanitised is an argument to git.
    throw new Error(`refusing to use "${branch}" as a branch name`)
  }
  return branch
}

export async function publishPatch(input: {
  /** The project's checkout on this host. The worktree and the push both come from it. */
  repo: string
  /** The runner's scratch root; the worktree is made under it and removed after. */
  scratch: string
  runId: string
  workerName: string
  /** What the pull request targets, and what must never be pushed to. */
  defaultBranch: string
  /** `HEI-35` — what the branch is named after. Absent on a run with no ticket. */
  ticket?: string
  /**
   * The pull request this run revises, when it revises one (§4.13).
   *
   * Absent is the ordinary path and the one every run took before revisions existed: mint
   * a branch, open a draft pull request. Present, the commits go onto `branch` and the
   * result is said on `number` — no second pull request is opened, because the first one
   * is the answer.
   */
  changeRequest?: {
    repo: string
    number: number
    branch: string
    headSha: string
    /** Cleared when the revision lands. Absent on a job from a build that sent none. */
    label?: string
  }
  /** The commit the workspace was pinned to and the patch was made against. */
  baseSha: string
  /** Path to the `git format-patch` mbox `extractPatch` wrote. */
  patchRef: string
  /**
   * The outcome **the control plane recorded**, not the one the runner proposed. The two
   * differ exactly when a gate failed, and that difference is the whole reason this is a
   * parameter rather than something read off the report.
   */
  outcome: RunOutcome
  /** The two test columns as reported, absent and false kept apart on purpose. */
  tests: { run?: boolean; passed?: boolean }
  /** From the blob at `baseSha`. `undefined` means it could not be read, and refuses. */
  policies?: PinnedPolicies
  /**
   * What the `project-image` lens proved, when this is a containerisation patch
   * (ADR-0016). Absent for every ordinary run.
   *
   * Threaded through rather than derived, because only the gate knows it and the gate is
   * three files away by the time this runs. It reaches the pull request body and nowhere
   * else — see `bodyFor` for what it changes and why the after-merge instruction has to be
   * in front of whoever presses merge.
   */
  bootstrap?: { image: string; command: string; buildSeconds: number; suiteSeconds: number }
  remote: PublishRemote
}): Promise<Publication> {
  const gate = refuseBefore(input)
  if (gate) return { refused: gate }
  // Narrowed by `refuseBefore`, which returns a reason when it is absent.
  const policies = input.policies!


  /**
   * The prefix already makes this impossible, and it is checked anyway. **Kept
   * deliberately** — the question was asked, so here is the answer.
   *
   * `directPush: false` is the rule that Ogun proposes rather than pushes, and the only
   * way this module could break it is a project whose default branch is itself under
   * `ogun/`. That is a legal branch name — `git branch -m ogun/fixer/a1b2c3d4e5f6` costs
   * nothing and nothing warns — and it is the one case `branchFor`'s structure does not
   * cover. It is not a hypothetical the check has to be justified by, either: the branch
   * this publisher would then push to is the branch the pull request would target, so
   * without this the failure is Ogun writing straight onto a project's default branch
   * with no review, which is the single thing §4.6 promises it will never do.
   *
   * So it is a guard against a narrow case rather than a check that cannot fire, and it
   * is exercised: `publish.test.ts`'s "a default branch that collides with a published
   * branch" constructs exactly that project and asserts the refusal. A check nobody can
   * make run would be the other answer to this question, and it is not this one.
   *
   * Written against the policy rather than against the prefix, so that if a direct-push
   * path is ever built it finds the gate already in the right shape. Which is the other
   * half of the honesty owed here: **there is no `directPush: true` path**. Nothing in
   * this file can write to a branch it did not construct, so a project setting the flag
   * gets the same draft pull request as a project that never heard of it. That is
   * recorded on the schema, where somebody writing the line will read it, and
   * `ogun project sync` says it out loud (`inertPolicies`) — a flag that silently does
   * nothing being the exact failure this file's neighbours were fixed for.
   */
  /**
   * Asked of the *prefix* rather than of a finished branch name, because the name is now
   * minted further down — it is built from the commits, which do not exist until the
   * patch has been applied into a worktree.
   *
   * The same question either way, and the paragraph above says so: the only way a minted
   * branch could be this project's default branch is a project whose default branch is
   * itself under `ogun/`. Asking it here keeps the refusal where it was, before any work.
   */
  const target = input.changeRequest?.branch
  if (
    !policies.directPush &&
    (target === undefined ? input.defaultBranch.startsWith(BRANCH_PREFIX) : target === input.defaultBranch)
  ) {
    return {
      refused:
        `refusing to publish onto "${input.defaultBranch}", which is this project's ` +
        'default branch, because policies.directPush is false',
    }
  }

  const worktree = join(input.scratch, 'publish', input.runId)
  /**
   * Stale entries from a runner that was killed mid-publish. `worktree add` refuses a
   * path git still believes is registered, so without this one crash makes every later
   * publish of that run fail on a directory that is not there any more.
   */
  await hostGit(input.repo, ['worktree', 'prune'])
  await rm(worktree, { recursive: true, force: true })
  await mkdir(join(input.scratch, 'publish'), { recursive: true })

  try {
    await hostGit(input.repo, ['worktree', 'add', '--detach', worktree, input.baseSha])

    /**
     * `git am` under the same hardening every other git call in a workspace gets.
     *
     * The tree this is applying *into* is a worktree of the user's real repository, whose
     * config and hooks are theirs and not an agent's — so the immediate exposure is
     * smaller than extraction's. It is not zero: a worktree shares `.git/config` and
     * `core.hooksPath` with the main checkout, `am` runs `applypatch-msg`,
     * `pre-applypatch` and `post-applypatch`, and this is a repository that a previous
     * publish, a previous `worktree` sandbox run, or a merged agent patch has all been
     * able to write to. The cost of neutralising it is one array.
     *
     * `--` so a patch path can never be read as an option, and `RUNNER_IDENTITY` because
     * `GIT_ENV` blanks the global config and `am` needs a committer to exist.
     */
    let applyFailure: string | undefined
    try {
      await gitIn(worktree, [...RUNNER_IDENTITY, 'am', '--', input.patchRef])
    } catch (err) {
      applyFailure = err instanceof Error ? err.message : String(err)
    }

    if (applyFailure) {
      // Otherwise the half-applied `rebase-apply` state stays behind, and the *next*
      // publish into a worktree at this path fails with a message about an operation
      // nobody started.
      await gitIn(worktree, ['am', '--abort']).catch(() => undefined)
      return {
        refused:
          `the patch does not apply to ${input.baseSha.slice(0, 12)}: ` +
          `${applyFailure.slice(-600)}`,
      }
    }

    /**
     * A patch that applied and changed nothing.
     *
     * Extraction already refuses to write a patch for a tree that does not differ from
     * its base, so this should be unreachable — but the two checks are made against
     * different trees at different times, and the one thing worse than no pull request is
     * an empty one that a person has to open to discover is empty.
     */
    const head = (await gitIn(worktree, ['rev-parse', 'HEAD'])).stdout.trim()
    if (head === input.baseSha) {
      return { refused: 'the patch applied cleanly and left the tree identical to its base' }
    }

    /**
     * The cap, read last and read live.
     *
     * Deliberately after the patch has been applied rather than before it, even though
     * that means doing local work that may be thrown away. Two reasons, and the second is
     * the real one: a patch that does not apply is a defect worth reporting whether or not
     * the cap happens to be full, and this is the last moment before the irreversible
     * step, so the count is as fresh as it can be. Closing a pull request while a run is
     * in flight should make room for it.
     */
    /**
     * Skipped when revising, because the cap counts pull requests and a revision opens
     * none — it moves one that is already open and already counted.
     *
     * Applying it here would be worse than redundant. A project at its cap would stop
     * being able to *fix* the pull requests that are holding the cap, which is the one
     * action guaranteed to bring the number down.
     */
    const open = input.changeRequest
      ? 0
      : await input.remote.countOpenPullRequests({
          repo: input.repo,
          branchPrefix: BRANCH_PREFIX,
        })
    if (!input.changeRequest && open >= policies.maxOpenPullRequests) {
      return {
        refused:
          `${open} ogun pull request(s) are already open and policies.maxOpenPullRequests ` +
          `is ${policies.maxOpenPullRequests}. The patch is kept at ${input.patchRef}; ` +
          'merging or closing one of them makes room.',
      }
    }

    // `--reverse` on both, so the pull request reads in the order the agent worked rather
    // than backwards, which is how `git log` would give it.
    const range = `${input.baseSha}..HEAD`
    const log = (await gitIn(worktree, ['log', '--reverse', '--format=%s%n%b%n', range])).stdout
    const subjects = (await gitIn(worktree, ['log', '--reverse', '--format=%s', range])).stdout
      .split('\n')
      .filter(Boolean)

    /**
     * Named here, after the commits exist, because the name is made out of them.
     *
     * A revision keeps the branch the pull request already has: a fresh name would be a
     * fresh pull request, which is the bug revisions exist to fix.
     */
    const branch =
      input.changeRequest?.branch ??
      branchFor({
        workerName: input.workerName,
        runId: input.runId,
        ...(input.ticket ? { ticket: input.ticket } : {}),
        subjects,
      })

    /**
     * A revision moves the branch and says so; it does not open anything.
     *
     * The push comes first and the comment second, in that order and not the other,
     * because the comment is a claim about the branch. A comment that lands and a push
     * that is then refused leaves a pull request saying it was revised when it was not —
     * and the refusal this is guarding against, somebody pushing mid-run, is exactly the
     * situation where a person is reading the thread.
     */
    if (input.changeRequest) {
      const { number, headSha, repo: slug } = input.changeRequest
      await input.remote.revise({
        repo: input.repo,
        from: worktree,
        branch,
        expect: headSha,
      })
      /**
       * Not swallowed. A revision whose comment failed is a revision nobody was told
       * about, and the push has already happened — so the honest outcome is a failed
       * publish naming a branch that did move, rather than a success that quietly lost
       * the only notification a reviewer gets.
       */
      await input.remote.comment({
        repo: input.repo,
        number,
        body: revisionComment({
          workerName: input.workerName,
          runId: input.runId,
          from: headSha,
          commits: subjects.length,
          log,
        }),
      })
      /**
       * And take the label off, last, because it is the "done" signal and nothing after
       * it would be done.
       *
       * Caught rather than allowed to propagate, which is the opposite of the two calls
       * above it and is the difference between output and state. The push and the comment
       * are the work; if either fails the revision did not happen and the run should say
       * so. By here the commits are on the branch and the reviewer has been told — a
       * failure to clear a label cannot un-publish that, and failing the run would record
       * a revision that landed as one that did not.
       *
       * It is safe to merely warn because the label is not what stops a re-trigger. The
       * emission key does that: Ogun's own push no longer changes it, so a stale label
       * means somebody sees "pending" on a pull request that is answered, not a loop.
       */
      let labelWarning: string | undefined
      if (input.changeRequest.label !== undefined) {
        try {
          await input.remote.unlabel({
            repo: input.repo,
            number,
            label: input.changeRequest.label,
          })
        } catch (err) {
          labelWarning =
            `the revision landed, but "${input.changeRequest.label}" could not be removed ` +
            `from #${number}: ${err instanceof Error ? err.message.slice(-300) : String(err)}`
        }
      }

      return {
        pr: { branch, url: pullRequestUrl(slug, number) },
        ...(labelWarning ? { warning: labelWarning } : {}),
      }
    }

    const { url } = await input.remote.publish({
      repo: input.repo,
      from: worktree,
      branch,
      base: input.defaultBranch,
      title: titleFor(subjects, input.workerName),
      body: bodyFor({
        workerName: input.workerName,
        runId: input.runId,
        baseSha: input.baseSha,
        branch,
        commits: subjects.length,
        log,
        ...(input.bootstrap ? { bootstrap: input.bootstrap } : {}),
      }),
    })
    return { pr: { branch, url } }
  } finally {
    // Whatever happened. The objects `am` wrote live in the shared store and are either
    // pushed or unreferenced; what must not survive is a registered worktree pointing at
    // scratch, because that is what makes the *next* publish fail.
    await hostGit(input.repo, ['worktree', 'remove', '--force', worktree]).catch(() => undefined)
    await rm(worktree, { recursive: true, force: true }).catch(() => undefined)
    await hostGit(input.repo, ['worktree', 'prune']).catch(() => undefined)
  }
}

/**
 * Every reason to refuse that can be decided without touching the repository, in the
 * order that produces the most useful message.
 *
 * Split out from `publishPatch` so the gates read as a list. They are the point of this
 * module — the mechanics below them are five git commands and could be written by anyone.
 */
function refuseBefore(input: {
  outcome: RunOutcome
  tests: { run?: boolean; passed?: boolean }
  policies?: PinnedPolicies
  patchRef: string
  baseSha: string
}): string | undefined {
  /**
   * The run's terminal outcome, and nothing else, decides whether there is anything to
   * publish.
   *
   * A `changes` row is an artifact record and not a work queue (§4.4): one exists for a
   * gate-failed run, for a run whose patch was too large to extract, and for a run that
   * changed nothing. `dispatched` means exactly "there is a patch waiting for the
   * publisher" (§5.2), and it is the only value that does. In particular a gate failure
   * derives `dispatched` down to `changes-requested` in `finalizeRun` — which is why this
   * takes the outcome the control plane recorded rather than the one the runner proposed.
   * Reading "there is a patch on disk" as "open a pull request" would publish all four.
   */
  if (input.outcome !== 'dispatched') {
    return (
      `this run is recorded as "${input.outcome}", not "dispatched" — only a run that ` +
      'ended with a patch the gate accepted is publishable'
    )
  }

  if (!input.patchRef) return 'the run reported no patch to publish'

  /**
   * The base commit is handed straight to `git worktree add` as a revision, so it is
   * checked to be what it claims to be before it gets there.
   *
   * It comes from this runner's own extraction today, which is why this is a guard rather
   * than a fix. `publishPatch` is exported and a retry path that reads `changes.base_sha`
   * back out of postgres is an obvious next caller — at which point the value has been
   * round-tripped through a database and is no longer something this file established.
   */
  if (!SHA_SHAPE.test(input.baseSha)) {
    return `"${input.baseSha.slice(0, 60)}" is not an object name, so there is nothing to apply to`
  }

  /**
   * The policy could not be established, so nothing here knows what the cap is.
   *
   * Refusing is the fail-closed direction and the cheap mistake: the patch is still on
   * disk, the `changes` row still exists, and a fixed `config.yaml` makes the run
   * publishable again. Guessing at the defaults instead would mean a project that had
   * carefully set `maxOpenPullRequests: 0` gets three pull requests the morning after
   * somebody breaks the YAML.
   */
  if (!input.policies) {
    return (
      'this project\'s .ogun/config.yaml at the pinned base could not be read, so ' +
      'policies.maxOpenPullRequests could not be established. Nothing is published on a ' +
      'guessed policy.'
    )
  }

  /**
   * The tests gate, and the whole reason it is three cases rather than two.
   *
   * `tests_passed` is nullable and **null is not false**. The column carries null for a
   * run recorded before the gate existed and for a run whose patch could not be
   * extracted — both of which said nothing at all about tests. Refusing on the absence of
   * evidence and refusing on evidence are different acts, and reporting them with the
   * same sentence is the collapse principle 6 exists to forbid: one of them is fixed by
   * re-running, and the other is fixed by fixing the code.
   *
   * All three refuse. That is not the part worth getting right — a publisher that
   * published on null would be trusting a silence. What is worth getting right is that a
   * person reading the timeline can tell which silence they are looking at.
   */
  if (input.tests.passed === undefined) {
    return (
      'this run recorded no test result at all — not a failure, an absence. Both test ' +
      'columns are null, which is what a run predating the tests gate looks like and what ' +
      'a run whose patch could not be extracted looks like. There is no evidence to ' +
      'publish on, so nothing is published; re-running the worker produces some.'
    )
  }
  if (input.tests.run === false) {
    return (
      "the project's suite never executed against this tree, so nothing showed the patch " +
      'works. That is a broken gate rather than a red one — check the run\'s tests note ' +
      'for why the command did not start.'
    )
  }
  if (!input.tests.passed) {
    return "the project's suite failed on this tree"
  }

  return undefined
}

/**
 * What the pull request is called.
 *
 * One commit lends its subject, which is the agent's own words and the best summary that
 * exists. More than one gets a manufactured line instead of the first subject, because
 * "Fix the retry loop" on a branch that also rewrote the scheduler is a title that
 * misleads exactly the person it is meant to inform.
 *
 * Agent-authored either way, so it is bounded and stripped of control characters. Not
 * because it reaches a shell — nothing here does — but because a subject containing a
 * newline turns into a `gh` argument that is two lines, and a title of 4000 characters is
 * rejected by the API after the branch has already been pushed.
 */
function titleFor(subjects: string[], workerName: string): string {
  const one = subjects.length === 1 ? clean(subjects[0] ?? '') : ''
  if (one) return one.slice(0, 120)
  return `${clean(workerName).slice(0, 60) || 'ogun'}: ${subjects.length} commit(s)`
}

/**
 * What the pull request says, and the one place agent prose is embedded in something
 * GitHub interprets.
 *
 * The commit messages go inside a code fence, and that is a real guard rather than
 * formatting. A pull request body is scanned for closing keywords — `Closes #12` in the
 * body closes issue 12 when the branch merges — and for `@mentions`, which notify people.
 * An agent writing either is not even malicious; "Fixes #14" is the most natural sentence
 * in the world for a bug-fix commit, and it should not silently close a ticket nobody
 * connected to this work. GitHub does not process either inside a fence.
 *
 * The fence is sized to the content, so a commit message that itself contains ``` cannot
 * end it early and escape into interpreted markdown.
 *
 * This does not cover the commit messages *themselves*, which GitHub also scans on merge
 * and which nothing here can rewrite without destroying the artefact. That is a real
 * remaining gap and it is recorded in ADR-0009 rather than hidden here.
 */
/**
 * `https://github.com/<repo>/pull/<n>` — constructed, not carried.
 *
 * The emission knows the pull request's url and could have stored it, and deliberately
 * does not: a stored url is a second copy of something GitHub already decides, and this
 * one is a pure function of two values the row holds anyway. The same argument `runs.ts`
 * makes for building a Linear issue's url out of its workspace key and identifier.
 */
function pullRequestUrl(slug: string, number: number): string {
  /**
   * `owner/name`, which is **not** `publishPatch`'s `repo`. That one is a path on this
   * host, and the two sit one scope apart under the same word — this parameter is named
   * `slug` because the first version of this function took the wrong one and produced
   * `https://github.com//tmp/ogun-publish-xxxx/repo/pull/42`.
   */
  return `https://github.com/${slug}/pull/${number}`
}

/**
 * What a reviewer reads on the pull request when Ogun has answered them.
 *
 * Deliberately not `bodyFor`. That one introduces a pull request to somebody who has not
 * seen it — it says what the branch is, what the base was, what the worker is for. A
 * person reading this already has all of that on screen; what they do not have is what
 * changed since they asked, which is the only thing here.
 *
 * It names the commit the revision started from, because that is the fact that settles
 * the question a reviewer actually has — whether this answers the review they wrote or
 * one written against some other state of the branch.
 */
function revisionComment(input: {
  workerName: string
  runId: string
  from: string
  commits: number
  log: string
}): string {
  const n = input.commits
  return [
    `Revised by \`${input.workerName}\` — ${n} commit${n === 1 ? '' : 's'} on top of ` +
      `\`${input.from.slice(0, 12)}\`, the commit the review was written against.`,
    '',
    '<details><summary>What changed</summary>',
    '',
    '```',
    input.log.trim(),
    '```',
    '',
    '</details>',
    '',
    `<sub>run ${input.runId}</sub>`,
  ].join('\n')
}

function bodyFor(input: {
  workerName: string
  runId: string
  baseSha: string
  branch: string
  commits: number
  log: string
  /**
   * Present only for a `bootstrap: project-image` run, and it changes two things.
   *
   * The standing line — "the project's suite passed on this tree" — is not what happened
   * here and saying it would be the more misleading of the two available lies: the suite
   * passed *inside an image this patch also proposes*, which is a stronger claim about the
   * patch and a weaker one about the repository, and a reviewer has to be told which.
   *
   * And there is a step after the merge. Nothing in Ogun builds a project image (§4.6 is
   * explicit that images are built at project-add time and never at 2am), so a merged
   * Dockerfile with no `ogun image build` behind it leaves the *next* modifier failing on
   * an image docker cannot find — an error about a thing nobody built, arriving days later
   * on somebody who never saw this run. The pull request is where whoever merges it is
   * standing, so the instruction goes here.
   */
  bootstrap?: { image: string; command: string; buildSeconds: number; suiteSeconds: number }
}): string {
  const text = clean(input.log, { newlines: true }).slice(0, 50_000)
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(text) + 1))
  return [
    `Opened by the ogun modifier worker \`${clean(input.workerName).slice(0, 60)}\`.`,
    '',
    `- run \`${input.runId}\``,
    `- base \`${input.baseSha.slice(0, 12)}\` on \`${input.branch}\``,
    input.bootstrap
      ? `- ${input.commits} commit(s); \`${clean(input.bootstrap.command).slice(0, 200)}\` ` +
        `passed in ${input.bootstrap.suiteSeconds}s inside the image this patch builds ` +
        `(${input.bootstrap.buildSeconds}s to build), on \`--network none\``
      : `- ${input.commits} commit(s); the project's suite passed on this tree`,
    '',
    'Nobody has read this. It is a draft because an agent wrote it and the only thing',
    "that has looked at it is the project's own test suite.",
    '',
    ...(input.bootstrap
      ? [
          '**After merging this, build the image.** Nothing does it for you, on purpose:',
          'images are built when a project is added, never during a run, so that a night',
          'does not fail on a bad network. Until somebody runs it, every modifier job for',
          'this project fails on an image docker cannot find.',
          '',
          '```',
          `git pull && ogun image build . && ogun project sync .`,
          '```',
          '',
          `The image the gate built (\`${clean(input.bootstrap.image).slice(0, 200)}\`) was`,
          'deleted with the run — it was built from an unmerged branch, and an image nobody',
          'has reviewed must not become the one the next patch is verified in.',
          '',
        ]
      : []),
    'What the agent said it did, verbatim:',
    '',
    fence,
    text.trim(),
    fence,
    '',
  ].join('\n')
}

const longestBacktickRun = (text: string): number =>
  Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length))

/**
 * Control characters out of anything an agent wrote before it becomes an argument or a
 * document. ANSI escapes in particular: a runtime's output reaches a commit message more
 * often than you would think, and a terminal is one of the things that renders a PR body.
 */
function clean(raw: string, opts: { newlines?: boolean } = {}): string {
  const controls = opts.newlines
    ? /[\u0000-\u0009\u000b-\u001f\u007f]/g
    : /[\u0000-\u001f\u007f]/g
  return opts.newlines
    ? raw.replace(controls, '')
    : raw.replace(controls, ' ').replace(/\s+/g, ' ').trim()
}

/**
 * Git run against the *project's* repository rather than against a workspace.
 *
 * Same hardening arguments as `gitIn` — this repository has been written to by merged
 * agent patches and by every previous publish — but **not** `GIT_ENV`. That is the
 * difference that matters and the reason this is not just `gitIn`: `GIT_ENV` points
 * `GIT_CONFIG_GLOBAL` at `/dev/null`, and the host's global config is where
 * `gh auth setup-git` writes the credential helper. Blanking it here would break
 * authentication for the one command whose entire job is to authenticate.
 *
 * `GIT_TERMINAL_PROMPT=0` for the same reason it is in `GIT_ENV`, and it matters more
 * here: a push with no usable credential must fail in a second, not sit on a hidden
 * prompt holding a nightly run open until morning.
 */
async function hostGit(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return run('git', [...GIT_HARDENING, '-C', cwd, ...args], {
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
}

const GH_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  // gh prints an update banner on stderr and will happily prompt on a tty. Neither is
  // wanted from a process nobody is watching.
  GH_NO_UPDATE_NOTIFIER: '1',
  GH_PROMPT_DISABLED: '1',
}

/**
 * The only implementation of `PublishRemote` today: the host's `git` and `gh`, using
 * whatever credential the person who set this machine up already has.
 *
 * Right for exactly the situation Ogun is in — a runner that is your own machine, a `gh`
 * you already authenticated for your own work, and no second secret to store, rotate, or
 * leak. Wrong the moment the runner is somewhere else, which is the condition ADR-0009
 * records for the second implementation.
 */
export function githubCli(): PublishRemote {
  return {
    async countOpenPullRequests({ repo, branchPrefix }) {
      const { stdout } = await run(
        'gh',
        ['pr', 'list', '--state', 'open', '--limit', '100', '--json', 'headRefName'],
        { cwd: repo, env: GH_ENV, maxBuffer: 4 * 1024 * 1024 },
      )
      const rows = JSON.parse(stdout) as Array<{ headRefName?: string }>
      // Counted by branch prefix, not by author — see BRANCH_PREFIX. The 100 ceiling is
      // fine for a cap that is meant to be a single digit; a project already past it is
      // over any cap worth setting.
      return rows.filter((r) => (r.headRefName ?? '').startsWith(branchPrefix)).length
    },

    async publish({ repo, from, branch, base, title, body }) {
      /**
       * Fully qualified on both sides. `HEAD:refs/heads/x` cannot be resolved as anything
       * other than a branch called `x`, where a bare `HEAD:x` would consult the remote's
       * refs and could land somewhere else entirely.
       *
       * Pushed from the scratch worktree, so what goes up is the applied patch and not
       * whatever the project's checkout happens to have open. No `--force`: a branch that
       * already exists means a run id collided or a publish is being retried over
       * something, and both deserve a failure rather than an overwrite.
       */
      await hostGit(from, ['push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`])

      /**
       * Through a file rather than an argument. Commit messages are unbounded, an argv
       * over ARG_MAX fails with an errno instead of with anything readable, and the body
       * is the one input here that is entirely agent-written.
       *
       * Not inside the worktree: `git worktree add` makes `.git` a file rather than a
       * directory, so there is no ignored place to put it there, and a stray file in the
       * tree would be picked up by anything that looks at status.
       */
      const staging = await mkdtemp(join(tmpdir(), 'ogun-pr-'))
      try {
        const bodyFile = join(staging, 'body.md')
        await writeFile(bodyFile, body, { mode: 0o600 })

        const { stdout } = await run(
          'gh',
          [
            'pr',
            'create',
            '--draft',
            '--base',
            base,
            '--head',
            branch,
            '--title',
            title,
            '--body-file',
            bodyFile,
          ],
          { cwd: repo, env: GH_ENV },
        )
        // gh prints the URL last, after whatever else it felt like saying.
        const url = stdout
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.startsWith('http'))
          .pop()
        if (!url) {
          throw new Error(`gh pr create printed no pull request url: ${stdout.slice(-400)}`)
        }
        return { url }
      } finally {
        await rm(staging, { recursive: true, force: true }).catch(() => undefined)
      }
    },

    async revise({ from, branch, expect }) {
      /**
       * `--force-with-lease=<ref>:<sha>` rather than `--force-with-lease` on its own.
       *
       * The bare form compares against *this* repository's remote-tracking ref, which is
       * whatever the last fetch left behind — so a stale tracking ref makes it pass when
       * the remote has moved, which is the exact case it exists to catch. Naming the sha
       * explicitly means the comparison is against the commit the review was written
       * against, and nothing local can weaken it.
       *
       * Fully qualified on the destination for the reason `publish` gives: `HEAD:branch`
       * would consult the remote's refs and could resolve somewhere other than a branch.
       */
      await hostGit(from, [
        'push',
        '--quiet',
        `--force-with-lease=refs/heads/${branch}:${expect}`,
        'origin',
        `HEAD:refs/heads/${branch}`,
      ])
    },
    async unlabel({ repo, number, label }) {
      // The same guard `comment` makes, for the same reason: a number out of a database
      // row reaching argv as `-5` is an option rather than a pull request.
      if (!Number.isSafeInteger(number) || number <= 0) {
        throw new Error(`refusing to edit "${number}", which is not a pull request number`)
      }
      /**
       * `--remove-label=<value>` rather than two argv elements, because a label is a
       * string somebody else chose. As a separate element, a label named `--add-label`
       * is read by `gh` as an option; joined with `=` there is nowhere for it to be one.
       * `--` does not help here and is worse than nothing: it would be taken as the
       * flag's *value*.
       */
      await run('gh', ['pr', 'edit', String(number), `--remove-label=${label}`], {
        cwd: repo,
        env: GH_ENV,
      })
    },
    async comment({ repo, number, body }) {
      /**
       * The number is proved to be a number before it is argv, for the reason `branchFor`
       * gives at length about branch names: nothing here goes near a shell, so quoting is
       * already a dead attack, and argument injection is not. `gh pr comment -5` is an
       * option and not a pull request, and `--` is not something `gh` promises to honour
       * in front of a positional — so the guard is on the value rather than on the
       * punctuation. A number that arrives from a job payload or from a database row has
       * been round-tripped through things this file did not establish.
       */
      if (!Number.isSafeInteger(number) || number <= 0) {
        throw new Error(`refusing to comment on "${number}", which is not a pull request number`)
      }

      /**
       * Through a file for the same two reasons `publish` writes the pull request body to
       * one: a comment is unbounded prose, and an argv over ARG_MAX fails with an errno
       * rather than with anything a person can read. Outside any worktree, mode 0600, and
       * removed whatever happens.
       */
      const staging = await mkdtemp(join(tmpdir(), 'ogun-comment-'))
      try {
        const bodyFile = join(staging, 'body.md')
        await writeFile(bodyFile, body, { mode: 0o600 })

        /**
         * Nothing is read back out of this. `publish` parses `gh`'s stdout because the
         * pull request's url exists nowhere else; a comment's url is of no use to anybody
         * here, so the only thing worth knowing is whether `gh` succeeded — which a
         * non-zero exit already says. The rejection is left to propagate for the same
         * reason the push's is: the caller is the thing that knows whether a comment that
         * did not arrive is worth failing a run over, and a swallowed failure here would
         * read as a comment that was posted.
         */
        await run('gh', ['pr', 'comment', String(number), '--body-file', bodyFile], {
          cwd: repo,
          env: GH_ENV,
        })
      } finally {
        await rm(staging, { recursive: true, force: true }).catch(() => undefined)
      }
    },
  }
}
