import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { GateResult, PinnedPolicies, RunOutcome } from '@ogun/core'
import { RECEIPT_MARKER } from '@ogun/core'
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
 * **The draft is opened before the whole gate has finished, and stays a draft until it
 * has.** That is the one ordering in this file a reader is likely to arrive with the wrong
 * model of, because it used to be the other way round. The tests lens is still a gate —
 * nothing that does not build is pushed — but the review of the diff runs *after* this
 * module has opened the pull request, a refused review sends the work round again on the
 * same branch (`alreadyPublished`), and `markReady` is what finally says the thing is
 * ready to read. Publishing a draft is not a claim that the work is done; it is the work
 * being visible while it is argued about. See `publishIfReady` in `pipeline.ts` for why
 * that distinction is what keeps "report before you publish" intact.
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
 * ### The `ogun/` prefix, and why there is no longer one
 *
 * Every branch this module made used to be `ogun/<worker>/<run id>`, and the prefix was
 * load-bearing twice: it was how the pull request cap recognised Ogun's own pull
 * requests, and it made "never push to the default branch" true by construction, because
 * a ref under `ogun/` is not `main`.
 *
 * Both of those were weaker than they looked. The cap's reasoning was right about what it
 * rejected — author is the fact that *moves*, since the three planned credential
 * implementations authenticate as three different identities (a personal `gh` login, a
 * GitHub App installation, a proxy), so a cap counting by author would start counting
 * nothing the first time that changed — and wrong about what it chose. `git push origin
 * HEAD:ogun/wip` costs a person nothing, and then the cap counts their branch and refuses
 * to publish Ogun's work on account of somebody else's. The revision filter had the same
 * hole pointing the other way: a pull request on a branch called `ogun/looks-real`, a
 * label, and Ogun would force-push over it.
 *
 * The answer both of them needed is the record. `changes.branch` is written by the
 * publisher after a push succeeds (ADR-0005) and by nothing else, so it is a fact about
 * what Ogun *did* — no credential change moves it and no stranger can forge it. Once the
 * cap and the filter read that, the prefix had no job left, and a marker that is not
 * evidence is just noise in a branch list. So branches are now named after the work:
 * `hei-35-share-a-document-by-email`, not `ogun/implement/3f2a9c1d`.
 *
 * **"Never push to the default branch" is now a comparison rather than a shape.** It was
 * already written that way — `branch === input.defaultBranch` — because the prefix left
 * one case uncovered (a project whose default branch is itself under `ogun/`). Removing
 * the prefix widens the case the comparison has to catch rather than changing the check,
 * and it is strictly more correct than the construction it replaced: a commit subject
 * that slugifies to `main` is refused by name instead of being impossible by accident.
 *
 * **The run id went with it**, and that one needed a replacement rather than an argument:
 * it was what stopped a second run on the same work minting a branch that already exists.
 * See `collision` below, which answers it with the record too.
 */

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
  /**
   * `headSha` is the commit that was put on the branch, and it is here because the
   * control plane has to record it: `changes.head_sha` is what makes a later re-run able
   * to prove the branch is still exactly where Ogun left it (see `collisionVerdict`).
   * Taken from the scratch worktree's HEAD after `git am`, which is the thing that was
   * pushed, rather than re-read from the remote afterwards — a value read back could
   * already include somebody else's commit.
   */
  pr?: { branch: string; url: string; headSha: string }
  /** Always set when `pr` is absent. Written to be read by a person, on the run timeline. */
  refused?: string
  /**
   * Something that went wrong *after* the work landed, and so is not a refusal.
   *
   * Four cases today, and they are the same shape: a revision whose label could not be
   * removed, a re-run that updated a branch rather than opening a second pull request, a
   * publish whose review could not be posted on the pull request it approved, and a draft
   * that passed its review and could not be marked ready (`markReady`). In each one the
   * commits are on the branch and the run succeeded — but a person looking at that pull
   * request sees something that is not the whole truth: a label saying work is pending, a
   * draft saying nobody has read it, or a missing review that was the one thing saying
   * what had been checked. Here is the only place any of that can be explained. A third
   * state, because flattening it into either of the two above would report landed work as
   * a failure or lose the sentence entirely.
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
 * request on it, say something on a pull request that is already there, and take the draft
 * flag off one the gate has finished with.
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
   * The head branch of every pull request open on this repository right now.
   *
   * Read live and written down nowhere (ADR-0004) — merging or closing one has to make
   * room in the cap immediately, and a mirrored count would be the copy that is wrong.
   *
   * **Branches rather than a count, which is the whole shape of this change.** This used
   * to be `countOpenPullRequests({ repo, branchPrefix })`: the filtering happened here,
   * against a prefix, and a number came back. But deciding which of these are Ogun's is a
   * question about `changes.branch`, which lives in a database this process cannot open
   * (§3) — so the only thing that can both filter and count is `publishPatch`, with the
   * names in hand. A seam that returned a number would force the decision to be made by
   * whichever side could not make it correctly.
   *
   * Every open branch, unfiltered, including `main`-targeting human ones. Filtering here
   * would be this method having an opinion about ownership, which is the opinion that was
   * wrong before.
   */
  openPullRequestBranches(input: { repo: string }): Promise<string[]>
  /**
   * The commit `branch` points at on the remote right now, or `undefined` when the remote
   * has no such branch.
   *
   * On this seam because it reads the remote, which for a private repository needs the
   * credential this type is the only holder of. It exists because branch names stopped
   * being unique when the run id came off them: `publish` refuses a branch that already
   * exists, and a refusal reading "branch already exists" for a re-run of the same job is
   * a message about git rather than about what happened.
   *
   * Asked of *branches*, not of pull requests — `openPullRequestBranches` cannot answer
   * it. A branch can exist with no pull request at all (a closed one, a push that was
   * never opened), and that branch is still in the way of a push.
   */
  headOf(input: { repo: string; branch: string }): Promise<string | undefined>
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
  /**
   * Take the draft flag off a pull request this publisher opened.
   *
   * The one write on this seam that is a *claim* rather than an artefact. Everything else
   * here puts something where a person can see it; this says "the gate has finished with
   * this and it is yours to read", which is why it is the last thing to happen in a run
   * and the only thing that waits for the control plane's recorded outcome (`markReady`).
   *
   * Separate from `publish` rather than a second argument to it, for the reason `revise`
   * is separate: the two run at different times and on different evidence. `publish` runs
   * in the middle of a round on the strength of a green suite; this runs after the report,
   * on the strength of an outcome this process did not decide. A `draft: boolean` on
   * `publish` would put both behind one call and the choice would get made from whatever
   * was in scope.
   *
   * There is no un-ready. `gh pr ready --undo` exists and nothing here calls it: a draft
   * that was marked ready has been read by then, and a runner that could put a pull
   * request back into draft could undo a person's own decision about somebody's work.
   */
  ready(input: {
    /** The project's checkout on this host. How the remote and its credential are found. */
    repo: string
    /** The pull request's number on that repository. */
    number: number
  }): Promise<void>
  /**
   * Say something on a pull request that already exists.
   *
   * On this seam rather than at a call site because commenting is a write to GitHub, and
   * a write to GitHub needs the credential this type is the only holder of. A caller that
   * reached for `gh pr comment` where it stood would be the "ambient `gh` at every call
   * site" ADR-0009 rejected — undiscoverable, and one more thing to unpick the day the
   * installation token arrives. Seven methods, still one credential path.
   *
   * **Two callers now, and they are the same shape.** A revision, after its commits are
   * on the branch (§4.13); and an ordinary publish, after the draft pull request exists,
   * carrying the verify gate's review of the diff. Both comment because they have a pull
   * request of Ogun's to comment on and something about it a reader cannot otherwise see
   * — which is the condition this method's old "one caller" note was really stating. A
   * decline and a gate-refused patch still comment on nothing, for the reason they always
   * did: there is no pull request of ours there. Posting on somebody's pull request stays
   * a side effect a caller decides to want.
   */
  comment(input: {
    /** The project's checkout on this host. How the remote and its credential are found. */
    repo: string
    /** The pull request's number on that repository. */
    number: number
    /**
     * Markdown, posted as written. Nothing here fences it, and a comment is interpreted
     * exactly as a pull request body is — so a caller passing agent prose owns the
     * `Closes #12` and `@mention` problem `bodyFor` solves for the body. There is agent
     * prose on this path now: a review's finding titles and the reviewer's own note were
     * written inside the sandbox, and `reviewComment` fences them for exactly the reason
     * `bodyFor` fences a commit message.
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
 *
 * **Both layers got stricter when the prefix went, not looser.** The name is now built
 * out of a ticket key and a commit subject — one carried from a tracker through a
 * database column, the other written by an agent, which is the case the paragraph above
 * called "one feature away". This is that feature, and it arrives with the guard already
 * in place and already tested against `--upload-pack=touch <canary>` committed as a
 * subject.
 */

/**
 * How long a branch name may be. It was 40 while the name was one *component* of
 * `ogun/<worker>/<run>`; it bounds the whole name now, so it is wider.
 *
 * 60 rather than 40 because 40 truncates real examples:
 * `pin-the-sidebar-so-main-scrolls-on-its-own` is 41 characters, and a name cut off
 * mid-word is worse than a long one — the point of naming a branch after the work is that
 * somebody can read it. `hei-35-share-a-document-by-email` is 32 and fits either way.
 */
const MAX_NAME = 60

/**
 * The only branch names this module is allowed to emit, checked after they are built.
 *
 * One path component, with no `/` permitted at all. The old shape had two separators
 * because the name carried a worker and a run id; without them, allowing a slash would
 * only let a slugified subject build a nested ref — `refs/heads/a/b` where `a` may
 * already exist as a branch, which git refuses with a message about a lock file. A single
 * component cannot collide with its own parent.
 */
const BRANCH_SHAPE = /^[a-z0-9][a-z0-9._-]*$/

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
    .slice(0, MAX_NAME)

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
 * The branch, named after the work: `hei-35-share-a-document-by-email`.
 *
 * **The ticket first, because that is what somebody searches for**, then a few words of
 * what was done. The old name was `ogun/implement/cdba0f87811b`, which said two things
 * and neither was wanted: which modifier ran, which is on the pull request, and a run id,
 * which is in the database. A branch name is read in a branch list, in a pull request
 * title and in `git log --all`, and in all three the question is "what is this".
 *
 * The blurb is the agent's own first commit subject — the one string in the whole publish
 * that already says what the branch is *for*, and the same string `titleFor` gives the
 * pull request, so the two agree without either being derived from the other.
 *
 * **Both parts are untrusted and neither is special-cased.** They are joined and then put
 * through `slug` once, so there is a single place where a hostile string can become a ref
 * and a single allowlist guarding it — a ticket that arrived from a tracker through a
 * database column, and a subject an agent wrote inside a sandbox, get identical
 * treatment. Rejected: slugging each part and joining the results, which is the same
 * answer for every input anybody has tried and two places to keep in step.
 *
 * Falls back to the worker name, then to `modifier`. Both rungs are reachable rather than
 * defensive: a run with no ticket and a subject of pure punctuation leaves nothing, and so
 * does a worker whose entire name is punctuation. A silly name is not a reason to strand a
 * patch that has already passed every gate, so neither throws.
 *
 * **Deliberately not unique**, which is the one thing that changed from the shape this
 * replaced. A run id at the end would disambiguate, and it is what the old name used —
 * but two runs of one job *should* want one branch, and `collisionVerdict` answers that
 * with the record instead: Ogun knows whether a branch is its own, so it updates the one
 * it already published rather than minting `…-cdba0f87` beside it.
 */
export function branchFor(input: {
  /** `HEI-35`, or `owner/repo#42`. Absent on a run that answers to no ticket. */
  ticket?: string
  /** The first commit's subject. Absent when there is none to read. */
  subject?: string
  workerName: string
}): string {
  const about = [input.ticket, input.subject].filter((p) => p && p.trim() !== '').join(' ')
  const branch = slug(about) || slug(input.workerName) || 'modifier'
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
  /**
   * The model and runtime that wrote these commits, for the pull request body.
   *
   * Carried rather than resolved here: `resolveModel` lives in the runner's runtimes
   * module and answers for *this* process's environment, which is the right answer only
   * because the process that ran the agent is the one publishing. Passing it keeps that
   * coincidence from becoming a dependency the day publishing moves.
   */
  model?: string
  runtime?: string
  /** What the pull request targets, and what must never be pushed to. */
  defaultBranch: string
  /**
   * `HEI-35` — what the branch is named after, in front of the commit subject. Absent on
   * a scheduled or manually triggered run, which answers to no ticket.
   */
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
  /**
   * That the pull request's commits were replayed onto its base before this run started,
   * when they were — the runner brings a stale branch up to date first (see the revision
   * block in `pipeline.ts`).
   *
   * Here for one reason: without it the comment below states something false. It says the
   * new commits sit "on top of `<headSha>`, the commit the review was written against",
   * which is the fact that settles whether a revision answers the review somebody wrote —
   * and after a replay that commit is not on the branch at all. A reviewer comparing that
   * sentence with `git log` would find no such commit and have no way to tell a rebase
   * from a run that pushed over the wrong thing.
   *
   * A separate field rather than another key on `changeRequest`, which is the job's own
   * record of the pull request as the control plane sent it. This is something the runner
   * did afterwards.
   */
  rebasedOnto?: { branch: string; sha: string; onto: string; behind: number }
  /** The commit the workspace was pinned to and the patch was made against. */
  baseSha: string
  /** Path to the `git format-patch` mbox `extractPatch` wrote. */
  patchRef: string
  /**
   * The outcome **the control plane recorded**, not the one the runner proposed. The two
   * differ exactly when a gate failed, and that difference is the whole reason this is a
   * parameter rather than something read off the report.
   *
   * `'unreported'` is the draft publish, which happens mid-run and therefore before the
   * run has an outcome at all. It is not a fourth kind of permission and it does not skip
   * a gate: it says that the gate this publish answers to is the one that has already run
   * — the project's own suite, checked two paragraphs down in `refuseBefore` exactly as it
   * is for every other caller — rather than a verdict the control plane has written down.
   * What `'unreported'` cannot do is anything that claims the work is finished; that is
   * `markReady`, and it takes a recorded outcome or it does nothing.
   *
   * A value on this field rather than an optional one, because "the caller forgot to pass
   * the outcome" and "there is deliberately no outcome yet" must not arrive wearing the
   * same `undefined` — this is the gate that decides whether a pull request exists, and an
   * absent parameter defaulting into the permissive branch is the one mistake in this file
   * nothing downstream would catch.
   */
  outcome: RunOutcome | 'unreported'
  /**
   * What an earlier round of *this run* already pushed, when one did.
   *
   * The second round of a modifier is a revision of a pull request Ogun opened minutes
   * ago, and it must land on that pull request rather than beside it. Absent on every
   * first publish; present, it decides two things that would otherwise be derived and
   * could therefore be derived differently:
   *
   *  - **the branch**, taken from here rather than from `branchFor`. The name is built out
   *    of the first commit's subject and the subject does not change between rounds, so
   *    recomputing it gives the same answer today — and "gives the same answer today" is
   *    exactly the kind of guarantee that a later change to `branchFor` or to how an agent
   *    is told to commit would quietly withdraw, leaving a second pull request where the
   *    bug is invisible until somebody counts them.
   *  - **the lease**, `--force-with-lease=<branch>:<headSha>`, against the commit this run
   *    left on the branch. So a person who pushed to the draft while the review round was
   *    running has their work refused rather than discarded, on git's atomic check and not
   *    on this process's memory of what it did.
   *
   * Held in the run's own memory rather than read back from `changes.branch`, because the
   * row has no branch yet: the record is written after the report (ADR-0009) and the
   * report is after the last round. Which makes this the better evidence in any case —
   * `priorPublish` answers "did some run of this job publish here", and this answers "I
   * pushed this, to this commit, four minutes ago".
   */
  alreadyPublished?: { branch: string; headSha: string; prUrl: string }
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
  /**
   * What the gate's agent lens said about this diff, when a worker asked for one — the
   * gate result itself, as `review.ts` produced it.
   *
   * Absent is the ordinary case and must stay silent: most workers declare no `review`
   * expectation, and a comment reading "no review was configured" on every pull request is
   * noise that teaches people to stop reading the ones that say something.
   *
   * **Handed over whole rather than reshaped**, which is the smallest honest way to carry
   * it. The three facts the comment needs — a verdict exists, it was yes, and what it said
   * — are already on a `GateResult` and are already the only record of this review that
   * survives the container: the reviewer's findings document is written inside the sandbox
   * and dies with it, and `detail` is what the runner carries out. A bespoke
   * `{ findings, severities }` struct here would be a second definition of "what the
   * review said", able to disagree with the one the ledger has, and it would have to be
   * rebuilt from prose that has already been flattened into a sentence.
   *
   * This publisher reads `ran`, `passed` and `detail` and never `name`: which gate is the
   * review one is the caller's question, and keeping lens names out of this file is the
   * same argument `changes.testsRun` makes for keeping them out of the control plane — a
   * renamed lens should break at one site, loudly, rather than quietly stop reporting.
   */
  review?: GateResult
  /**
   * Whether a review of this diff is coming, which only the caller knows: it is a worker's
   * own `verify.expectations`, and this file is kept out of the business of recognising a
   * lens by name for the reason `changes.testsRun` gives. It reaches `bodyFor` and nothing
   * else — see there for which sentence it changes and why that sentence is written as
   * history rather than as status.
   *
   * The pair with `review` above, at the two ends of one round: this is what the draft's
   * body promises, that is what the comment delivers once the lens has run.
   */
  awaitingReview?: boolean
  remote: PublishRemote
  /**
   * Of these branches, which ones has this project recorded publishing? The control-plane
   * half of the cap — `ControlPlane.recordedBranches` in practice.
   *
   * **Not on `PublishRemote`**, deliberately. That type is documented as "the one thing in
   * the publisher that holds a credential", and this holds none: it is a call to Ogun's own
   * control plane, over the same channel the run's report goes on. Folding it in would
   * make the credential seam two unrelated things and would mean the day an installation
   * token arrives, whoever writes that implementation has to reimplement a database
   * lookup they have no business knowing about.
   *
   * Required rather than optional, so that every caller — including a future retry path —
   * has to decide what it knows. An optional one defaults to "ask nobody", which silently
   * reverts the cap to counting by prefix.
   *
   * `undefined` is the answer when the control plane could not be asked. See the cap below
   * for what that does, and why it is not the same as an empty list.
   */
  recordedBranches(branches: string[]): Promise<string[] | undefined>
  /**
   * What this run's **job** already published to `branch`, if anything — the other
   * control-plane fact, and the one that makes a re-run safe.
   *
   * Job-scoped where `recordedBranches` is project-scoped, and the difference is the
   * whole point. "Some run of this project published this branch" is the cap's question;
   * "the job I am a re-run of published this branch, and left it at this commit" is the
   * only thing that licenses a force-push. A project-scoped answer would let one worker
   * overwrite another's branch because both happened to pick the same subject.
   *
   * On this input rather than on `PublishRemote` for the reason `recordedBranches` is:
   * it holds no credential and reaches Ogun's own control plane.
   */
  priorPublish(branch: string): Promise<PriorPublish>
}): Promise<Publication> {
  const gate = refuseBefore(input)
  if (gate) return { refused: gate }
  // Narrowed by `refuseBefore`, which returns a reason when it is absent.
  const policies = input.policies!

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

    // `--reverse` on both, so the pull request reads in the order the agent worked rather
    // than backwards, which is how `git log` would give it.
    const range = `${input.baseSha}..HEAD`
    const log = (await gitIn(worktree, ['log', '--reverse', '--format=%s%n%b%n', range])).stdout
    const subjects = (await gitIn(worktree, ['log', '--reverse', '--format=%s', range])).stdout
      .split('\n')
      .filter(Boolean)

    /**
     * A revision pushes to the branch the pull request already has; everything else is
     * named after the work. `branchFor` is not consulted in the revision case, because a
     * new name is exactly what must not happen — a fresh branch is a fresh pull request,
     * which is the bug.
     *
     * **Minted here rather than at the top of the function**, which is where it used to
     * be, because the name now carries the first commit's subject and the subjects do not
     * exist until `git am` has run. The cost is that a refusal below happens after local
     * work that is then thrown away — which the cap already accepted, for the reason given
     * there, and which buys a branch name a person can read.
     *
     * A later round of a run that has already opened a draft is the third case and reads
     * the same way as the first: the branch is a fact, not a derivation. `branchFor` would
     * almost certainly agree with it — see `alreadyPublished` for why "almost certainly" is
     * not good enough when the failure is a second pull request nobody notices.
     */
    const branch =
      input.changeRequest?.branch ??
      input.alreadyPublished?.branch ??
      branchFor({
        ...(input.ticket ? { ticket: input.ticket } : {}),
        subject: subjects[0],
        workerName: input.workerName,
      })

    /**
     * `directPush: false` is the rule that Ogun proposes rather than pushes, and this is
     * the check that makes it true.
     *
     * It used to be a guard against a narrow case, because the `ogun/` prefix made a
     * collision with the default branch impossible except for the one project whose
     * default branch was itself under `ogun/`. Without the prefix the case is ordinary: a
     * repository whose default branch is `main` and a commit subject of "Main" slugify to
     * the same ref. So the comparison does more work than it used to and is written
     * exactly as it was — against `input.defaultBranch` by name, which is strictly more
     * correct than a shape that happened to exclude it.
     *
     * The failure it prevents is the one §4.6 promises cannot happen: the branch this
     * publisher would push to is the branch the pull request would target, so without
     * this Ogun writes straight onto a project's default branch with no review.
     *
     * Written against the policy rather than against the name, so that if a direct-push
     * path is ever built it finds the gate already in the right shape. Which is the other
     * half of the honesty owed here: **there is no `directPush: true` path**. Nothing in
     * this file can write to a branch it did not construct, so a project setting the flag
     * gets the same draft pull request as a project that never heard of it. That is
     * recorded on the schema, where somebody writing the line will read it, and
     * `ogun project sync` says it out loud (`inertPolicies`) — a flag that silently does
     * nothing being the exact failure this file's neighbours were fixed for.
     */
    if (!policies.directPush && branch === input.defaultBranch) {
      return {
        refused:
          `refusing to publish onto "${branch}", which is this project's default branch, ` +
          'because policies.directPush is false',
      }
    }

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
          ...(input.rebasedOnto ? { rebasedOnto: input.rebasedOnto } : {}),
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
        pr: { branch, url: pullRequestUrl(slug, number), headSha: head },
        ...(labelWarning ? { warning: labelWarning } : {}),
      }
    }

    /**
     * Does this branch already exist, and if it does, is it ours?
     *
     * The question the run id used to answer by making it unreachable. See
     * `collisionVerdict` for the three answers and why each is the only safe one.
     */
    const collision = await collisionVerdict(input, branch)
    if (collision.act === 'refuse') {
      return { refused: `${collision.reason} The patch is kept at ${input.patchRef}.` }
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
     *
     * Skipped when revising, when updating a branch this job already published, and when
     * a later round pushes to the draft this run opened, because the cap counts pull
     * requests and none of those opens one — they all move a branch that is already open
     * and already counted. Counting the third would be the worst of them: a cap reached
     * mid-run would refuse to let a review finish improving work the same cap has already
     * admitted. Applying it to them
     * would be worse than redundant: a project at its cap would stop being able to *fix*
     * the pull requests that are holding the cap, which is the one action guaranteed to
     * bring the number down.
     */
    if (collision.act === 'push') {
      const counted = await countOurs(input)
      if (counted === undefined) {
        return {
          refused:
            'how many of this project\'s pull requests are open could not be established: ' +
            'the control plane did not answer, and the only record of which branches are ' +
            `Ogun's is there. The patch is kept at ${input.patchRef}; nothing is published ` +
            'on a guessed cap.',
        }
      }
      if (counted >= policies.maxOpenPullRequests) {
        return {
          refused:
            `${counted} ogun pull request(s) are already open and ` +
            `policies.maxOpenPullRequests is ${policies.maxOpenPullRequests}. Counted ` +
            'against the branches Ogun recorded publishing for this project. The patch ' +
            `is kept at ${input.patchRef}; merging or closing one of them makes room.`,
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
          ...(input.model ? { model: input.model } : {}),
          ...(input.runtime ? { runtime: input.runtime } : {}),
          runId: input.runId,
          baseSha: input.baseSha,
          branch,
          commits: subjects.length,
          log,
          ...(input.bootstrap ? { bootstrap: input.bootstrap } : {}),
          ...(input.awaitingReview ? { awaitingReview: true } : {}),
        }),
      })
      /**
       * And the review that let it through, on the pull request it let through — after
       * `publish` has returned and not before, because there is nothing to comment on
       * until GitHub has made it. The same ordering argument the revision path makes one
       * branch up, with the two writes the other way round: there the comment is a claim
       * about a push, so the push goes first; here the comment is a claim about a pull
       * request, so the pull request goes first.
       *
       * A failure cannot reach the caller, which is the whole reason this returns a string
       * instead of throwing. See `postReview`.
       */
      const reviewWarning = await postReview({
        repo: input.repo,
        remote: input.remote,
        url,
        ...(input.review ? { review: input.review } : {}),
      })
      return {
        pr: { branch, url, headSha: head },
        ...(reviewWarning ? { warning: reviewWarning } : {}),
      }
    }

    /**
     * Work that is already published, pushed again: either a re-run of a job whose branch
     * is still exactly where Ogun left it, or the round that is answering a review on the
     * draft this same run opened minutes ago. The branch is ours in both, so the new
     * commits replace the old ones on it.
     *
     * `revise` rather than `publish`, reused rather than reimplemented — it is the method
     * whose entire contract is "move a branch somebody else can see", and the lease it
     * builds (`--force-with-lease=<branch>:<expect>`) is the thing that makes the
     * overwrite atomic against the remote. `publish` deliberately refuses a branch that
     * already exists, which is the right behaviour for it and the wrong one here. This is
     * also the answer to "do not open a second pull request": a round that re-enters this
     * function with a draft behind it cannot reach `publish` at all, because the verdict
     * above sends it here.
     *
     * No comment is posted on either. A revision comments because somebody asked for the
     * change and is waiting on the thread; these two are Ogun doing its own job again, and
     * a thread that fills up with "pushed again" every time a review asks for one more
     * round is noise on a pull request a person has not read yet. The run timeline says it
     * instead — see `collision.warning`, which is set for the re-run and not for the
     * review round, because only one of the two is a surprise worth a sentence.
     */
    await input.remote.revise({
      repo: input.repo,
      from: worktree,
      branch,
      expect: collision.expect,
    })
    return {
      pr: { branch, url: collision.prUrl, headSha: head },
      ...(collision.warning ? { warning: collision.warning } : {}),
    }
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
 * How many pull requests of Ogun's are open on this repository right now — live against
 * GitHub, joined against what Ogun recorded publishing.
 *
 * Two reads and an intersection: the remote says what is open (only the credential can
 * ask), the control plane says which of those branches this project recorded (only the
 * database knows). Neither side can answer alone, which is why this is a function here
 * rather than a method on either seam.
 *
 * ### A branch with no record does not count, and that is the fail-*open* direction
 *
 * An open pull request that no `changes` row carries is not counted. Three things look
 * like that: somebody else's branch (the bug this change exists for — it used to be
 * counted whenever its name started with `ogun/`, and now it is never counted whatever it
 * is called), a pull request Ogun opened before `changes.branch` was being written, and
 * one whose row was lost.
 *
 * For the latter two, not counting them means the cap can be briefly exceeded — a project
 * at `maxOpenPullRequests: 3` with three such legacy pull requests open could open a
 * fourth. That is accepted on purpose, and it is the opposite choice from the revision
 * filter's, which refuses what it cannot prove (see `RequestProvenance`). The two differ
 * because the consequences differ: admitting an unproven branch for revision means
 * force-pushing over a stranger's work, while counting an unproven branch toward the cap
 * means refusing to publish work that passed every gate because a record is missing. The
 * cap is a throttle on an unattended modifier, not a boundary; a throttle that jams shut
 * is worse than one that is loose for a week.
 *
 * ### A control plane that did not answer establishes nothing, and nothing is published
 *
 * `undefined` from `recordedBranches` is not an empty answer and must not be read as one:
 * zero would switch the cap off entirely during an outage, which is the moment a runaway
 * is least likely to be noticed. There is also no longer a name-shaped rule to fall back
 * on — that was the `ogun/` prefix, and it is gone precisely because it counted the wrong
 * branches.
 *
 * So this returns `undefined` and the caller refuses, which is the same answer
 * `refuseBefore` already gives for a policy it could not read: the patch is still on disk,
 * the `changes` row still exists, and nothing is published on a guessed cap. Note this is
 * *not* the "a record is missing" case above — a record that is absent is evidence, and a
 * database that could not be reached is not.
 */
async function countOurs(input: {
  repo: string
  remote: PublishRemote
  recordedBranches(branches: string[]): Promise<string[] | undefined>
}): Promise<number | undefined> {
  const openBranches = await input.remote.openPullRequestBranches({ repo: input.repo })
  const recorded = await input.recordedBranches(openBranches)
  if (recorded === undefined) return undefined

  // `Set` on the answer rather than on the question: the control plane returns a subset
  // of what was asked about, so this both deduplicates and ignores anything it invented.
  const ours = new Set(recorded)
  return openBranches.filter((b) => ours.has(b)).length
}

/**
 * Put the gate's review on the pull request that was just opened, and return a sentence
 * when it is not there — never a rejection.
 *
 * ### Why this is reported at all
 *
 * The review the gate ran is the only thing besides the project's own suite that has read
 * this diff, and until now it reached `runs.detail` and nowhere else. The person who reads
 * the pull request is the person the review was for; a judgement nobody can see may as
 * well not have happened, which is the argument a decline's reason already won. The pull
 * request is where that reader is standing, so the review goes there — the same move
 * `bodyFor` makes for the after-merge image instruction.
 *
 * ### The three things that post nothing, and why each is right
 *
 * **No review at all** (`review` absent). Most workers declare no `review` expectation, so
 * this is the common case, and it is silent on purpose: "no review was configured" on
 * every pull request is a line that is true, useless and repeated, and a comment people
 * learn to skip is a comment that hides the next one that matters.
 *
 * **A reviewer that reached no verdict** (`ran === false`). No file, prose instead of JSON,
 * a connection lost mid-response — `reviewVerdict` refuses those as unjudged rather than
 * approved, and a comment built from one would report a review that did not happen. Such a
 * run does not normally get here at all, because an unjudged patch fails the gate and
 * `refuseBefore` declines to publish it; the guard is here because this function's first
 * sentence asserts the diff was read, and a guard is cheaper than a sentence that can
 * become false. Only an explicit `false` silences it, which is how `gateResultSchema`
 * documents an absent `ran`: a lens that did not say is read as having reached a verdict,
 * and inventing a second reading of that field here would be a second answer to "was this
 * patch reviewed".
 *
 * **A refusal** (`passed === false`). Also unreachable through `refuseBefore` — a failed
 * gate derives the run down to `changes-requested` — and guarded for the same reason.
 * Rejected: posting the refusal anyway with different wording, which would mean this file
 * publishing a pull request and arguing against it in the same breath. A patch the gate
 * refused should have no pull request, and if one ever appears the bug is upstream of the
 * comment.
 *
 * A **clean** review is not in that list, and deliberately. "The gate looked and found
 * nothing" is information — it is the entire argument behind the `clean` coverage outcome
 * — and it is one sentence, not a page. The reader's alternative is to guess from silence
 * whether a review ran, which is the thing that cannot be distinguished from the first
 * case above.
 *
 * ### A failure here cannot fail the publish
 *
 * By the time this runs the branch is pushed and the pull request is open, so a thrown
 * error would report work that landed as work that did not — `Publication.warning` exists
 * for exactly this, and the revision path's failed `unlabel` is the same shape for the
 * same reason. The sentence names where the review can be read instead, because that is
 * the remedy: it is on the run timeline and in `runs.detail` whatever GitHub did.
 */
async function postReview(input: {
  repo: string
  remote: PublishRemote
  /** The pull request `publish` just opened. The number is read back out of it. */
  url: string
  review?: GateResult
}): Promise<string | undefined> {
  const review = input.review
  if (!review || review.ran === false || !review.passed) return undefined
  const detail = review.detail?.trim()
  // A verdict with nothing written on it. There is no such gate in this build — every
  // branch of `reviewVerdict` sets a detail — and a comment with an empty fence under it
  // would say less than no comment at all.
  if (!detail) return undefined

  /**
   * The seam takes a number, so the number has to come from somewhere, and the url is
   * where it is: `publish` already promises one, and `gh pr create` prints nothing else
   * that identifies what it made.
   *
   * Derived here rather than returned by `publish`, which is the choice worth defending.
   * Widening that method to `{ url, number }` would put the parse inside `githubCli` —
   * where it needs a credential to exercise and where every future implementation has to
   * remember to do it — for a value that is a pure function of one it already returns.
   * This is `pullRequestUrl` run backwards, and it is testable with no token. Rejected
   * too: letting `comment` take a url, which would dissolve the positive-integer guard
   * that keeps `gh pr comment -5` from being read as an option.
   */
  const number = pullRequestNumber(input.url)
  if (number === undefined) {
    return (
      `the pull request was opened at ${input.url.slice(0, 200)}, but no pull request ` +
      'number could be read out of that url, so the gate\'s review was not posted on it. ' +
      'The review is on the run timeline and in this run\'s detail.'
    )
  }

  try {
    await input.remote.comment({ repo: input.repo, number, body: reviewComment(detail) })
  } catch (err) {
    return (
      `the pull request was opened, but the gate's review could not be posted on #${number}: ` +
      `${err instanceof Error ? err.message.slice(-300) : String(err)}. The review is on ` +
      "the run timeline and in this run's detail."
    )
  }
  return undefined
}

/**
 * Take the draft flag off a pull request the gate has finished with, and return a sentence
 * when it is still a draft — never a rejection.
 *
 * ### What this call means, and why it is the only part that waits for the report
 *
 * It is the one write in this module that is a claim about the work rather than a copy of
 * it. The branch, the commits and the body are all the agent's output moved somewhere a
 * person can see; "ready for review" is Ogun saying it believes this is worth reading. So
 * it is the step that answers to the control plane's recorded outcome rather than to
 * anything this process worked out — see `publishIfReady`, which calls this and nothing
 * else after the report, and ADR-0009's ordering, which this is now what preserves.
 *
 * ### A failure here cannot fail the run
 *
 * By the time this runs the pull request exists, carries the work, and has whatever the
 * review said on it. A draft that could not be marked ready is therefore a presentation
 * problem and not a lost patch: the only thing wrong is that a person skimming their
 * review queue may pass over it, and the remedy is one click. `Publication.warning` is
 * where that sentence goes, exactly as a revision's failed `unlabel` does — and for the
 * same reason, which is that the alternative reports work that landed as work that did
 * not.
 *
 * ### `undefined` means ready, and a draft that is already ready is not an error
 *
 * Nothing is read back to confirm it. A verification read would be a second call needing
 * the same credential to answer a question whose only honest answer is "GitHub accepted
 * the request", which the exit code already gives.
 */
export async function markReady(input: {
  /** The project's checkout on this host. How the remote and its credential are found. */
  repo: string
  remote: PublishRemote
  /** The pull request to mark ready. The number is read back out of it. */
  prUrl: string
}): Promise<string | undefined> {
  const number = pullRequestNumber(input.prUrl)
  if (number === undefined) {
    return (
      `the work is on ${input.prUrl.slice(0, 200)}, which stays a draft: no pull request ` +
      'number could be read out of that url, and marking one ready takes a number. ' +
      'Pressing "Ready for review" on it is the whole of the repair.'
    )
  }
  try {
    await input.remote.ready({ repo: input.repo, number })
  } catch (err) {
    return (
      `the gate accepted this work and #${number} could not be marked ready for review: ` +
      `${err instanceof Error ? err.message.slice(-300) : String(err)}. It is still a ` +
      'draft, and everything in it is the work this run finished.'
    )
  }
  return undefined
}

/**
 * `https://github.com/<owner>/<name>/pull/42` → `42`, and `undefined` for anything this
 * cannot read with certainty.
 *
 * The inverse of `pullRequestUrl`, and bounded the same way `comment` and `ready` bound
 * their argument: digits only, a safe positive integer, or nothing. A trailing `/files` or
 * `#issuecomment` is tolerated because a url that arrived from anywhere other than
 * `gh pr create` may carry one; anything else gives up rather than guessing, since the
 * cost of guessing is a write to a different pull request.
 *
 * Derived here rather than returned by `publish`, which is the choice worth defending.
 * Widening that method to `{ url, number }` would put the parse inside `githubCli` — where
 * it needs a credential to exercise and where every future implementation has to remember
 * to do it — for a value that is a pure function of one it already returns. Rejected too:
 * letting `ready` take a url, which would dissolve the positive-integer guard that keeps
 * `gh pr ready -5` from being read as an option.
 */
function pullRequestNumber(url: string): number | undefined {
  const digits = /\/pull\/(\d{1,15})(?:[/?#].*)?$/.exec(url.trim())?.[1]
  if (digits === undefined) return undefined
  const number = Number(digits)
  return Number.isSafeInteger(number) && number > 0 ? number : undefined
}

/**
 * What this job already published to a branch, as the publisher needs to hear it.
 *
 * Three states and not a nullable object, for the reason `ProjectSecret` has five: each
 * of these leads somewhere different, and the one that must never be mistaken for another
 * is `unknown`. "Ogun published this branch and left it at this commit" licenses a
 * force-push; "this job has published nothing here" and "I could not find out" must both
 * refuse, and they refuse with different sentences because one is fixed by looking at the
 * branch and the other by looking at the control plane.
 */
export type PriorPublish =
  | {
      state: 'published'
      /**
       * The commit Ogun left on the branch. Null for a `changes` row written before
       * `head_sha` existed — recorded, but with nothing to compare against.
       */
      headSha: string | null
      /** The pull request opened for it. Null for a row that recorded no url. */
      prUrl: string | null
    }
  | { state: 'none' }
  | { state: 'unknown'; detail: string }

/**
 * What to do about a branch name that is already taken.
 *
 * The run id used to make this unreachable, and taking it off makes it ordinary rather
 * than rare: a re-run of a failed job (see `rerun-a-failed-run`) creates a new `runs` row
 * for the same job, the agent writes much the same commit subject, and `branchFor`
 * produces the same name. `publish` pushes without `--force` and would refuse with a
 * message about a ref that exists, which reads as a bug in Ogun rather than as the second
 * attempt it is.
 *
 * Answered with the same tool as everything else in this change — the record — and the
 * three answers are forced by what is at stake:
 *
 *  - **this run opened it minutes ago** → update it in place, under a lease. The round
 *    revising a draft the review refused, and the case the record cannot answer — see
 *    `mine` below;
 *  - **the branch does not exist** → push, which is every first publish;
 *  - **the branch is ours and untouched** → update it in place, under a lease;
 *  - **anything else** → refuse, naming the branch.
 *
 * "Anything else" is doing real work. It covers a branch somebody else pushed under a
 * name Ogun would pick, a branch Ogun published that a person has since added a commit
 * to, and a branch recorded before `head_sha` existed. All three refuse, because the
 * action on the table is a force-push and the only thing that justifies one is proof that
 * the ref is exactly where Ogun left it. Rejected: pushing with a lease against whatever
 * the remote currently reads, which would be atomic but would prove nothing — it accepts
 * a push that happened before this function looked, which is exactly the human commit
 * worth not destroying. Rejected too: minting `name-2`, which answers a question nobody
 * asked and leaves two pull requests for one job.
 *
 * The refusals name the branch and say which of the cases it is, because they are the
 * sentence on the run timeline and the remedy differs: delete the branch, merge the pull
 * request, or go and look at who pushed.
 */
async function collisionVerdict(
  input: {
    repo: string
    remote: PublishRemote
    alreadyPublished?: { branch: string; headSha: string; prUrl: string }
    priorPublish(branch: string): Promise<PriorPublish>
  },
  branch: string,
): Promise<
  | { act: 'push' }
  /**
   * `warning` is the sentence the run timeline gets about *why* this was an update, when
   * that is a thing a reader did not expect. Carried on the verdict rather than composed
   * where the push happens, because the two updates arrive at the same two lines of code
   * and only the decision above knows which of them it is.
   */
  | { act: 'update'; expect: string; prUrl: string; warning?: string }
  | { act: 'refuse'; reason: string }
> {
  const existing = await input.remote.headOf({ repo: input.repo, branch })

  /**
   * This run's own draft, which is the one collision the record cannot speak for.
   *
   * `priorPublish` reads `changes.branch`, and that column is filled in after the report
   * — so for the round that is revising a draft opened four minutes ago it says `none`,
   * which the case below reads as somebody else's branch and refuses. Asked first, and
   * answered out of what this process did rather than out of a database, which is also
   * the strongest evidence that exists for it.
   *
   * Both refusals here are deliberate and neither re-opens anything. A branch that has
   * vanished is a pull request a person closed or a branch they deleted *while the review
   * round was running*, and the obvious reflex — push it again — would hand them back the
   * work they have just thrown away, as a second pull request. A branch that has moved is
   * the force-with-lease case: their commit is not discarded, here or in `revise`, which
   * checks it again atomically.
   */
  const mine = input.alreadyPublished
  if (mine && mine.branch === branch) {
    if (existing === undefined) {
      return {
        act: 'refuse',
        reason:
          `this run opened a draft pull request on "${branch}" and that branch is no ` +
          'longer on the remote — it was closed or deleted while this round was running. ' +
          'Nothing is pushed again: a second pull request for work somebody has just ' +
          'discarded is worse than none.',
      }
    }
    if (existing !== mine.headSha) {
      return {
        act: 'refuse',
        reason:
          `this run pushed "${branch}" at ${mine.headSha.slice(0, 12)} and it now points ` +
          `at ${existing.slice(0, 12)} — somebody has pushed to the draft since. Their ` +
          'commits are not discarded.',
      }
    }
    return { act: 'update', expect: mine.headSha, prUrl: mine.prUrl }
  }

  if (existing === undefined) return { act: 'push' }

  const prior = await input.priorPublish(branch)

  if (prior.state === 'unknown') {
    return {
      act: 'refuse',
      reason:
        `"${branch}" already exists on the remote and whether Ogun published it could ` +
        `not be established: ${prior.detail}. Nothing is force-pushed on an unproven ` +
        'branch.',
    }
  }

  if (prior.state === 'none') {
    return {
      act: 'refuse',
      reason:
        `"${branch}" already exists on the remote and this job has no record of ` +
        'publishing it, so it is somebody else\'s branch — or an earlier job\'s. It is ' +
        'not overwritten.',
    }
  }

  if (prior.headSha === null) {
    return {
      act: 'refuse',
      reason:
        `"${branch}" was published by this job, but no head commit was recorded for it ` +
        '(the row predates `changes.head_sha`), so there is nothing to prove it is still ' +
        'where Ogun left it. Merging or deleting the branch lets the next run publish.',
    }
  }

  if (prior.headSha !== existing) {
    return {
      act: 'refuse',
      reason:
        `"${branch}" was published by this job at ${prior.headSha.slice(0, 12)} and now ` +
        `points at ${existing.slice(0, 12)} — somebody has pushed to it since. Their ` +
        'commits are not discarded.',
    }
  }

  if (prior.prUrl === null) {
    return {
      act: 'refuse',
      reason:
        `"${branch}" was published by this job but no pull request url was recorded for ` +
        'it, so updating the branch would leave the work with nothing pointing at it.',
    }
  }

  // The lease is built from the *recorded* head, not from what was just read — the two
  // are equal here, and using the record keeps the guarantee stated in terms of the thing
  // Ogun wrote down rather than the thing it observed.
  return {
    act: 'update',
    expect: prior.headSha,
    prUrl: prior.prUrl,
    warning:
      `"${branch}" already existed and carried this job's previous publish at ` +
      `${prior.headSha.slice(0, 12)}, so it was updated in place rather than opened ` +
      'again. The pull request on it is the same one.',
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
  outcome: RunOutcome | 'unreported'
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
   *
   * **A draft publish has no outcome to check and is not excused the check.** It arrives
   * as `'unreported'`, which skips this gate and nothing else: the gate it answers to is
   * the tests lens, three checks down, and that lens has already run against the tree this
   * patch was taken from. What it is not allowed to skip is the suite, the policy, or the
   * object name — a patch that does not build has no draft, which is the first of the four
   * decisions this reordering was settled on.
   */
  if (input.outcome !== 'dispatched' && input.outcome !== 'unreported') {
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
  /** See `rebasedOnto` on the input: present, it replaces the first sentence. */
  rebasedOnto?: { branch: string; sha: string; onto: string; behind: number }
}): string {
  const n = input.commits
  const rebase = input.rebasedOnto
  return [
    /**
     * Two openings, because after a replay the one-sentence version is false.
     *
     * The branch no longer contains `from`, so "on top of `<from>`" would name a commit a
     * reviewer cannot find — and the thing they are owed instead is bigger than a
     * correction: the pull request they are reading now contains their base branch's last
     * month of work, and the commits they reviewed are the same changes at new shas. That
     * is a force-push they would otherwise discover from GitHub's own "force-pushed" line
     * and have to reconstruct.
     */
    rebase
      ? `Revised by \`${input.workerName}\` — ${n} commit${n === 1 ? '' : 's'}, on a branch ` +
        `first brought up to date with \`${rebase.branch}\` at ` +
        `\`${rebase.onto.slice(0, 12)}\`. The pull request was ${rebase.behind} commit` +
        `${rebase.behind === 1 ? '' : 's'} behind, so the commits you reviewed at ` +
        `\`${input.from.slice(0, 12)}\` were replayed onto it: the same work, at new shas, ` +
        'tested against what it will actually merge into.'
      : `Revised by \`${input.workerName}\` — ${n} commit${n === 1 ? '' : 's'} on top of ` +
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
    '',
    /**
     * This comment is a statement of what was done, not a request to do anything, so it
     * is marked as a receipt and the source skips it.
     *
     * Marked by *content* rather than recognised by author. The rule this replaced
     * dropped everything written by the account Ogun publishes as, which also dropped the
     * reviews of other models in a system built for models to answer each other — and,
     * while that account is a person's, dropped that person's own comments too.
     *
     * The marker claims nothing about who wrote it and does not need to: a stranger who
     * types it suppresses one comment of their own, which is a thing they could have
     * achieved by not commenting.
     */
    RECEIPT_MARKER,
  ].join('\n')
}

/**
 * What the gate's review looks like on the pull request it approved.
 *
 * `revisionComment`'s register, and the same rule: it introduces nothing the reader can
 * already see and says the one thing they cannot. The body above it already names the
 * worker, the run, the base and the commits, so none of that is repeated — what is not
 * anywhere on the page is that a second agent read the diff, that it could have stopped it,
 * and what it noticed on the way past.
 *
 * Three sentences doing three different jobs, and none of them is decoration:
 *
 *  - **"Not blocked"**, because it is the fact the list below cannot establish on its own.
 *    A reader who sees three findings and no verdict has to work out whether this pull
 *    request exists in spite of them.
 *  - **The severity cut**, because without it a `[medium]` reads as something that slipped
 *    through. The rubric defines `high` as "a reason a person should not merge this"
 *    (`reviewPrompt`), so everything under it is on the record precisely *because* it is
 *    not a reason to withhold the work — and a reader needs to know which of the two they
 *    are holding.
 *  - **"Not a person, and not a merge decision"**, because the risk of putting a review on
 *    a pull request is that the next reader takes it for the sign-off they were about to
 *    give. §4.10 says this lens is not the last word; the comment has to say so too, or it
 *    quietly becomes one.
 *
 * It also corrects the one line in `bodyFor` this makes untrue — "the only thing that has
 * looked at it is the project's own test suite". Said here rather than by changing the
 * body, because the body is what a run with *no* review gets and is the same text either
 * way: one judgement in one place, with the correction standing next to it, beats the same
 * review written twice on one page and able to disagree with itself.
 *
 * The verdict goes inside a fence, sized to its content, for exactly the reason `bodyFor`
 * fences a commit message: finding titles and the reviewer's note were written inside the
 * sandbox by an agent, a comment is interpreted the way a body is, and `Closes #12` is the
 * most natural sentence in the world for a reviewer describing a bug. GitHub processes
 * neither closing keywords nor mentions inside a fence.
 */
function reviewComment(detail: string): string {
  // The same bound `bodyFor` puts on a log, for the same reason: GitHub rejects an
  // over-long body, and by here the branch is already pushed.
  const text = clean(detail, { newlines: true }).slice(0, 50_000).trim()
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(text) + 1))
  return [
    'Reviewed by the verify gate before this pull request existed, and not blocked. A',
    "second agent read these commits with no sight of the author's reasoning — one more",
    'thing than the body above says has looked at them. A `critical` or `high` finding',
    'refuses the patch and opens nothing, so whatever is listed here was seen and judged',
    'not to be a reason to withhold the work.',
    '',
    fence,
    text,
    fence,
    '',
    '<sub>An agent lens, not a person, and not a merge decision.</sub>',
    '',
    /**
     * A receipt, and this is the one of the three that is genuinely arguable.
     *
     * It is a review by content — findings, severities, a judgement — so the new rule
     * would hear it, and a poll would turn it into a revision round.
     *
     * What makes it a receipt is what is left in it. `BLOCKING` in `review.ts` now
     * includes `medium`, so everything an agent could usefully act on refused the patch
     * and was fixed in the round that was already open, before any pull request existed.
     * What reaches this comment is `low` and `info`: taste, naming, things somebody might
     * reasonably disagree about. An agent re-reading a note about a variable name, in a
     * fresh container, is not agents talking to agents — it is a loop with a rationale.
     *
     * This was briefly the other way round, and the error is worth recording because it
     * was invisible: a `medium` used to pass the gate, reach this comment, and be acted
     * on by nobody, because no retry fires on a passing review. "Not worth stopping for"
     * had quietly become "not worth doing". The fix was to move the cut, not to make
     * this comment actionable.
     *
     * Note what this is *not*: it is not the old rule returning. The old rule silenced
     * this comment because of who wrote it, and silenced a human's comments with it. This
     * silences one comment because of what it is, and nothing else Ogun writes is
     * affected.
     */
    RECEIPT_MARKER,
  ].join('\n')
}

function bodyFor(input: {
  workerName: string
  /**
   * The runtime and model that wrote these commits, when the run recorded them.
   *
   * On the pull request because this is where somebody decides whether to trust the
   * patch, and "which model wrote this" is a thing they weigh — the same question the
   * review comment answers about the reader. A run on sonnet and a run on opus are
   * different evidence, and until now the only place that distinction survived was a run
   * detail page nobody opens from a diff.
   *
   * Optional because a run whose model resolved to nothing is real: `model: ""` sends no
   * `-m` and lets the account default decide, and the honest line for that is no line
   * rather than a guess at what the harness picked.
   */
  model?: string
  runtime?: string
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
  /**
   * Set when this worker asked for its diff to be reviewed, which changes the one sentence
   * in this body that the reordering made false.
   *
   * It used to say that the only thing which had looked at this patch was the project's
   * own test suite, and for a reviewed worker that is now wrong in the direction that
   * matters: the review runs immediately after this pull request is opened, and the draft
   * flag coming off is its verdict. So the sentence is replaced rather than extended.
   *
   * Written as an account of how the pull request got here rather than as a report of what
   * is true right now, deliberately — the body is composed once, when the draft is opened,
   * and nothing rewrites it when the review passes. "The review is the step that decides
   * whether this stops being a draft" is still true of a pull request that is no longer
   * one; "a review is pending" would become a lie on every pull request Ogun ever
   * published. The place to read what the review actually said is the pull request's own
   * timeline.
   */
  awaitingReview?: boolean
}): string {
  const text = clean(input.log, { newlines: true }).slice(0, 50_000)
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(text) + 1))
  return [
    `Opened by the ogun modifier worker \`${clean(input.workerName).slice(0, 60)}\`.`,
    '',
    `- run \`${input.runId}\``,
    ...(input.model
      ? [`- written by \`${clean(input.model).slice(0, 60)}\`${input.runtime ? ` on \`${clean(input.runtime).slice(0, 20)}\`` : ''}`]
      : []),
    `- base \`${input.baseSha.slice(0, 12)}\` on \`${input.branch}\``,
    input.bootstrap
      ? `- ${input.commits} commit(s); \`${clean(input.bootstrap.command).slice(0, 200)}\` ` +
        `passed in ${input.bootstrap.suiteSeconds}s inside the image this patch builds ` +
        `(${input.bootstrap.buildSeconds}s to build), on \`--network none\``
      : `- ${input.commits} commit(s); the project's suite passed on this tree`,
    '',
    ...(input.awaitingReview
      ? [
          'Nobody has read this. It is a draft because an agent wrote it, and it was opened',
          'as soon as the suite was green rather than once the gate had finished with it:',
          'a second agent reviews these commits next, and that review is the step that',
          'decides whether this stops being a draft.',
        ]
      : [
          'Nobody has read this. It is a draft because an agent wrote it and the only thing',
          "that has looked at it is the project's own test suite.",
        ]),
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
    async openPullRequestBranches({ repo }) {
      const { stdout } = await run(
        'gh',
        ['pr', 'list', '--state', 'open', '--limit', '100', '--json', 'headRefName'],
        { cwd: repo, env: GH_ENV, maxBuffer: 4 * 1024 * 1024 },
      )
      const rows = JSON.parse(stdout) as Array<{ headRefName?: string }>
      /**
       * Unfiltered, and whose they are is decided by `countOurs` against what Ogun
       * recorded — not here by a prefix, and not by `--author`. See `BRANCH_PREFIX` for
       * why author is the fact that moves and the prefix the fact anybody can forge.
       *
       * The 100 ceiling is fine for a cap meant to be a single digit, and it is now also
       * the bound on what goes to the control plane in one lookup. A repository with more
       * than a hundred open pull requests is over any cap worth setting, and the names
       * beyond the hundredth could only raise the count.
       */
      return rows.map((r) => r.headRefName ?? '').filter(Boolean)
    },

    async headOf({ repo, branch }) {
      /**
       * `ls-remote` rather than `gh api`, because the question is about a *ref* and git is
       * what owns refs — `gh` would answer it through the contents API and 404 for three
       * different reasons. Fully qualified and after `--`, so a branch name can never be
       * read as a pattern or an option; `branchFor` has already proved its shape, and this
       * is the second layer that holds if it ever stops.
       *
       * Empty output is the answer for "no such branch", which is also what git says for a
       * repository it cannot see — and that case has already failed louder, since the same
       * remote was cloned to make this checkout.
       */
      const { stdout } = await hostGit(repo, [
        'ls-remote',
        '--heads',
        'origin',
        '--',
        `refs/heads/${branch}`,
      ])
      const sha = stdout.trim().split(/\s+/)[0]
      return sha && SHA_SHAPE.test(sha) ? sha : undefined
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
    async ready({ repo, number }) {
      // The same guard `comment` and `unlabel` make, for the same reason: a number out of
      // a parsed url reaching argv as `-5` is an option rather than a pull request.
      if (!Number.isSafeInteger(number) || number <= 0) {
        throw new Error(`refusing to mark "${number}" ready, which is not a pull request number`)
      }
      /**
       * Nothing is read back. `gh pr ready` prints a line confirming what it did and the
       * only thing worth knowing is whether it exited zero — a success this process cannot
       * verify any further, since the next read of that pull request would need another
       * call and would answer a question nobody asked.
       *
       * Called once per run and never in a loop, which is what keeps this from needing to
       * know whether `gh` treats an already-ready pull request as a failure. If it ever
       * runs twice — an operator re-running a job whose pull request is already open and
       * read — the worst case is `markReady` returning a warning about a pull request that
       * was already in the state it wanted, which is a sentence on a timeline rather than
       * anything undone.
       */
      await run('gh', ['pr', 'ready', String(number)], { cwd: repo, env: GH_ENV })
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
