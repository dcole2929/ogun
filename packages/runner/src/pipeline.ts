import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  baseImage,
  candidateImage,
  findingsDocumentSchema,
  isModelAlias,
  modelOverlap,
  parseFingerprint,
  projectImage,
  PROJECT_CONFIG_PATH,
  PROJECT_DOCKERFILE_PATH,
  readPolicies,
  readEnv,
  readNamedSecret,
  readServices,
  readTestCommand,
  resolveEnv,
  SERVICES_START_EXIT_CODE,
  LocalConfigError,
  verifySchema,
  writeSecretFile,
  type ClaimedJob,
  type GateResult,
  type ModelOverlap,
  type PinnedPolicies,
  type RunEvent,
  type RunOutcome,
  type RunReport,
} from '@ogun/core'
import type { Gateway } from '@ogun/gateway'
import { ControlPlane, EventFlusher, type FindingsHistory } from './client.ts'
import {
  containedTarget,
  createSandbox,
  GUEST_WORKSPACE,
  readContained,
  type CreateSandboxInput,
  type Sandbox,
} from './sandbox/index.ts'
import {
  modelFallbacks,
  nextSeq,
  newParserState,
  resolveModel,
  resolveRuntime,
} from './runtimes/index.ts'
import { dockerBuilder, type ImageBuilder } from './bootstrap.ts'
import { checkDismissals, gatherEvidence } from './evidence.ts'
import { extractPatch, type PatchExtraction } from './patch.ts'
import { githubCli, markReady, publishPatch, type PublishRemote } from './publish.ts'
import { publishReview } from './publish-review.ts'
import { MAX_MODIFIER_ROUNDS, retryDecision, retryPrompt } from './retry.ts'
import { REVIEW_LENS } from './review.ts'
import {
  gitIn,
  materializeWorkspace,
  rebaseOntoBase,
  redactUrlCredentials,
  resolveHeadSha,
  stageAll,
  sweepGateArtifacts,
  type RebaseOutcome,
} from './workspace.ts'
import {
  combineOutcomes,
  runVerifyGate,
  TESTS_LENS,
  type VerifyInput,
  type VerifyOutcome,
} from './verify.ts'
import {
  defaultSearchPaths,
  ensureSkillAvailable,
  excludeFromGit,
  listAvailableSkills,
} from './skills.ts'

/** Where a reviewer is told to write its findings, workspace-relative. */
export const OUTPUT_PATH = '.ogun-out/findings.json'

/**
 * Where a node reads what its upstream nodes produced. Only written when there are any,
 * so a reviewer never finds an empty file and wonders whether that means "nothing found"
 * or "nothing ran".
 */
export const INPUT_PATH = '.ogun-in/upstream.json'

/**
 * What the inbox already says. Written only when there is history, for the same reason
 * as above — an empty file and no file mean different things.
 */
export const HISTORY_INDEX_PATH = '.ogun-in/history.json'

/**
 * What a revision is being asked to change, as a file rather than only as prose.
 *
 * The brief in the prompt is for the agent to read; this is for it to work with — grep
 * it for a path, sort it by file, hand it to a script. Same data, two shapes, for the
 * reason `.ogun-in/upstream.json` exists: a stage in this system hands the next one its
 * input as a file.
 *
 * It carries the pull request's own diff, computed here from the base and the head the
 * runner has already fetched. That is the context an inline comment is *about*, and
 * before this a revision had the branch checked out with no way to tell which of its
 * commits were the pull request and which were the base — `git log` shows both and
 * nothing says where one ends.
 *
 * Written only for a `changeRequest` run, so a worker that finds it is a worker that is
 * revising. An empty file would be a third state nobody needs.
 */
export const CHANGE_REQUEST_PATH = '.ogun-in/pull-request.json'

/**
 * Full bodies, one file per finding, nested by fingerprint.
 *
 * The fingerprint *is* a path — `<area>/<surface>/<invariant>/<technique>` — so the tree
 * mirrors the taxonomy, and `ls .ogun-in/history/security/runner-enrollment/` scopes an
 * entire surface by prefix. That is the property §4.11 gives as the reason for a
 * hierarchical fingerprint rather than a content hash, and nothing had used it yet.
 *
 * Split out from the index deliberately. The index says *what* was found and is meant to
 * be read whole; a body carries the previous reviewer's *argument*, and a reviewer that
 * reads every argument stops constructing its own attacks and starts recognising
 * someone else's. One file per finding is what makes "open only the records that matter"
 * an actual affordance rather than an instruction to skim.
 */
export const HISTORY_DIR = '.ogun-in/history'

/**
 * What every job on this runner shares: where the repos are, somewhere to work, and the
 * one gateway the sandboxes authenticate through.
 *
 * The gateway is per *runner*, not per job, and that is the decision (ADR-0010). It owns
 * a CA private key capable of impersonating every host every Ogun container trusts, and
 * it is the only process that reads the host's real credentials — so a second copy per
 * job would multiply exactly the surface this component exists to shrink, for no
 * isolation gain: what separates one job from another is the session token and the
 * per-session allowlist that `gateway.open()` mints, not which listener answered.
 *
 * Optional only so that a caller with no container sandboxes to run — the tests, and
 * anything driving `executeJob` directly — is not forced to stand one up. A container
 * sandbox that reaches `provision()` without one refuses to run rather than falling back
 * to mounting a credential.
 */
export type RunnerContext = {
  projects: Record<string, string>
  scratch: string
  gateway?: Gateway
  /**
   * How a sandbox is made. A seam, not a knob — the same shape `publishPatch` takes its
   * `PublishRemote` in, and for the same reason: everything above it is decisions, and
   * decisions that can only be exercised by starting a container are decisions nothing
   * exercises.
   *
   * The loop this seam exists for is the retry one. Whether a rejected patch gets a
   * second round, what the round is given as a budget, whether the session is resumed or
   * restarted, and what the ledger says afterwards are all questions answered *between*
   * two agent invocations — so a test that cannot script the invocations cannot reach any
   * of them, and the only alternative is running a real model twice per assertion.
   *
   * Absent means `createSandbox`, which is what every real caller uses.
   */
  sandboxes?: (input: CreateSandboxInput) => Sandbox
  /**
   * How an image is built, for the one gate that builds one (ADR-0016). A seam on exactly
   * the terms `sandboxes` above is a seam: the decisions worth protecting — which patches
   * a containerisation may contain, what a failed build buys the agent, whether the
   * candidate tag is ever the real one — sit above `docker build`, and a decision that can
   * only be exercised by starting a daemon is a decision nothing exercises.
   *
   * Absent means `dockerBuilder`, which is what every real caller uses.
   */
  imageBuilder?: () => ImageBuilder
  /**
   * How GitHub is reached, for the two steps that reach it. A seam on exactly the terms
   * the two above are, and it became one for a reason worth recording: publishing used to
   * be the last thing a run did, after the report, so a test that stopped at the report
   * never reached it. The draft now goes up in the middle of the round loop, which means
   * every pipeline test publishes — and a test that cannot say what the remote did is a
   * test that proves the loop by watching `git` fail against a fixture with no origin.
   *
   * Absent means `githubCli`, which is what every real caller uses.
   */
  publishRemote?: () => PublishRemote
}

/**
 * The runner's loop, once per job (§5.2):
 *
 *   prepare   -> materialize workspace, check the image
 *   provision -> sandbox, ONCE per job rather than per round
 *   deliver   -> the agent; on a retry, resumed into the same session
 *   extract   -> a modifier's commits, as a patch, before anything else touches the tree
 *   grade     -> verify gate; a modifier it rejects may go round again (`retry.ts`)
 *   record    -> one report; the control plane writes it in one transaction
 *
 * The deliver/extract/grade three are the loop body. Everything above them happens once
 * per job and everything below them happens once per run, which is why the workspace and
 * the sandbox are outside it and the report is after it.
 */
export async function executeJob(
  cp: ControlPlane,
  config: RunnerContext,
  job: ClaimedJob,
): Promise<RunOutcome> {
  const startedAt = Date.now()
  const flusher = new EventFlusher(cp, job.runId)
  let sandbox: Sandbox | undefined
  let cleanup: (() => Promise<void>) | undefined
  /**
   * How many rounds this run actually took, declared out here so that `fail` can carry
   * it too: "the runtime crashed" and "the runtime crashed on the retry, after a graded
   * round that produced a patch" are different nights, and the second one has a patch on
   * disk to explain.
   *
   * Zero until a round starts, and omitted from the report at zero — a run that failed
   * before the agent ran said nothing about rounds, which is not the same as saying none
   * (principle 6).
   */
  let rounds = 0

  /**
   * What the rounds produced, declared out here for the same reason `rounds` is: `fail`
   * has to be able to report it.
   *
   * These three used to live beside the round loop, which was honest while a failure after
   * grading lost nothing but a record. It is no longer: `draft` is a pull request that
   * exists on GitHub, and a crash between opening it and the report would leave a branch
   * no `changes` row knows about — which is the exact orphan the report-first ordering was
   * built to prevent, arriving through the one step that now happens before the report.
   * See `fail`, which closes that by reporting the patch and the branch together.
   */
  let change: PatchExtraction | undefined
  let verdict: VerifyOutcome | undefined
  /** The draft this run opened, and the branch a later round pushes to. See `publishDraft`. */
  let draft: { branch: string; url: string; headSha: string } | undefined

  /**
   * `extra` carries what the run had already produced when it failed. A modifier whose
   * patch could not be extracted still changed files, and the record of *what* it
   * touched is the only thing left to look at once the workspace is deleted — dropping
   * it would make the failure unexplainable from the control plane.
   */
  const fail = async (
    detail: string,
    gates: GateResult[] = [],
    extra: Partial<Pick<RunReport, 'artifacts' | 'change'>> = {},
  ): Promise<RunOutcome> => {
    await flusher.flush()
    /**
     * A run that crashed with a draft pull request already open, reported as what it is.
     *
     * The patch record has to go with the error, and that is the only reason this is here:
     * `changes.branch` is a column of a row the report writes, so a failure that reports no
     * patch leaves nothing for `cp.published` to fill in and the branch becomes an orphan —
     * on the remote, with a pull request on it, and invisible to every page and every
     * re-run of this job. A re-run would then find a branch of its own name that no record
     * claims and refuse to touch it (`collisionVerdict`), which is a crashed run blocking
     * every later attempt at the same work until somebody deletes a branch by hand.
     *
     * Only when there is a draft, deliberately. A modifier that crashed before publishing
     * is reported exactly as it was before — the case where a failure's `extra` carries the
     * change is the unextractable one, and it says so at its call site.
     */
    const orphan =
      draft && change
        ? {
            change: changeRecord(change, verdict?.tests),
            artifacts: change.patch
              ? [{ kind: 'patch', ref: change.patch.ref, bytes: change.patch.bytes }]
              : [],
          }
        : {}
    await cp
      .report({
        runId: job.runId,
        outcome: 'error',
        detail,
        durationMs: Date.now() - startedAt,
        ...(rounds > 0 ? { rounds } : {}),
        gates,
        coverage: { outcome: 'errored', reason: detail },
        artifacts: [],
        ...orphan,
        ...extra,
      })
      .catch((err) => console.error('[runner] failed to report failure', err))
    /**
     * And the branch, after the report that made a row to put it in. Caught rather than
     * allowed to propagate, because this is already the failure path: a record that is
     * behind is recoverable from the pull request, which carries this run's id in its
     * body, and throwing here would replace a reported error with an unreported one.
     */
    if (draft) {
      await cp
        .published(job.runId, draft.branch, draft.url, draft.headSha)
        .catch((err) => console.error('[runner] failed to record the draft', err))
    }
    return 'error'
  }

  /**
   * The job cannot be run, and nothing went wrong — the two halves that make this a
   * different report from `fail`.
   *
   * `skipped` is what admission's refusals already record, and this is the same refusal
   * arriving late: the control plane admitted a modifier because the project's working
   * copy looked ready, and the commit the workspace actually pinned says otherwise.
   * Filing it as an error would put it in the ledger beside runs that broke, and would
   * latch the failure breaker against a worker that has not failed at anything — three
   * such nights and it stops being dispatched at all, for a project setting nobody has
   * looked at.
   */
  const refuse = async (detail: string): Promise<RunOutcome> => {
    await flusher.flush()
    await cp
      .report({
        runId: job.runId,
        outcome: 'skipped',
        detail,
        durationMs: Date.now() - startedAt,
        gates: [],
        coverage: { outcome: 'refused', reason: detail },
        artifacts: [],
      })
      .catch((err) => console.error('[runner] failed to report refusal', err))
    return 'skipped'
  }

  /**
   * One clock for the whole job, started where the job started.
   *
   * The sandbox's own timeout is applied per exec, so the agent alone may use all of
   * `timeoutMs`; anything the gate runs afterwards would then be a second helping of the
   * same allowance. Deriving a deadline here instead means every step after this point
   * shares one budget, and a job with a 30 minute timeout is over in 30 minutes rather
   * than in 30 plus however long its suite takes.
   */
  const deadline = startedAt + job.timeoutMs

  try {
    /**
     * A local checkout is an optimisation, not a requirement. If this machine has the
     * repo, clone from disk — fast, offline, no credentials. Otherwise clone from the
     * remote, so a freshly joined runner can work on a project it has never seen.
     */
    const localPath = config.projects[job.projectSlug]
    if (localPath && !existsSync(join(localPath, '.git'))) {
      // Explicit because git's own message names no project, and pointing at a directory
      // that contains repositories rather than at one is an easy mistake.
      return await fail(
        `${localPath} is not a git repository — "${job.projectSlug}" in this runner's ` +
          'projects map should point at the repo itself, not a directory containing repos.',
      )
    }
    if (!localPath && !job.remoteUrl) {
      return await fail(
        `no way to obtain "${job.projectSlug}": this runner has no local path for it, and ` +
          'the project has no remote url. Add one, or run `ogun project add` inside a\n' +
          'local checkout on this machine.',
      )
    }

    let baseSha: string | undefined
    /**
     * Where the pull request's own changes are measured from, for the diff staged at
     * `CHANGE_REQUEST_PATH`. The merge base, not `baseSha` — see the writer below.
     */
    let changeForkPoint: string | undefined
    /** What the replay did, for the timeline and for the pull request's own thread. */
    let replay: { branch: string; sha: string; onto: string; behind: number } | undefined
    if (job.changeRequest) {
      /**
       * A revision starts from the commits that were reviewed, replayed onto the current
       * tip of the project's default branch. `revisionBase` decides all of it, and says
       * why at length — including why its two refusals are deliberately different reports.
       */
      const decided = await revisionBase({
        changeRequest: job.changeRequest,
        projectSlug: job.projectSlug,
        projectDefaultBranch: job.projectDefaultBranch,
        runId: job.runId,
        ...(localPath ? { localPath } : {}),
        scratch: config.scratch,
      })
      if (decided.kind === 'error') return await fail(decided.detail)
      if (decided.kind === 'refusal') return await refuse(decided.detail)
      baseSha = decided.baseSha
      changeForkPoint = decided.forkPoint
      replay = decided.replay
    } else if (job.review) {
      /**
       * A review reads the pull request's own tree, at the commit the round was keyed to.
       *
       * The same argument as the revision above, with the failure one step worse: a
       * reviewer handed a workspace pinned to `main` would read the default branch,
       * review it competently, and post the result as a review of somebody's pull
       * request. Nothing about that output looks wrong — it would be findings about real
       * code, correctly cited, on the wrong diff.
       *
       * `refs/pull/<n>/head` rather than the branch name, which is what the revision path
       * fetches. A revision only ever touches Ogun's own pull requests, so the branch is
       * always on `origin`; a review is explicitly for pull requests Ogun did not open,
       * and a pull request from a fork has no branch on `origin` at all. The ref is
       * GitHub's own and this is a `github` source, so the specificity is honest.
       */
      const { number, headSha } = job.review
      if (!localPath) {
        return await fail(
          `this runner has no local checkout of "${job.projectSlug}", and a pull request's ` +
            'own commits are fetched from a checkout. Refusing rather than falling back to ' +
            `"${job.projectDefaultBranch}": a review of the default branch posted on #` +
            `${number} would look exactly like a review of the pull request. ` +
            '`ogun project add` on this machine fixes it.',
        )
      }
      try {
        await gitIn(localPath, [
          'fetch',
          '--force',
          'origin',
          `refs/pull/${number}/head:refs/ogun/pull/${number}`,
        ])
      } catch (err) {
        return await fail(
          `could not fetch the head of #${number}: ` +
            redactUrlCredentials(err instanceof Error ? err.message : String(err)),
        )
      }
      /**
       * `--verify … ^{commit}` rather than a plain `rev-parse`, which hands back any
       * 40-character hex string it is given whether the object exists or not — so the
       * check that the reviewed commit is actually here has to ask for the commit.
       */
      try {
        await gitIn(localPath, ['rev-parse', '--verify', `${headSha}^{commit}`])
      } catch {
        return await fail(
          `#${number} no longer contains ${headSha.slice(0, 12)}, the commit this review ` +
            'round was keyed to — somebody force-pushed over it. Nothing was reviewed. The ' +
            'next poll keys a fresh round on the new head, if the bound has rounds left.',
        )
      }
      baseSha = headSha
    } else if (localPath) {
      try {
        baseSha = await resolveHeadSha(localPath, job.projectDefaultBranch)
      } catch {
        return await fail(
          `${localPath} has no branch "${job.projectDefaultBranch}" — set project.defaultBranch ` +
            'in .ogun/config.yaml to whichever branch this project actually uses.',
        )
      }
    }

    const workspace = await materializeWorkspace({
      ...(localPath ? { sourceRepo: localPath } : {}),
      ...(job.remoteUrl ? { remoteUrl: job.remoteUrl } : {}),
      scratch: config.scratch,
      runId: job.runId,
      /**
       * `baseSha` on every path that has one, and on the revision path it is always the
       * commit `revisionBase` decided — the replayed tip, or the reviewed commit when the
       * branch was already current. The branch-name fallback that used to be here was for
       * a revision on a runner with no checkout, which `revisionBase` now refuses outright:
       * cloning the branch by name would have pinned the *stale* head, which is the thing
       * this stopped doing.
       */
      ref: baseSha ?? job.projectDefaultBranch,
    })
    cleanup = workspace.cleanup

    // `containedTarget` creates the parent, and refuses if the clone redirected it.
    await containedTarget(workspace.path, OUTPUT_PATH)
    // Harness input and output, not changes the worker made.
    await excludeFromGit(workspace.path, ['/.ogun-out/', '/.ogun-in/'])

    /**
     * The project's own config as of the commit this workspace was pinned to, read once,
     * before the agent starts.
     *
     * Three separate gates come out of this one blob — the sandbox downgrade below, the
     * test command after it, and the publisher's `maxOpenPullRequests` later — and the
     * shared read is not an economy. It is that all three have to agree about *which copy
     * of the file counts*: the blob at `workspace.sha`, never the tree on disk. The tree
     * is one a modifier can write, and each of these settings is a gate on the agent
     * doing the writing. See `pinnedProjectConfig`.
     *
     * Read for every permission profile, not only for `modifier` as it once was. The
     * settings here belong to the project, not to the profile, and a `policies` that is
     * `undefined` for a reviewer only because nobody asked is a value waiting to be
     * misread as "this project's config could not be read".
     */
    const pinned = await pinnedProjectConfig(workspace.path, workspace.sha)
    /**
     * Read here rather than where each policy is used, and in particular the publisher's
     * `maxOpenPullRequests` is read here rather than at publish time. Partly because the
     * publisher runs after the report, by which point this function is on its way into the
     * `finally` that deletes the workspace and the pinned `config.yaml` is unreachable —
     * but that is the accident. The reason is that a gate read after the agent has run is
     * a gate the agent could have edited.
     *
     * `undefined` when the blob is missing or its `policies:` block does not parse — an
     * *absent* block is the defaults, not a failure (see `readPolicies`). Every consumer
     * treats `undefined` as "this project's policy could not be established" and takes
     * the strict side of whatever it was deciding: the publisher withholds the pull
     * request, and the gate immediately below refuses the run.
     *
     * `PinnedPolicies` and not `Policies`: `readPolicies` returns only the half that
     * belongs in a repository. `failureBreakerThreshold` and `maxConcurrentModifiers` are
     * scheduling decisions the control plane has already made and stores on the project
     * row, and the runner answering either of them from a file it fetched would be a
     * second answer to a settled question. The type is what keeps that from happening
     * quietly the next time someone needs a number here.
     */
    const policies: PinnedPolicies | undefined = pinned === undefined ? undefined : readPolicies(pinned)

    /**
     * Whether this job may run in the sandbox its worker asked for — the containment
     * question, asked before the verifiability one below.
     *
     * Both gates read the same file and both can refuse the same run, so the order
     * decides which sentence a person is left with. "This worker may not edit files
     * directly on your host" explains why nothing ran; "declares no tests.command" would
     * send them to inspect a key that is very likely fine.
     *
     * This is also the value `createSandbox` is given further down. It used to be given
     * the literal `false` — see `sandboxDowngrade` for what that cost.
     */
    const downgrade = sandboxDowngrade({
      sandbox: job.sandbox === 'worktree' ? 'worktree' : 'container',
      permissions: job.permissions as 'observer' | 'reviewer' | 'modifier',
      policies,
      baseSha: workspace.sha,
    })
    if (downgrade.refusal) return await refuse(downgrade.refusal)
    /**
     * Immediately, on the runner's own stdout, as well as on the timeline further down.
     *
     * Two surfaces because they answer for two different people at two different moments.
     * The timeline is for whoever reads the run afterwards; this line is for whoever is
     * watching a runner they just started, and it is the one that arrives *before* the
     * agent does anything — which is the only point at which stopping it is cheap.
     */
    if (downgrade.notice) {
      console.warn(`[runner] run=${job.runId} ${job.workerName} — ${downgrade.notice}`)
    }

    /**
     * A modifier has to be able to prove its work, and this is where that becomes
     * knowable: read the project's test command before the agent starts, and refuse the
     * job if the pinned commit does not declare one.
     *
     * Admission asks the same question of the control plane's working copy and refuses
     * there (§4.3), which is where a person finds out. This is the drift case — the file
     * on the control plane's disk is not necessarily the file at `workspace.sha`, and a
     * `tests.command` deleted, moved to a branch, or added but not committed puts the two
     * answers apart. Asked here, the cost is a clone; asked after the run, it is a
     * modifier's whole round spent producing a patch nothing can check.
     */
    const testCommand = pinned === undefined ? undefined : readTestCommand(pinned)
    /**
     * …except for the worker whose patch is what writes that line.
     *
     * This is the runner's half of the exemption admission already granted (§4.3,
     * ADR-0016): a `bootstrap: project-image` job is expected to arrive at a commit that
     * declares no test command, because declaring one is the work. It is not ungated —
     * `resolveLenses` swaps the tests lens for `project-image`, which builds the proposed
     * Dockerfile and runs the *proposed* command inside it. Reading `job.bootstrap` rather
     * than re-deriving anything: the control plane decided this at admission, and a runner
     * that reached its own conclusion would be a second answer to a settled question.
     */
    if (job.permissions === 'modifier' && !testCommand && !job.bootstrap) {
      return await refuse(
        `${PROJECT_CONFIG_PATH} at ${workspace.sha.slice(0, 12)} declares no tests.command, ` +
          'so nothing could show this modifier\'s patch works. A modifier that cannot be ' +
          'verified does not run unattended — add `tests:\n  command: …` to ' +
          `${PROJECT_CONFIG_PATH} and commit it to ${job.projectDefaultBranch}.`,
      )
    }

    /**
     * The environment this project's own stack needs, resolved before the container that
     * will hold it exists (`env.ts`).
     *
     * Read from the pinned blob for the same reason as everything else on this path, but
     * the consequence is sharper here than for the gates around it. This is the *only*
     * declaration a modifier can make that a later run of that modifier's own patch
     * depends on — a migration that needs `MONITOR_PASSWORD` and the line declaring
     * `MONITOR_PASSWORD` arrive in the same commit, and both take effect on the run
     * *after* the one that wrote them. That is the honest behaviour and worth knowing:
     * the container is created once, before the agent starts, from the base commit.
     *
     * `undefined` means the pinned file exists and its `env:` block does not parse, which
     * refuses. An absent file is `{}` and starts normally — most projects declare none,
     * and every observer and reviewer on a repository with no `.ogun/config.yaml` at all
     * has to keep working.
     */
    const declaredEnv = pinned === undefined ? {} : readEnv(pinned)
    if (declaredEnv === undefined) {
      return await refuse(
        `the \`env:\` block in ${PROJECT_CONFIG_PATH} at ${workspace.sha.slice(0, 12)} could ` +
          'not be read, so the environment this project says it needs cannot be established. ' +
          'A stack started with half an environment fails later and blames something else.',
      )
    }
    /**
     * `expose()` at the wire, and this is the wire: the values are about to become
     * `docker run --env` arguments. One call site, as `Secret` intends.
     *
     * `LocalConfigError` is caught rather than thrown through, so an unreadable
     * `~/.ogun/config.json` refuses this run with its own reason instead of killing the
     * loop with a stack trace.
     */
    const resolvedEnv = await resolveEnv(declaredEnv, async (name) =>
      (await readNamedSecret(job.projectSlug, name))?.expose(),
    ).catch((err: Error) =>
      err instanceof LocalConfigError
        ? ({ state: 'refused', reason: err.message } as const)
        : ({ state: 'refused', reason: `the secret store could not be read: ${err.message}` } as const),
    )
    if (resolvedEnv.state === 'refused') return await refuse(resolvedEnv.reason)
    /**
     * Names only, never values — including for the generated ones, whose whole point is
     * that nothing needs to know them. This line is how a person reading the timeline sees
     * that a variable was set at all, which is the question they will actually have when a
     * stack comes up empty.
     */
    if (Object.keys(resolvedEnv.env).length > 0) {
      console.log(
        `[runner] env from ${PROJECT_CONFIG_PATH}: ` +
          Object.entries(resolvedEnv.sources)
            .map(([name, source]) => `${name} (${source})`)
            .join(', '),
      )
    }

    /**
     * How this project starts its own stack, and whether this job is one that gets it.
     *
     * The `whether` is `runsInProjectImage(job)` and nothing else — the same predicate that
     * picks the image, for the reason it already gives: the stack lives in the project's
     * image and the job that needs it is the job that runs `tests.command`. What is new is
     * that the *how* is now a declaration Ogun executes rather than a convention Ogun asks
     * an image to honour. See `services.ts`; the short version is that a project could
     * silently fail to check `OGUN_PROJECT_SERVICES`, and nothing — not the run, not the
     * timeline, not the person reading either — could tell that from a saving.
     *
     * Read from the pinned blob, like every other input to what runs around an agent. This
     * one is sharper than the gates: it is a command the host causes to run inside the
     * container, so the workspace copy would be an agent writing its own startup script
     * *and* the line that invokes it.
     *
     * Refused only for a job that would have used it. An unparseable `services:` block is
     * caught for a person at `ogun project sync`, where the whole schema is parsed; here, a
     * reviewer that never starts a stack has no business being stopped by a typo in a block
     * it does not read — the same narrowing `readPolicies` makes about control-plane keys.
     */
    const declaredServices = pinned === undefined ? {} : readServices(pinned)
    if (declaredServices === undefined && wantsServices(job)) {
      return await refuse(
        `the \`services:\` block in ${PROJECT_CONFIG_PATH} at ${workspace.sha.slice(0, 12)} ` +
          'could not be read, so the way this project starts its own stack cannot be ' +
          'established. This job runs the suite, which needs that stack, and a suite that ' +
          'cannot connect fails as though the patch were broken.',
      )
    }
    const servicesStart = wantsServices(job) ? declaredServices?.start : undefined

    /**
     * Whether the project already had an image at the commit this workspace was pinned to.
     *
     * Only a bootstrap run asks, and only so the gate can say which of two runs this was:
     * a project's *first* image, or a replacement for one that already existed. The second
     * is a legitimate thing to want — a toolchain moves — and it is the case where a person
     * reading the pull request most needs to be told, because the diff shows a Dockerfile
     * being rewritten and says nothing about what depended on the old one.
     *
     * Read from git at the pinned base rather than from disk, like every other fact about
     * what this project said before the agent touched it. The workspace copy is one the
     * agent has just written.
     */
    const hadImage =
      job.bootstrap === undefined
        ? false
        : await gitIn(workspace.path, [
            'cat-file',
            '-e',
            `${workspace.sha}:${PROJECT_DOCKERFILE_PATH}`,
          ])
            .then(() => true)
            .catch(() => false)

    /**
     * What the gate will actually run, for the sentences that name it.
     *
     * A bootstrap run has no pinned command — writing one is the work — so the gate reads
     * the proposal out of the workspace instead and this side has no way to know it until
     * afterwards. Named rather than interpolated as `undefined`, which is what the sweep
     * note said before there was a second kind of gate.
     */
    const gateCommand = testCommand ?? 'the test command this patch proposes'

    // Deliberately not caught: a node that cannot read its input must fail loudly
    // rather than run against an empty one. The outer catch turns it into a failed run.
    const upstream = await cp.inputs(job.jobId)
    if (upstream) {
      await writeSecretFile(
        await containedTarget(workspace.path, INPUT_PATH),
        `${JSON.stringify(upstream, null, 2)}\n`,
      )
    }

    /**
     * The pull request being revised, staged where the agent can read it.
     *
     * The diff is computed here rather than fetched: the runner already has the branch
     * and the base locally, so `git diff base...head` is the authoritative answer and
     * costs no network. Three dots deliberately — the pull request's own changes, not
     * everything that has happened on the base since it was opened.
     *
     * **From the fork point, not from `baseSha`.** The two were the same value when this
     * was written and the diff it produced was therefore empty — `git diff <sha>...<sha>`
     * — so a revision has been handed a file whose `diff` field says the pull request
     * changed nothing. They are different values now, which is what makes the bug visible
     * rather than what causes it: `baseSha` is what this workspace is pinned to, and the
     * question this field answers is what the pull request proposes, which is measured
     * from where it forked. `undefined` when the merge base could not be read, which takes
     * the same silent-note path below as a diff that failed outright.
     *
     * Failure is a note, not a failed run. The brief in the prompt carries the same
     * comments in prose, so a revision whose diff could not be computed is one working
     * with less rather than one that cannot start — and the note says which, so nobody
     * debugging a vague revision has to guess whether the file was there.
     */
    if (job.changeRequest && baseSha) {
      try {
        if (!changeForkPoint) {
          throw new Error(
            `the merge base of "${job.changeRequest.branch}" and ` +
              `"${job.projectDefaultBranch}" could not be read`,
          )
        }
        const { stdout: diff } = await gitIn(workspace.path, [
          'diff',
          `${changeForkPoint}...${job.changeRequest.headSha}`,
        ])
        await writeSecretFile(
          await containedTarget(workspace.path, CHANGE_REQUEST_PATH),
          `${JSON.stringify(
            {
              repo: job.changeRequest.repo,
              number: job.changeRequest.number,
              url: `https://github.com/${job.changeRequest.repo}/pull/${job.changeRequest.number}`,
              branch: job.changeRequest.branch,
              headSha: job.changeRequest.headSha,
              baseSha,
              comments: job.changeRequest.comments ?? [],
              diff,
            },
            null,
            2,
          )}\n`,
        )
      } catch (err) {
        console.warn(
          `[runner] ${job.projectSlug}: could not stage ${CHANGE_REQUEST_PATH} — ` +
            `${err instanceof Error ? err.message.slice(0, 200) : String(err)}. The review ` +
            'comments are still in the prompt; what is missing is the diff they are about.',
        )
      }
    }

    /**
     * Caught, unlike `inputs`. A review with no history may re-report something already
     * known, which is noise; a review that refused to start reports nothing at all, and
     * the ledger would record "errored" for a surface that is in fact still unexamined.
     * Noise is the better failure, so long as it is not silent — hence the note.
     */
    const history = await cp.history(job.jobId).catch(() => null)
    if (history) {
      await writeHistory(workspace.path, history)
    }
    const historyNote = history
      ? `history: ${history.index.length} known finding(s) at ${HISTORY_INDEX_PATH}`
      : 'history: none reachable — this review cannot tell what has already been reported'

    // Make the worker's skill discoverable where *this* runtime looks — the two do not
    // agree on a location, so it depends on which one is about to run (§5.1).
    const spec = resolveRuntime(job.runtime)
    const searchPaths = defaultSearchPaths()
    const skill = await ensureSkillAvailable(
      workspace.path,
      job.skillRef,
      spec.provider,
      searchPaths,
    )
    if (!skill) {
      const available = await listAvailableSkills(workspace.path, searchPaths)
      return await fail(
        `the workspace has no skill named "${job.skillRef}"` +
          (available.length ? ` — it has: ${available.join(', ')}` : ' and no skills at all') +
          '. A skill only reaches a run once it is on the default branch.',
      )
    }

    const model = resolveModel(job.runtime, job.model)
    const fallbacks = modelFallbacks(job.runtime, job.model)
    /**
     * Who grades the patch, decided here rather than at the gate for the reason the gate's
     * own comment gives: the runtime and the model are two of the three things
     * `runVerifyGate` is handed rather than allowed to build.
     */
    const reviewer = reviewerModel(job, model)
    await cp.started(job.runId, {
      repoSha: workspace.sha,
      runtime: job.runtime,
      ...(model ? { model } : {}),
    })

    sandbox = (config.sandboxes ?? createSandbox)({
      kind: job.sandbox === 'worktree' ? 'worktree' : 'container',
      name: `ogun-${job.runId.slice(0, 12)}`,
      hostWorkspace: workspace.path,
      guestWorkspace: job.sandbox === 'worktree' ? workspace.path : GUEST_WORKSPACE,
      permissions: job.permissions as 'observer' | 'reviewer' | 'modifier',
      runtime: spec.provider,
      timeoutMs: job.timeoutMs,
      /**
       * Derived, not declared. The same predicate that picks the image decides whether
       * the stack inside it starts, so a job cannot be given the project's image with its
       * database switched off.
       *
       * Decided once for the sandbox rather than per exec, because one sandbox serves the
       * agent *and* the verification pass that runs the suite in it.
       */
      ...(wantsServices(job) ? {} : { services: false }),
      /**
       * The project's declared startup, present only for a job that is supposed to have
       * the stack — which is what makes this the half of the decision Ogun keeps. A
       * reviewer's container is never told the command exists, so there is nothing for its
       * image to skip and nothing it could fail to skip.
       *
       * Decided once for the sandbox rather than per exec, like `services` above and for
       * the same reason: one sandbox serves the agent *and* the verification pass that runs
       * the suite, and the suite is the half that cannot do without a database.
       */
      ...(servicesStart === undefined ? {} : { servicesStart }),
      image: process.env.OGUN_IMAGE_OVERRIDE ?? imageFor(job),
      // The project's answer, from the blob at the pinned base — not a constant, and not
      // anything the agent about to run in here could have written. `sandboxDowngrade`
      // has already refused the run if this is `false` and the sandbox needed it `true`,
      // so the throw inside `createSandbox` is the backstop rather than the message.
      allowSandboxDowngrade: downgrade.allow,
      /**
       * The project's own `env:`, already resolved. Pushed into the container ahead of
       * every variable Ogun sets — see `containerArgs`, where the ordering is the
       * containment and the `OGUN_*` refusal in `env.ts` is only the message.
       */
      ...(Object.keys(resolvedEnv.env).length === 0 ? {} : { env: resolvedEnv.env }),
      // Absent is not "unrestricted" — it resolves to the default allowlist for the
      // runtime, inside the sandbox (§4.6).
      ...(job.egress === undefined ? {} : { egress: job.egress }),
      /**
       * The connected applications this worker declared, and whose connection to use
       * (§4.13). Absent for every worker that did not write `connections:`, which is the
       * default and the point — a reviewer aimed at untrusted repository content must not
       * inherit a credentialed path to the project's issue tracker.
       *
       * `projectSlug` travels with it rather than being derived from the workspace path: a
       * connection is stored per project (ADR-0012), and the slug is the key. Deriving it
       * from a directory name is how a runner with two checkouts hands one project's
       * credential to the other's job.
       */
      ...(job.connections === undefined
        ? {}
        : { connections: job.connections, projectSlug: job.projectSlug }),
      /**
       * One gateway, owned by the runner process, handed to every job (ADR-0010). The
       * sandbox mints its own session from it and revokes it in `dispose()`, so what a
       * container gets is a token and an allowlist of its own rather than a share of
       * something global.
       */
      ...(config.gateway ? { gateway: config.gateway } : {}),
    })
    await sandbox.provision()

    const guestRoot = job.sandbox === 'worktree' ? workspace.path : GUEST_WORKSPACE
    const ctx = {
      prompt: composePrompt(job, guestRoot, skill.path, Boolean(upstream), history?.index.length ?? 0),
      ...(model ? { model } : {}),
      ...(fallbacks.length > 0 ? { fallbacks } : {}),
      ...(job.effort ? { effort: job.effort } : {}),
      workspace: guestRoot,
      outputFile: `${guestRoot}/.ogun-out/last-message.txt`,
      permissions: job.permissions as 'observer' | 'reviewer' | 'modifier',
    }

    /**
     * §5.2's `for round` shape, unwrapped (§9, phase 3).
     *
     * Only a modifier gets more than one. A reviewer's gate decides whether its findings
     * persist, and re-delivering a rejected findings document is a different feature with
     * a different failure mode — §5.2 has said "retry is a modifier concept" since it was
     * written. What bounds a modifier's rounds is `retryDecision`, not this number: the
     * cap is the backstop for a project whose suite is too cheap for the budget to bite.
     */
    const maxRounds = job.permissions === 'modifier' ? MAX_MODIFIER_ROUNDS : 1
    const parser = newParserState()
    let lastEvent: RunEvent | undefined
    /**
     * Why the runtime said it failed, as opposed to whatever it happened to leave on
     * stderr. Both runtimes report a structured reason and then exit non-zero, and the
     * stderr tail is frequently the more misleading of the two: codex prints
     * "Reading additional input from stdin…" on every invocation, so a run killed by a
     * 400 from the model API surfaced that line instead — pointing at §4.7's stdin
     * gotcha, which is fixed, rather than at the model name, which was wrong.
     */
    let reportedFailure: string | undefined

    /**
     * The runner's own voice on the timeline. There are now enough of these — extraction,
     * the suite, each lens with something to say, and the retry decision either way —
     * that spelling out the event envelope at every call site was the larger half of what
     * this function had become.
     */
    const note = (text: string, fields: Record<string, unknown> = {}): void => {
      flusher.push([
        {
          type: 'runner.note',
          ts: new Date().toISOString(),
          seq: nextSeq(parser),
          payload: { note: text, ...fields },
        },
      ])
    }

    /**
     * One model doing both jobs, in words, or `undefined` when two are. Computed here so
     * the condition the timeline turns on and the sentence it carries are the same
     * decision — a boolean beside prose is two things to keep in step, and the boolean
     * won last time.
     */
    const coincidence =
      job.permissions === 'modifier' ? reviewerCoincidenceNote(reviewer, model) : undefined

    /**
     * Recorded on every run, not only when something was copied. Which skill a run
     * actually got is the single most useful thing for explaining its behaviour later —
     * `project` means the repo's own, `builtin` means Ogun's, and the difference changes
     * what the agent read. Emitted here, before the agent starts, so the timeline shows
     * it in the order it happened.
     */
    flusher.push([
      {
        type: 'runner.note',
        ts: new Date().toISOString(),
        seq: nextSeq(parser),
        payload: {
          note: `skill ${skill.name} (${skill.origin}) at ${skill.path}`,
          skill: skill.name,
          origin: skill.origin,
          path: skill.path,
          injected: skill.injected,
        },
      },
      /**
       * That this run is not working on the tree the review was written against.
       *
       * On the timeline rather than only in the publisher's comment, and before the
       * agent's first turn, because it is the fact that explains everything after it: the
       * suite ran against the default branch's code as well as the agent's, and a failure
       * in a file the diff never touched is a real failure of the merged tree rather than
       * a mystery. `rebased` rides along as a field so a run can be found by it without
       * matching on prose.
       */
      ...(replay
        ? [
            {
              type: 'runner.note' as const,
              ts: new Date().toISOString(),
              seq: nextSeq(parser),
              payload: {
                note:
                  `replayed the pull request's ${replay.behind === 1 ? 'commit' : 'commits'} onto ` +
                  `"${replay.branch}" at ${replay.onto.slice(0, 12)} — the branch was ` +
                  `${replay.behind} commit${replay.behind === 1 ? '' : 's'} behind, and the ` +
                  'gates read the base this run is pinned to',
                rebased: true,
                onto: replay.onto,
                behind: replay.behind,
              },
            },
          ]
        : []),
      /**
       * Recorded whether or not history arrived. A review that ran without it is not
       * wrong, but it is a review that could not check what it already knows — and
       * "reported again because it could not tell" must be distinguishable later from
       * "reported again on purpose".
       */
      {
        type: 'runner.note',
        ts: new Date().toISOString(),
        seq: nextSeq(parser),
        payload: {
          note: historyNote,
          knownFindings: history?.index.length ?? 0,
          historyAvailable: Boolean(history),
        },
      },
      /**
       * What this run gave up, when it gave anything up — see `sandboxDowngrade`.
       *
       * On the timeline rather than only in the runner's log because the log belongs to
       * whoever was watching at the time, and the question "was this agent contained"
       * gets asked weeks later by somebody reading the run. `uncontained: true` rides
       * along as a field so it can be found without matching on prose.
       *
       * Emitted here, before the agent's first turn, so the record of what it could reach
       * precedes everything it did rather than trailing it.
       */
      ...(downgrade.notice
        ? [
            {
              type: 'runner.note' as const,
              ts: new Date().toISOString(),
              seq: nextSeq(parser),
              payload: { note: downgrade.notice, uncontained: true, sandbox: 'worktree' },
            },
          ]
        : []),
      /**
       * The reviewer and the worker resolving to one model, said out loud — see
       * `reviewerModel`.
       *
       * Only for a modifier, because only a modifier's patch is read by the review lens;
       * and only when both sides pinned something, because two absent pins are not a
       * claim about two models. It is not a warning and not a refusal: the codex router
       * has one model for both roles by account constraint, so this is the normal state
       * there, and the thing worth recording is that it *was* the state rather than that
       * somebody got away with something.
       *
       * `overlap` rides along beside `sameAsWorker` because the flag now covers two
       * claims of different strength — `exact` saw one name twice, `probable` inferred it
       * from an alias — and a reader filtering the timeline on a field should be able to
       * tell which it is without parsing the prose.
       */
      ...(coincidence !== undefined
        ? [
            {
              type: 'runner.note' as const,
              ts: new Date().toISOString(),
              seq: nextSeq(parser),
              payload: {
                note: coincidence,
                reviewerModel: reviewer.model,
                reviewerSource: reviewer.source,
                workerModel: model,
                sameAsWorker: true,
                overlap: reviewer.overlap,
              },
            },
          ]
        : []),
      /**
       * A `worktree` sandbox has no network namespace, so a worker that declared
       * `egress:` does not get it — the same silent-drop family as `requires:`, and the
       * one place it can still be said. The refusal above does not cover it: a *reviewer*
       * on a worktree needs no policy and reaches this line with its allowlist quietly
       * gone.
       */
      /**
       * The same silent-drop family as `egress:` above, one step louder.
       *
       * A `worktree` worker declaring `connections:` is refused by `workerSchema` and by
       * `createSandbox`, so this note is for the case a *container* worker's grant did not
       * produce a credential — which `connectionReader` warns about on the runner's log and
       * which the run timeline is the only place a reader will find weeks later. Recorded
       * as a positive fact when it *was* granted, so "this agent could call Linear" is
       * answerable from the run rather than from whatever the config says today.
       */
      ...(job.connections && job.sandbox !== 'worktree'
        ? [
            {
              type: 'runner.note' as const,
              ts: new Date().toISOString(),
              seq: nextSeq(parser),
              payload: {
                note:
                  `this worker was granted the connections [${job.connections.join(', ')}] — ` +
                  'the sandbox may call them through the gateway, which splices this ' +
                  "project's credential in on the host. The container holds a placeholder.",
                connections: job.connections,
              },
            },
          ]
        : []),
      ...(job.sandbox === 'worktree' && job.egress !== undefined
        ? [
            {
              type: 'runner.note' as const,
              ts: new Date().toISOString(),
              seq: nextSeq(parser),
              payload: {
                note:
                  "this worker declares `egress:`, and the worktree sandbox cannot apply it — " +
                  "there is no network namespace to confine. The agent reaches whatever this " +
                  'machine reaches. Use `sandbox: container` for the allowlist to mean anything.',
                egressApplied: false,
              },
            },
          ]
        : []),
      /**
       * The same family again: a worktree sandbox has no container, so there is no
       * entrypoint to run the project's `services.start` and the stack does not come up.
       *
       * Said rather than refused, because nothing here is new. A worktree modifier has
       * never had the project's image and so has never had its stack; its suite runs
       * against whatever this machine happens to be running, which is the deal
       * `allowSandboxDowngrade` agreed to. Refusing would break a configuration that works
       * today the moment its project declares a `services:` block. But it cannot be silent:
       * "the suite failed because there was no database" and "the suite failed" are the
       * same sentence from outside, and this is the only place the difference is knowable.
       */
      ...(job.sandbox === 'worktree' && servicesStart !== undefined
        ? [
            {
              type: 'runner.note' as const,
              ts: new Date().toISOString(),
              seq: nextSeq(parser),
              payload: {
                note:
                  `this project declares \`services.start: ${servicesStart}\`, and the ` +
                  'worktree sandbox has no container to run it in — the stack does not come ' +
                  'up for this run, and the suite meets whatever is already running on this ' +
                  'machine. Use `sandbox: container` for the declaration to take effect.',
                servicesStarted: false,
              },
            },
          ]
        : []),
    ])

    let output: unknown
    let usage: RunReport['usage']
    /** Set at the end of a round when there is to be another, and consumed by it. */
    let pending: { prompt: string; budgetMs: number } | undefined

    for (let round = 1; round <= maxRounds; round++) {
      rounds = round
      // Per round, not per run. A retry that exits non-zero without reporting a reason of
      // its own would otherwise be explained by the previous round's, which is a wrong
      // answer that reads like a right one.
      reportedFailure = undefined
      const roundCtx = pending ? { ...ctx, prompt: pending.prompt } : ctx
      /**
       * Resumed, not restarted (§5.2). The provider session carries the twenty minutes
       * this agent already spent reading the repository, and a retry that re-reads it
       * cold pays for that twice out of a budget it is already short of.
       *
       * The fallback is a fresh `start` with the original prompt *and* the feedback
       * concatenated, for a runtime that never reported a session id. It is worse — the
       * agent has to rediscover its own work from `git log` — and it is much better than
       * refusing the round, because the workspace still holds everything it did.
       */
      const argv =
        pending && parser.sessionId
          ? spec.resume(roundCtx, parser.sessionId)
          : spec.start(pending ? { ...ctx, prompt: `${ctx.prompt}\n\n${pending.prompt}` } : ctx)
      /**
       * A retry round is given an explicit timeout, and that is the whole of what keeps
       * the gate's share of the budget. `sandbox.exec` otherwise applies the sandbox's
       * own timeout, which is the *entire* `job.timeoutMs` — so a second round would be a
       * second full helping of a budget the first round already spent part of, and the
       * gate after it would find nothing left.
       */
      const handle = sandbox.exec(argv, pending ? { timeoutMs: pending.budgetMs } : undefined)
      for await (const line of handle.lines) {
        const events = spec.parseLine(line, parser)
        if (events.length === 0) continue
        lastEvent = events.at(-1)
        for (const e of events) {
          if (e.type === 'run.failed') reportedFailure = failureMessage(e.payload) ?? reportedFailure
        }
        flusher.push(events)
      }
      const { code, stderr } = await handle.done
      await flusher.flush()
      if (code !== 0) {
        /**
         * A stack that did not come up, said as a stack that did not come up.
         *
         * The container's entrypoint exits `SERVICES_START_EXIT_CODE` when the project's
         * declared `services.start` fails, before the agent's process is reached. Without
         * this branch the run would be reported as `claude exited 97` with whatever the
         * failing stack happened to print — which names the right text and the wrong
         * subject, and sends a person to look at the agent. Naming the command is the whole
         * point of the exercise: the alternative, and what this feature exists to remove,
         * is finding out fifteen minutes later from a suite that could not connect.
         */
        const why =
          code === SERVICES_START_EXIT_CODE && servicesStart
            ? `the project's \`services.start\` command failed before the agent ran: ` +
              `\`${servicesStart}\`. Nothing was graded — the stack this job's suite needs ` +
              `never came up.\n${stderr.slice(-1500)}`
            : reportedFailure
              ? `${job.runtime} exited ${code}: ${reportedFailure}`
              : `${job.runtime} exited ${code}: ${stderr.slice(-1500)}`
        /**
         * The first round crashing is a failed run — nothing has been graded and there is
         * nothing to report but the crash. A *retry* crashing must not be, and the
         * difference is the point: the previous round's patch is already on disk and its
         * verdict is already in hand, and failing here would throw both away to report a
         * resume that did not start. So the loop ends and the run is reported as the last
         * round that finished, which is the state the patch file on disk actually
         * describes.
         */
        if (round === 1) return await fail(why)
        note(`the retry round did not complete: ${why}. Reporting round ${round - 1}.`, {
          round,
          retryFailed: true,
        })
        rounds = round - 1
        break
      }
      if (parser.sessionId) await cp.started(job.runId, { sessionId: parser.sessionId })
      /**
       * Accumulated across rounds rather than read off the last one.
       *
       * Each round ends with its own `result` event carrying that round's usage, so a
       * report built from `lastEvent` alone would charge a two-round run at the price of
       * its retry — and the retry is the cheap one, because the expensive reading
       * happened in round one. Under-reporting cost is the wrong direction to be wrong in
       * on a system whose entire premise is a subscription somebody is spending
       * (principle 1).
       */
      usage = addUsage(usage, usageFrom(lastEvent))

      // The agent may have created files; stage them or the grounding check will call a
      // real new file a hallucination (§5.3).
      await stageAll(workspace.path).catch(() => undefined)

      let raw: string | null
      try {
        raw = await sandbox.readFile(OUTPUT_PATH)
      } catch (err) {
        // A symlinked or oversized output is an attempt to make the host read something
        // it should not. That ends the run; it is not a gate failure to be graded.
        return await fail(err instanceof Error ? err.message : String(err))
      }
      output = raw === null ? undefined : safeJsonParse(raw)

      /**
       * The crossing (ADR-0005). A modifier's work exists only as commits in a clone this
       * function deletes in its `finally`, and the container had no remote to put it
       * anywhere else — so if it is not extracted here it is gone, and the run reads as an
       * agent that did nothing.
       *
       * **Before the gate, which is the reverse of where this sat.** The gate now runs the
       * project's suite in the same workspace, and a suite writes: `node_modules/.cache`,
       * `coverage/`, `.pytest_cache`, a compiled `dist/` — verified by running one against
       * a modifier's read-write mount, which left `node_modules/.cache/suite-artifact` in
       * the tree. Extraction begins with `git add -A`, so anything the suite dropped and
       * the repo does not ignore would be committed under "work the agent left
       * uncommitted" and published in the pull request. The patch has to be the agent's
       * work, so it is taken before anything else touches the tree.
       *
       * Nothing is lost by the swap: extraction commits what the agent left but does not
       * change a file in the worktree, so the suite still runs against exactly the tree the
       * agent produced. A patch written for a run the gate then rejects is not waste
       * either — the run records the patch and refuses to call it ready, and the person
       * reading the failure wants to see the diff that failed.
       *
       * **Once per round, to the same file, on purpose.** The workspace is never reset
       * between rounds (§5.2), so `base..HEAD` grows: round two's mbox contains round
       * one's commits and then some. It supersedes rather than competes, which is why
       * there is one `changes.patch` per run rather than one per round, and why a retry
       * that crashes before extracting leaves the previous round's artefact intact and
       * correct.
       *
       * The patch is written under `scratch/patches`, outside the workspace, because the
       * workspace is deleted in this function's `finally`. Nothing prunes that directory
       * yet — the same gap transcripts already have, and the natural place to close it is
       * the publisher, which is the step that knows a patch has been consumed.
       */
      if (job.permissions === 'modifier') {
        change = await extractPatch({
          workspace: workspace.path,
          baseSha: workspace.sha,
          destDir: join(config.scratch, 'patches', job.runId),
        })
        note(describeExtraction(change), {
          round,
          filesChanged: change.filesChanged,
          commits: change.commits,
          ...(change.patch ? { patchRef: change.patch.ref, bytes: change.patch.bytes } : {}),
        })
        if (change.unextractable) {
          /**
           * Loud, and with the file count kept: a modifier whose work cannot be published
           * is a broken factory, not a quiet night. Running the suite first would spend
           * the rest of the budget grading work that cannot leave this machine either way.
           *
           * No retry, on the same grounds `admission.ts` puts a project's missing test
           * command ahead of the failure breaker. An agent that rewrote history or
           * committed a build directory has produced a fact about this run, not a
           * question — and the second half of that fact is that the workspace it would
           * retry *in* is the one it just broke.
           */
          return await fail(change.unextractable, [], { change: changeRecord(change) })
        }
      }

      /**
       * The gate's input, named rather than written twice, because the gate is now asked
       * for in two halves with a publish between them. See `only` in `verify.ts` for why
       * the split is a split and not a callback.
       */
      const gateInput: VerifyInput = {
        config: job.verify ? verifySchema.parse(job.verify) : undefined,
        permissions: job.permissions as 'observer' | 'reviewer' | 'modifier',
        output,
        knownPaths: await trackedPaths(workspace.path),
        lineCountOf: (path) => countLines(workspace.path, path),
        sandbox,
        ...(testCommand ? { testCommand } : {}),
        ...(change?.facts ? { patch: change.facts } : {}),
        deadline,
        round,
        /**
         * The alternate gate, present only for the worker admitted without an image
         * (ADR-0016). Its presence is what swaps `project-image` in for `tests`, so this
         * spread is load-bearing rather than decorative: drop it and a bootstrap job is
         * held to a tests lens with no command, which refuses.
         *
         * The candidate tag is keyed on the run, never on the project alone — see
         * `candidateImage` for why an image built out of an unmerged patch must not become
         * the one the next modifier is verified in.
         */
        ...(job.bootstrap
          ? {
              bootstrap: {
                workspace: workspace.path,
                tag: candidateImage(job.projectSlug, job.runId),
                builder: (config.imageBuilder ?? dockerBuilder)(),
                previous: {
                  image: hadImage,
                  ...(testCommand ? { testCommand } : {}),
                },
              },
            }
          : {}),
        /**
         * What an agent lens needs to be an agent (§4.10). Handed in rather than
         * resolved inside the gate, because the runtime and the sandbox are the two
         * things `runVerifyGate` is deliberately given rather than allowed to build —
         * and a test that drives the gate without them gets a lens that *refuses* rather
         * than one that quietly passes. See `reviewCheck`.
         *
         * Whatever `reviewerModel` decided, which is never `job.model` unless a person
         * wrote it there by hand. A patch graded by the model that wrote it is the cheap
         * half of a second opinion and the wrong half: §4.7 puts the strong model on
         * judgment for exactly this reason, and the whole reason a modifier can afford it
         * is that this runs once at the end rather than for the length of the round.
         */
        agentLens: {
          spec,
          ...(reviewer.model ? { model: reviewer.model } : {}),
          guestRoot,
          baseSha: workspace.sha,
        },
        /**
         * An agent lens's own turns, on the run's timeline, tagged with the lens that
         * produced them.
         *
         * Sequenced from *this* run's parser rather than the lens's own, so the review
         * interleaves with the round it judged in the order it happened; the lens keeps a
         * separate parser state internally so that its `sessionId` never overwrites the
         * one a retry resumes into (see `runReviewLens`). Without the tag, a reader of
         * the timeline would find a second agent talking about the diff in the first
         * person and no way to tell it from the one that wrote it.
         */
        onLensEvent: (events) => {
          flusher.push(
            events.map((e) => ({
              ...e,
              seq: nextSeq(parser),
              payload: { ...e.payload, lens: 'review' },
            })),
          )
        },
      }

      /**
       * The deterministic half of the gate, which for a modifier ends with the project's
       * own suite. A patch that does not get past here is not published — that is the
       * first of the four decisions this ordering was settled on, and it is the reason
       * this half is still called a gate while the half below it is not.
       */
      const proved = await runVerifyGate({ ...gateInput, only: 'tool' })
      const refused = proved.gates.some((g) => !g.passed)

      /**
       * **The draft, here, between the two halves of the gate.**
       *
       * This is the step that moved, and a reader arriving with the old model of this file
       * should know what has *not* moved with it. The report still comes before anything
       * is recorded and before anything is called ready; what happens here is a branch and
       * a draft pull request on GitHub and nothing else — no `changes` row, no outcome, no
       * claim. ADR-0009's rule was that "publishing before reporting would mean deciding
       * on the runner's own claim, which is the claim the gate exists to overrule", and a
       * draft decides nothing: it is the work being visible while it is still being argued
       * with. The decision the gate exists to overrule is "this is ready to read", and
       * that one is still taken after the report, by `markReady`, on the outcome the
       * control plane recorded rather than on the one this process proposed.
       *
       * What the owner bought for that is a review that improves work instead of
       * withholding it. Before this, a patch the review refused was `changes-requested`
       * with no pull request anywhere: the agent's commits died in a scratch directory and
       * the only artefact was a sentence saying somebody's patch needed work, with nothing
       * to read. Now the refusal is a round that pushes to the same branch, and the worst
       * case is a draft with the review's complaint on it — which is a thing a person can
       * take over.
       *
       * Not on the revision path, which is the one case where early is pointless: a
       * `changeRequest` run already has a pull request, that pull request is the artefact,
       * and pushing to it before the review has finished would tell a reviewer who is
       * waiting on the thread that they have been answered by work that may be about to
       * change again. Those runs publish after the report exactly as they always did.
       */
      if (!refused && change?.patch && !job.changeRequest) {
        draft =
          (await publishDraft({
            cp,
            flusher,
            parser,
            job,
            ...(localPath ? { localPath } : {}),
            scratch: config.scratch,
            patchRef: change.patch.ref,
            baseSha: change.baseSha,
            ...(policies ? { policies } : {}),
            tests: { run: proved.tests?.ran, passed: proved.tests?.passed },
            remote: (config.publishRemote ?? githubCli)(),
            round,
            ...(draft ? { alreadyPublished: draft } : {}),
            /**
             * Whether the half below is going to run a review, which decides one sentence
             * of the pull request body. Read off the worker's own `expectations` here
             * rather than inside the publisher, which is the arrangement `TESTS_LENS`
             * already uses two screens up: this file is the one that knows which lens is
             * which, so a renamed lens breaks here, in the package that renamed it.
             */
            ...(gateInput.config?.expectations.some((e) => e.name === REVIEW_LENS)
              ? { awaitingReview: true }
              : {}),
            ...(proved.image?.built && proved.image.command && proved.tests?.passed
              ? {
                  bootstrap: {
                    image: candidateImage(job.projectSlug, job.runId),
                    command: proved.image.command,
                    buildSeconds: Math.round((proved.image.durationMs ?? 0) / 1000),
                    suiteSeconds: Math.round((proved.tests.durationMs ?? 0) / 1000),
                  },
                }
              : {}),
          })) ?? draft
      }

      /**
       * And the agent half, unless the first one already has its answer. Skipped on a
       * refusal for the reason the single call returned early on one: a lens grading a
       * patch the suite has already rejected is a model round spent reaching a conclusion
       * that is in hand.
       *
       * `draft` is deliberately not cleared when a second round's push is refused — a
       * round whose push failed keeps the previous round's pull request, because that is
       * what is on the remote and what the record has to point at.
       */
      verdict = refused
        ? proved
        : combineOutcomes(proved, await runVerifyGate({ ...gateInput, only: 'agent' }))
      /**
       * Only when the *tests* lens produced it. A bootstrap run also fills `verdict.tests`
       * — its suite really did run, inside the image the patch proposes — but the sentence
       * describing it belongs to the `project-image` lens, which says what was built as
       * well as what was run, and the loop below already puts that on the timeline. Two
       * notes about one suite would read as two suite runs.
       */
      if (verdict.tests && verdict.gates.some((g) => g.name === TESTS_LENS)) {
        note(describeTests(verdict), {
          round,
          testsRun: verdict.tests.ran,
          testsPassed: verdict.tests.passed,
        })
      }
      /**
       * Every other lens that had something to say, on the timeline, whether it passed or
       * failed. Gate results are not persisted as rows — a failure reaches the ledger
       * folded into `runs.detail`, and a *pass* with a detail reaches it nowhere at all.
       * That is fine for `schema` and `grounded`, which have nothing to say when they
       * pass, and not fine for the modifier lenses: "this patch edits the file that
       * decides how it is judged" is a passing verdict whose whole value is that a person
       * reads it before they read the diff.
       */
      for (const gate of verdict.gates) {
        if (gate.name === TESTS_LENS || !gate.detail) continue
        note(`${gate.name}: ${gate.detail}`, { round, gate: gate.name, passed: gate.passed })
      }

      if (job.permissions !== 'modifier') break
      if (!verdict.gates.some((g) => !g.passed)) break

      const decision = retryDecision({
        round,
        maxRounds,
        permissions: 'modifier',
        gates: verdict.gates,
        tests: verdict.tests,
        ...(verdict.review ? { review: verdict.review } : {}),
        ...(verdict.image ? { image: verdict.image } : {}),
        remainingMs: deadline - Date.now(),
      })
      // Said whichever way it went. "This patch was refused and nobody tried again" is
      // the sentence a person needs, and it is the one an unrecorded decision loses.
      note(decision.reason, { round, retrying: decision.retry })
      if (!decision.retry) break

      /**
       * The gate just ran the project's suite in this workspace, and a suite writes into
       * the tree it is run against. Anything it left would be committed by the next
       * round's extraction as the agent's own work, so it goes before the agent is let
       * back in — and a suite that modified *tracked* content ends the loop instead,
       * because the alternative is running the agent's own `.gitattributes` filters on
       * the host to put them back (see `sweepGateArtifacts`).
       */
      const swept = await sweepGateArtifacts(workspace.path)
      if (swept.dirty.length > 0) {
        note(
          `no second attempt after all: running \`${gateCommand}\` modified tracked files ` +
            `(${swept.dirty.slice(0, 5).join(', ')}), so a retry could not tell this ` +
            "project's suite output from the agent's work",
          { round, dirty: swept.dirty.length },
        )
        break
      }
      if (swept.removed.length > 0) {
        note(`removed ${swept.removed.length} file(s) the suite left in the tree`, {
          round,
          removed: swept.removed.slice(0, 20),
        })
      }

      pending = {
        prompt: retryPrompt({
          round: round + 1,
          maxRounds,
          gates: verdict.gates,
          agentBudgetMs: decision.agentBudgetMs,
          reserveMs: decision.reserveMs,
          guestRoot,
          outputPath: OUTPUT_PATH,
          // A bootstrap round is told something different about what it can check for
          // itself, which is nothing — see `retryPrompt`.
          ...(job.bootstrap ? { bootstrap: true } : {}),
        }),
        budgetMs: decision.agentBudgetMs,
      }
    }

    /**
     * Unreachable while `maxRounds >= 1` and every early exit above returns rather than
     * breaks — kept because the alternative to an impossible branch here is a reachable
     * one where the report is assembled from a verdict nobody produced.
     */
    if (!verdict) return await fail('the run finished without the verify gate ever running')

    const transcriptRef = await writeTranscript(config, job, workspace.path)

    /**
     * Re-adjudication's host-side half (§4.11), computed here and not by the agent.
     *
     * `evidence` is the cited code as the runner reads it off this tree; it becomes a
     * dismissal's anchor the day somebody dismisses the finding. `dismissalChecks` says
     * whether each dismissal already standing is still about code that exists here, which
     * is what stops a dismissal being permanent by accident.
     *
     * Both run after the gate rather than before, so a run whose output failed the schema
     * check does not spend file reads on findings the control plane is about to refuse —
     * and `gatherEvidence` re-parses the document itself rather than trusting the gate,
     * because a worker may legitimately skip the schema lens (§4.10).
     *
     * Neither is fatal. Losing evidence costs a dismissal made tomorrow its anchor; losing
     * the checks leaves tonight's dismissals standing on nobody having looked, which the
     * control plane records on every suppression it writes. A review that refuses to
     * finish reports nothing at all, and that is the worse outcome (§4.11).
     */
    const evidence = await gatherEvidence(workspace.path, output).catch(() => [])
    const dismissalChecks = await checkDismissals(workspace.path, history?.bases ?? []).catch(
      () => [],
    )

    /**
     * On the timeline, because suppression's whole effect is an absence and the run that
     * produced it should be able to account for itself without a database query. A night
     * that checked no dismissals because none reached it reads differently from one that
     * checked eleven and found them all intact.
     */
    if ((history?.bases?.length ?? 0) > 0 || dismissalChecks.length > 0) {
      const moved = dismissalChecks.filter((c) => c.basis === 'moved').length
      note(
        `dismissals: checked ${dismissalChecks.length} of ${history?.bases?.length ?? 0} ` +
          `anchored dismissal(s); ${moved} no longer describe code in this tree`,
        { checked: dismissalChecks.length, lapsedBases: moved },
      )
    }

    /**
     * The node's own answer to whether the work it was handed should go ahead (§4.13).
     *
     * Read straight back out of the document the agent wrote, with the schema rather than
     * a cast: this is the one field in the report whose value stops the rest of a cycle,
     * and reading it off an unvalidated `any` would make a malformed block mean "admit"
     * by way of `undefined`. A document with no `scope` — every reviewer and every
     * modifier — leaves this undefined and the run is graded exactly as it was before.
     */
    const scope = findingsDocumentSchema.safeParse(output).data?.scope

    const report: RunReport = {
      runId: job.runId,
      /**
       * `dispatched` means exactly "there is a patch waiting for the publisher" (§5.2).
       * A modifier that changed nothing is `approved` — it ran, the gate was satisfied,
       * and it decided nothing needed doing. Filing that as `dispatched` would put an
       * empty change in front of whoever built the PR step next.
       *
       * A decline outranks a patch, and the ordering is not an accident. The two together
       * should be impossible — a scope evaluator runs on a read-only mount and produces no
       * commits — but if it ever happens, it is a node that said "this should not be
       * attempted" and then attempted it, and reading that as `dispatched` would open a
       * draft pull request out of work its own author disowned. The `changes` row is still
       * written; what it does not become is a publication.
       */
      outcome: scope?.verdict === 'decline' ? 'declined' : change?.patch ? 'dispatched' : 'approved',
      /**
       * On the run row, so the reason is beside the outcome wherever a run is listed
       * rather than only in the coverage ledger. `finalizeRun` prefers this over its own
       * gate summary, and there is no gate summary to lose here: a declined run's gates
       * all passed.
       */
      ...(scope?.verdict === 'decline' ? { detail: scope.reason } : {}),
      durationMs: Date.now() - startedAt,
      rounds,
      ...(usage ? { usage } : {}),
      /**
       * The *final* round's verdict, and only that one. Folding a rejected earlier round
       * into this array would derive the whole run down to `changes-requested` in
       * `finalizeRun`, which reads any failed gate as the gate's answer — so a run that
       * was retried and then passed would report as a run that failed. What the earlier
       * rounds were is `rounds` above and the timeline below, where the rejection and the
       * decision to retry are recorded in the order they happened.
       */
      gates: verdict.gates,
      ...(output !== undefined ? { findings: output as never } : {}),
      evidence,
      dismissalChecks,
      ...(change ? { change: changeRecord(change, verdict.tests) } : {}),
      /**
       * The reason travels with the ledger row, which is what makes "what did Ogun decline
       * last night, and why" one look at the coverage page rather than a run detail
       * somebody has to know to open. An *admit* is `clean`: the evaluator looked and found
       * no reason to stop, which is the same shape of result as a reviewer finding nothing.
       */
      coverage:
        scope?.verdict === 'decline'
          ? { outcome: 'declined', reason: scope.reason }
          : { outcome: change?.patch ? 'changed' : 'clean' },
      artifacts: [
        ...(transcriptRef ? [{ kind: 'transcript', ref: transcriptRef }] : []),
        // Both records, and they answer different questions: `artifacts` is "what files
        // did this run leave on disk", which the run page lists; `changes` is "what did
        // this run do to the code", which the publisher reads (§4.4).
        ...(change?.patch
          ? [{ kind: 'patch', ref: change.patch.ref, bytes: change.patch.bytes }]
          : []),
      ],
    }
    const result = (await cp.report(report)) as { outcome?: RunOutcome }
    const recorded = result.outcome ?? 'approved'

    /**
     * Report first, then record and decide. Never the other way round, and this is the
     * ordering the whole step hangs on.
     *
     * Record-then-report fails in the one direction nothing can recover from: the branch
     * and the pull request are on GitHub, and if the report call then fails — the control
     * plane is restarting, the token expired, the box lost its network — there is a live
     * pull request with no `changes` row, no run outcome, and nothing in the database that
     * knows either exists. The next thing to look at that project sees a modifier that
     * never finished, and a person finds the branch by accident.
     *
     * This order fails to a `changes` row with a null `branch`, which is a state the
     * schema already has a name for and the run detail page already shows: work that
     * exists and is not published. It is visible, it is inspectable — the patch is still
     * on disk — and it is the state a retry would start from anyway.
     *
     * It also puts the gate in the right place. `result.outcome` is what the control plane
     * *recorded*, not what this runner proposed, and the two differ exactly when a gate
     * failed: `finalizeRun` derives a `dispatched` with a failed gate down to
     * `changes-requested`. Deciding before reporting would mean deciding on the runner's
     * own claim, which is the claim the gate exists to overrule.
     *
     * **A draft pull request now goes up before all of this, and that is not the thing
     * the paragraphs above forbid.** The step that moved is in the round loop (see
     * `publishDraft`) and it makes no claim: it pushes a branch and opens a draft, records
     * nothing, and asks the control plane for nothing. Everything the ordering protects
     * stays here — the `changes` row is written by the report, the branch is recorded
     * after it, and whether the work is *ready for review* is decided from `recorded`,
     * which is the control plane's answer and not this process's. The `/published` route
     * enforces the half that matters from the other side: it refuses a run that has not
     * reported, so a runner cannot record a publish it has not accounted for.
     *
     * What the draft costs is a window — between the push and this line, a pull request
     * exists that the database has not heard of — and it is the price of the owner's
     * decision that work in progress should be visible. The window is bounded by the
     * review and any retry round rather than by milliseconds, the pull request carries
     * this run's id in its body, and `fail` closes the crash case by reporting the patch
     * and the branch together.
     */
    if (change?.patch) {
      const reviewGate = verdict.gates.find((g) => g.name === REVIEW_LENS)
      await publishIfReady({
        cp,
        flusher,
        parser,
        job,
        outcome: recorded,
        ...(localPath ? { localPath } : {}),
        scratch: config.scratch,
        patchRef: change.patch.ref,
        baseSha: change.baseSha,
        ...(policies ? { policies } : {}),
        tests: { run: verdict.tests?.ran, passed: verdict.tests?.passed },
        remote: (config.publishRemote ?? githubCli)(),
        /**
         * The draft the rounds left behind, which is what this step has to finish rather
         * than repeat. Absent on a revision — those publish from here as they always have
         * — and absent when the loop never got to publish one, which the loop has already
         * said on the timeline.
         */
        ...(draft ? { draft } : {}),
        /**
         * That the branch was replayed before any of this, so the comment the revision
         * leaves on the pull request can say so. Absent on a branch that was already up to
         * date, and absent on every path that is not a revision.
         */
        ...(replay ? { rebasedOnto: replay } : {}),
        /**
         * The agent lens's verdict, so the review that let this patch through is on the
         * pull request it let through rather than only in `runs.detail` — a judgement
         * nobody can see may as well not have happened.
         *
         * Found by name here and not inside the publisher, which is the arrangement
         * `TESTS_LENS` already uses two screens up: this file is the one that knows which
         * lens is which, so a renamed lens breaks here, in the package that renamed it,
         * instead of silently publishing pull requests with nothing on them. Absent for
         * every worker that declared no `review` expectation, which is most of them, and
         * `postReview` keeps those silent.
         *
         * The *last* round's gate, because `verdict` is the last round's verdict — the
         * same reason `runReportSchema.gates` carries only that one. The review that
         * matters is the one that approved the patch being published; an earlier round's
         * refusal is on the timeline where it happened, and on a pull request it would be
         * a complaint about commits that are not there.
         */
        ...(reviewGate ? { review: reviewGate } : {}),
        /**
         * What the pull request has to say instead of "the project's suite passed on this
         * tree", and the step nothing else would ever tell whoever merges it: build the
         * image (§4.6, ADR-0016). Built from the gate's own measurements rather than from
         * anything read again — the workspace is about to be deleted, and this is the last
         * moment either number exists.
         */
        ...(verdict.image?.built && verdict.image.command && verdict.tests?.passed
          ? {
              bootstrap: {
                image: candidateImage(job.projectSlug, job.runId),
                command: verdict.image.command,
                buildSeconds: Math.round((verdict.image.durationMs ?? 0) / 1000),
                suiteSeconds: Math.round((verdict.tests.durationMs ?? 0) / 1000),
              },
            }
          : {}),
      })
    }

    /**
     * A reviewer's answer goes on the pull request it reviewed (§4.13).
     *
     * After the report, for the same reason the publish is after the report and a
     * stronger one: the comment is the only thing here that leaves this machine and lands
     * somewhere a stranger can read it, and `publishReview` refuses to post unless the
     * control plane *recorded* the run as approved. A reviewer whose findings the gate
     * threw away must not have its prose on somebody's pull request.
     *
     * A sibling of the `change?.patch` branch above rather than a mode inside it: a review
     * needs no checkout, no worktree, no branch and no cap, and the two paths share only
     * the credential seam. See `publish-review.ts`.
     */
    if (job.review) {
      await publishReview({
        remote: githubCli(),
        review: job.review,
        document: output,
        workerName: job.workerName,
        runId: job.runId,
        // Resolved, not declared: the footer names what actually read the diff, which
        // differs from the config whenever it names an alias or something the account
        // cannot serve.
        ...(resolveModel(job.runtime, job.model)
          ? { model: resolveModel(job.runtime, job.model) as string }
          : {}),
        runtime: job.runtime,
        outcome: recorded,
        note,
      })
    }

    return recorded
  } catch (err) {
    return await fail(err instanceof Error ? err.message : String(err))
  } finally {
    await flusher.flush().catch(() => undefined)
    await sandbox?.dispose().catch(() => undefined)
    if (process.env.OGUN_KEEP_WORKSPACES !== '1') await cleanup?.().catch(() => undefined)
  }
}

/**
 * The job already carries its prompt — often as short as "Use the
 * staging-error-reviews skill." (§5.1). All this adds is where to put the answer,
 * because the CLI owns the format and the agent must not free-hand it (§4.10).
 */
function composePrompt(
  job: ClaimedJob,
  guestRoot: string,
  skillPath: string,
  hasUpstream: boolean,
  knownFindings: number,
): string {
  return [
    job.prompt,
    '',
    ...(hasUpstream
      ? [
          `What the workers before you produced is at ${guestRoot}/${INPUT_PATH}, including`,
          'the ones that found nothing and the ones that failed. Read it first — it is your',
          'input, not the repository.',
          '',
        ]
      : []),
    /**
     * Said, because a file nobody is told about is a file nobody reads.
     *
     * Pointed at rather than summarised: the brief above already carries the comments in
     * prose, and repeating them here would be the same words twice with two chances to
     * disagree. What this adds is that there is a *diff* — the thing an inline comment
     * is about, which the checkout alone does not distinguish from the base.
     */
    ...(job.changeRequest
      ? [
          `The pull request you are revising is at ${guestRoot}/${CHANGE_REQUEST_PATH}: its`,
          'own diff, and every comment with the file and line it points at. The comments are',
          'in your instructions above too; the diff is only here.',
          '',
        ]
      : []),
    ...(knownFindings > 0
      ? [
          `This project's inbox already holds ${knownFindings} finding(s). The index is at`,
          `${guestRoot}/${HISTORY_INDEX_PATH} — read it before you choose a surface, so you do`,
          'not spend the run re-reporting something already known.',
          '',
          `Full write-ups are one file per finding under ${guestRoot}/${HISTORY_DIR}/, nested by`,
          'fingerprint, so `<area>/<surface>/` is every finding on that surface. Open only the',
          'ones you need. Reading all of them will anchor you to the last reviewer\'s framing,',
          'which is the opposite of the job.',
          '',
        ]
      : []),
    // The skill is named by path as well as by name. Claude Code can resolve it from
    // .claude/skills natively, but codex has no skill concept, so without this the
    // prompt is a reference to something the runtime cannot look up.
    `That skill is at ${guestRoot}/${skillPath}/SKILL.md — read it first, along with any`,
    'files it points to under references/. It defines the mission, the evidence standard,',
    'and the severity scale for this run.',
    '',
    /**
     * A modifier is told how its work leaves, because the shape of this sandbox is not the
     * shape it expects. There is no remote and no credential here (ADR-0005), and an agent
     * that spends its round trying to push learns that the hard way with nothing to show
     * for it.
     *
     * The uncommitted case is stated rather than left implicit: the runner collects it
     * either way, so silence would be safe — but an agent that knows its message becomes
     * the pull request writes a better one than an agent that thinks committing is
     * bookkeeping.
     */
    ...(job.permissions === 'modifier'
      ? [
          'Commit your work in this workspace with `git commit`. The message is what a',
          'person reviewing the pull request reads first, so write it for them.',
          '',
          'This workspace has no git remote and no credential, by design: you cannot push',
          'and there is nothing to push to. The runner extracts your commits as a patch',
          'after you exit and the host opens the pull request. Anything you leave',
          'uncommitted is collected too, but under a commit that says nobody wrote a',
          'message for it — which is a worse pull request, not a lost one.',
          '',
          `If there is something a reader needs that is not code, run \`ogun findings write\``,
          `to ${guestRoot}/${OUTPUT_PATH} with an empty findings array and your note.`,
        ]
      : [
          `Write your findings to ${guestRoot}/${OUTPUT_PATH} by running \`ogun findings write\`.`,
          'Do not hand-write that file and do not invent a format — the CLI owns the schema.',
          'If you looked and found nothing, still write the file with an empty findings array:',
          'a clean result and a run that never happened are different facts.',
        ]),
  ].join('\n')
}

/**
 * The wire shape of an extraction: the durable facts, without the host-only detail.
 *
 * The test outcome rides on the change rather than being derived from the gate list
 * downstream, because the gate reports one bit and the record needs two — and because
 * the control plane would otherwise have to recognise a lens by name to fill in a column
 * (§4.4). Omitted entirely when the gate produced no verdict, so `null` in the column
 * keeps meaning "nobody said" rather than "no".
 */
const changeRecord = (
  change: PatchExtraction,
  tests?: VerifyOutcome['tests'],
): RunReport['change'] => ({
  baseSha: change.baseSha,
  filesChanged: change.filesChanged,
  ...(change.patch ? { patchRef: change.patch.ref } : {}),
  ...(tests ? { testsRun: tests.ran, testsPassed: tests.passed } : {}),
})

/**
 * The runner's own voice on the timeline, for the two publishers below.
 *
 * Extracted rather than copied a third time: both of them say something on every path,
 * and a modifier that produced a patch and no pull request is the single most confusing
 * thing this system can do — silence is what makes it confusing rather than merely
 * disappointing.
 */
const timelineNote =
  (flusher: EventFlusher, parser: ReturnType<typeof newParserState>) =>
  (text: string, fields: Record<string, unknown> = {}): void => {
    flusher.push([
      {
        type: 'runner.note',
        ts: new Date().toISOString(),
        seq: nextSeq(parser),
        payload: { note: text, ...fields },
      },
    ])
  }

/**
 * The draft, opened from inside the round loop, and the one publish that happens before
 * the run has been reported.
 *
 * ### What it is allowed to be, and what it is not
 *
 * It pushes a branch and opens a draft pull request. It records nothing, it tells the
 * control plane nothing, and it says nothing about whether the work is any good — see the
 * call site for why that is what keeps ADR-0009's ordering intact. Everything that is a
 * *claim* is still after the report: the `changes` row, and `markReady`.
 *
 * ### What it is gated on
 *
 * The tests lens, and only the tests lens, because at this point in the round that is the
 * whole of what has judged the patch. `publishPatch` is handed `outcome: 'unreported'` and
 * then applies every other gate it has always applied — the policy at the pinned base,
 * the cap, the default-branch refusal, the collision rule — so what this changes is the
 * question "has the control plane recorded a publishable outcome", which cannot be asked
 * yet, and nothing else.
 *
 * ### A second round
 *
 * Called once per round, and from the second round on it is handed `alreadyPublished` and
 * updates the pull request the first round opened instead of minting a second one. That is
 * the whole reason the draft's identity is carried in the run's own memory: the record
 * that would otherwise answer "is this branch mine" is written after the report, and the
 * report is after the last round.
 *
 * ### A failure here cannot fail the run
 *
 * Wrapped for the reason `publishIfReady` is: a `gh` that is not installed, a remote that
 * refused the push, or a bug in the publisher must end as a note on the timeline. Thrown
 * from here it would unwind into the outer `catch` and report a *graded* round as an
 * error, throwing away a patch that is on disk and a verdict that is in hand.
 *
 * `undefined` means there is no draft — refused, or it failed — and the caller keeps
 * whatever a previous round left, because that is what is on the remote.
 */
async function publishDraft(input: {
  cp: ControlPlane
  flusher: EventFlusher
  parser: ReturnType<typeof newParserState>
  job: ClaimedJob
  /** Absent when this runner has no checkout of the project — see below. */
  localPath?: string
  scratch: string
  patchRef: string
  baseSha: string
  policies?: PinnedPolicies
  /** What the tests lens said, which is the gate this publish answers to. */
  tests: { run?: boolean; passed?: boolean }
  bootstrap?: { image: string; command: string; buildSeconds: number; suiteSeconds: number }
  awaitingReview?: boolean
  /** This run's own previous round, when it published one. */
  alreadyPublished?: { branch: string; url: string; headSha: string }
  remote: PublishRemote
  /** For the timeline, so "pushed again" can be read as the round it was. */
  round: number
}): Promise<{ branch: string; url: string; headSha: string } | undefined> {
  const note = timelineNote(input.flusher, input.parser)

  if (!input.localPath) {
    note(
      `not published: this runner has no local checkout of "${input.job.projectSlug}", and a ` +
        `branch is pushed from a worktree of one. The patch is kept at ${input.patchRef}.`,
      { round: input.round },
    )
    return undefined
  }

  try {
    const published = await publishPatch({
      repo: input.localPath,
      scratch: input.scratch,
      runId: input.job.runId,
      workerName: input.job.workerName,
      ...(resolveModel(input.job.runtime, input.job.model)
        ? { model: resolveModel(input.job.runtime, input.job.model) as string }
        : {}),
      runtime: input.job.runtime,
      defaultBranch: input.job.projectDefaultBranch,
      // Names the branch, in front of the subject. Absent on a scheduled or manually
      // triggered run, which answers to no ticket.
      ...(input.job.ticket ? { ticket: input.job.ticket } : {}),
      baseSha: input.baseSha,
      patchRef: input.patchRef,
      /**
       * There is no outcome yet, which is the point of being here rather than after the
       * report. See `publishPatch`'s own `outcome` for why that is a value rather than an
       * absence.
       */
      outcome: 'unreported',
      tests: input.tests,
      ...(input.policies ? { policies: input.policies } : {}),
      ...(input.bootstrap ? { bootstrap: input.bootstrap } : {}),
      ...(input.awaitingReview ? { awaitingReview: true } : {}),
      /**
       * Which branch a second round pushes to, and the commit it must still be at. Never
       * recomputed from the subject — see `alreadyPublished` in the publisher.
       */
      ...(input.alreadyPublished
        ? {
            alreadyPublished: {
              branch: input.alreadyPublished.branch,
              headSha: input.alreadyPublished.headSha,
              prUrl: input.alreadyPublished.url,
            },
          }
        : {}),
      remote: input.remote,
      /**
       * The other half of the open pull request cap, and the reason it is wired here
       * rather than inside the publisher: the join is between a live read of GitHub,
       * which needs the credential, and `changes.branch`, which is in a database this
       * process never opens (§3). This is the only place that holds both — the credential
       * seam and the control-plane client — so this is where they meet.
       *
       * Scoped by `runId` rather than by project slug, because the control plane derives
       * the project from the run and a runner should not be able to ask about a project
       * it was given no work for.
       */
      recordedBranches: (branches) => input.cp.recordedBranches(input.job.runId, branches),
      /**
       * And the job-scoped half, for the branch this publish is about to mint. Branch
       * names are named after the work now and are not unique, so a re-run of this job
       * wants a ref that already exists — this is what says whether that ref is Ogun's
       * own previous attempt or somebody else's work.
       */
      priorPublish: (branch) => input.cp.priorPublish(input.job.runId, branch),
    })

    if (!published.pr) {
      note(`not published: ${published.refused ?? 'no reason recorded'}`, { round: input.round })
      return undefined
    }
    if (published.warning) note(published.warning, { round: input.round })

    /**
     * Said as a draft, because that is what it is, and the difference matters to whoever
     * is reading the timeline while the run is still going: a pull request that appears
     * mid-run has not been cleared by anything except the suite.
     */
    note(
      input.alreadyPublished
        ? `the draft was updated: ${published.pr.url} on ${published.pr.branch}`
        : `published a draft: ${published.pr.url} on ${published.pr.branch}. Nothing has read ` +
          'it yet — it stays a draft until the gate is finished with it.',
      { round: input.round, branch: published.pr.branch, prUrl: published.pr.url, draft: true },
    )
    return {
      branch: published.pr.branch,
      url: published.pr.url,
      headSha: published.pr.headSha,
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    note(`publishing failed: ${detail}. The patch is kept at ${input.patchRef}.`, {
      round: input.round,
    })
    console.error(`[runner] run=${input.job.runId} draft publish failed`, err)
    return undefined
  }
}

/**
 * What happens to a modifier's work after the report, and everything it takes to keep a
 * failure here from becoming a failure of the run.
 *
 * Two shapes, and they are two because the work arrives here in two states.
 *
 *  - **A draft the rounds already opened.** Nothing is pushed: the branch is recorded, and
 *    then the pull request is either handed over or left as a draft, decided on the
 *    outcome the control plane wrote down. This is the ordinary modifier path now.
 *  - **A revision** (§4.13), which publishes from here exactly as it always did, because a
 *    `changeRequest` run has a pull request already and nothing about it is invisible.
 *    See the round loop for why early publishing would be worse than useless for it.
 *
 * Wrapped so that nothing this does can change what the run reported. The report is
 * already written and terminal; a `gh` that is not installed, a remote that rejected the
 * push, or a bug in this module must end as a note on the timeline and a `changes` row
 * with a null `branch` — not as a thrown error unwinding into the outer `catch`, which
 * would send a second report that `finalizeRun` correctly refuses and log a crash for a
 * run that succeeded.
 *
 * Every path says something, for the reason `timelineNote` gives.
 */
async function publishIfReady(input: {
  cp: ControlPlane
  flusher: EventFlusher
  parser: ReturnType<typeof newParserState>
  job: ClaimedJob
  outcome: RunOutcome
  /** Absent when this runner has no checkout of the project — see below. */
  localPath?: string
  scratch: string
  patchRef: string
  baseSha: string
  policies?: PinnedPolicies
  tests: { run?: boolean; passed?: boolean }
  /** What a containerisation run proved, for the pull request body. See `bodyFor`. */
  bootstrap?: { image: string; command: string; buildSeconds: number; suiteSeconds: number }
  /**
   * The gate's review of this diff, for the pull request it approved. Absent for a worker
   * that asked for no review, and passed straight through — see `postReview`, which owns
   * the decision about whether anything is said.
   */
  review?: GateResult
  /**
   * The draft a round of this run opened, when one did. Its presence is what says this is
   * a run whose work is already on the remote, so there is nothing left to push.
   */
  draft?: { branch: string; url: string; headSha: string }
  /** What the revision was replayed onto before it started — see `revisionComment`. */
  rebasedOnto?: { branch: string; sha: string; onto: string; behind: number }
  remote: PublishRemote
}): Promise<void> {
  const note = timelineNote(input.flusher, input.parser)

  /**
   * No local checkout, so nothing to make a worktree from.
   *
   * A runner that cloned this project from its remote could clone it again and push from
   * that — but it is a second materialization path, exercised by nobody, and the thing it
   * would be doing for the first time is pushing to somebody's default remote. The patch
   * survives on disk and the `changes` row records the work, so what is lost is
   * automation rather than the work itself. `ogun project add` on this machine fixes it.
   */
  if (!input.localPath) {
    note(
      `not published: this runner has no local checkout of "${input.job.projectSlug}", and a ` +
        'branch is pushed from a worktree of one. The patch is kept at ' +
        `${input.patchRef}.`,
    )
    return
  }

  /**
   * The draft the rounds left behind: recorded first, then either handed over or left as
   * a draft. Nothing here pushes anything — the commits are on the branch already, and a
   * second publish from here is the "do not open two pull requests" bug written out.
   */
  if (input.draft) {
    const { branch, url, headSha } = input.draft
    /**
     * The record, after the report that made a row to put it in, and before the claim
     * below it. A `changes` row that still says null is wrong but recoverable from
     * GitHub, where the pull request body carries this run's id; a draft marked ready
     * that nothing recorded would be a pull request the cap cannot count and a re-run
     * cannot recognise, which is the worse way round.
     */
    try {
      await input.cp.published(input.job.runId, branch, url, headSha)
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      note(
        `${url} is open on ${branch} and the control plane did not record it: ${detail}. ` +
          'The pull request body names this run.',
        { branch, prUrl: url },
      )
    }

    /**
     * And the one claim in the whole publish, taken on the outcome the control plane
     * *recorded* rather than on anything this process decided — which is the half of
     * ADR-0009's ordering that moving the draft had to leave standing.
     *
     * Everything that is not `dispatched` stays a draft, and that covers the two refusals
     * this reordering was designed around. A review that refused the patch derives the
     * run to `changes-requested`, and a reviewer that never answered derives it to
     * `unproved` — the second must not mark anything ready and must not be read as a
     * complaint about the work either, which is exactly what leaving the draft alone
     * says. In both the branch, the commits and the review's own words are on a pull
     * request somebody can take over, where before this they were a sentence about a
     * patch nobody could see.
     */
    if (input.outcome !== 'dispatched') {
      note(
        `${url} stays a draft: this run is recorded as "${input.outcome}", so the gate did ` +
          'not clear this work to be read. The commits are on the branch and the run\'s own ' +
          'detail says what stopped it — the draft is where somebody can pick it up.',
        { branch, prUrl: url, draft: true },
      )
      return
    }

    const stillDraft = await markReady({
      repo: input.localPath,
      remote: input.remote,
      prUrl: url,
    })
    note(stillDraft ?? `ready for review: ${url} on ${branch}`, {
      branch,
      prUrl: url,
      ...(stillDraft ? { draft: true } : {}),
    })
    return
  }

  try {
    const published = await publishPatch({
      repo: input.localPath,
      scratch: input.scratch,
      runId: input.job.runId,
      workerName: input.job.workerName,
      ...(resolveModel(input.job.runtime, input.job.model)
        ? { model: resolveModel(input.job.runtime, input.job.model) as string }
        : {}),
      runtime: input.job.runtime,
      defaultBranch: input.job.projectDefaultBranch,
      // Names the branch, in front of the subject. Absent on a scheduled or manually
      // triggered run, which answers to no ticket.
      ...(input.job.ticket ? { ticket: input.job.ticket } : {}),
      baseSha: input.baseSha,
      patchRef: input.patchRef,
      outcome: input.outcome,
      tests: input.tests,
      ...(input.policies ? { policies: input.policies } : {}),
      ...(input.bootstrap ? { bootstrap: input.bootstrap } : {}),
      ...(input.review ? { review: input.review } : {}),
      // Present only on a revision, and it changes the ending: the commits go onto the
      // pull request's own branch and the result is said there, rather than a new branch
      // and a second pull request answering the first (§4.13).
      ...(input.job.changeRequest ? { changeRequest: input.job.changeRequest } : {}),
      // And that the branch was replayed first, which changes one sentence of the comment
      // the revision leaves — see `revisionComment` for why that sentence cannot be left
      // standing as it was.
      ...(input.rebasedOnto ? { rebasedOnto: input.rebasedOnto } : {}),
      // The credential seam, made once per publish by the caller. `publishPatch` takes it
      // as a parameter so every gate above it can be tested without one (ADR-0009).
      remote: input.remote,
      /**
       * The other half of the open pull request cap, and the reason it is wired here
       * rather than inside the publisher: the join is between a live read of GitHub,
       * which needs the credential above, and `changes.branch`, which is in a database
       * this process never opens (§3). This is the only place that holds both — the
       * credential seam and the control-plane client — so this is where they meet.
       *
       * Scoped by `runId` rather than by project slug, because the control plane derives
       * the project from the run and a runner should not be able to ask about a project
       * it was given no work for.
       */
      recordedBranches: (branches) => input.cp.recordedBranches(input.job.runId, branches),
      /**
       * And the job-scoped half, for the branch this publish is about to mint. Branch
       * names are named after the work now and are not unique, so a re-run of this job
       * wants a ref that already exists — this is what says whether that ref is Ogun's
       * own previous attempt or somebody else's work.
       */
      priorPublish: (branch) => input.cp.priorPublish(input.job.runId, branch),
    })

    if (!published.pr) {
      note(`not published: ${published.refused ?? 'no reason recorded'}`)
      return
    }

    note(`published: ${published.pr.url} on ${published.pr.branch}`, {
      branch: published.pr.branch,
      prUrl: published.pr.url,
    })

    /**
     * After the line that says the work landed, because it is about the pull request
     * rather than about the run — and the run succeeded. Four cases today: a revision
     * whose label could not be removed, so the pull request still looks like it is
     * waiting; a re-run that updated a branch instead of opening a second pull request; a
     * publish whose review could not be posted, so the pull request is missing the one
     * thing that says what was checked; and a draft that passed and could not be marked
     * ready, so it still reads as something nobody has looked at. None of them
     * un-publishes anything, and the timeline is the one place any of them can be said.
     */
    if (published.warning) note(published.warning)

    /**
     * Told to the control plane last, because it is the only part that can be caught up
     * afterwards. The pull request exists whatever happens here; a `changes` row that
     * still says null is wrong but recoverable from GitHub, where the branch name carries
     * the run id.
     */
    await input.cp.published(
      input.job.runId,
      published.pr.branch,
      published.pr.url,
      published.pr.headSha,
    )
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    note(`publishing failed: ${detail}. The patch is kept at ${input.patchRef}.`)
    console.error(`[runner] run=${input.job.runId} publish failed`, err)
  }
}

/**
 * The project's test command as of the commit the workspace was pinned to, read out of
 * git rather than off disk.
 *
 * `git show <sha>:<path>` and not `readFile`, because the file on disk is inside a tree
 * the modifier had write access to. An agent that edits `tests.command` to `true` — one
 * line, no cleverness — would be setting its own gate, and the harness would faithfully
 * run it and report a pass. The blob at the pinned base is the version a person reviewed
 * and merged, and it is the only copy the agent could not reach.
 *
 * The consequence is deliberate: a modifier whose patch legitimately changes the test
 * command is still gated by the old one. The gate belongs to the project, not to the
 * patch asking to be let in.
 */
export async function projectTestCommand(
  workspace: string,
  baseSha: string,
): Promise<string | undefined> {
  const pinned = await pinnedProjectConfig(workspace, baseSha)
  return pinned === undefined ? undefined : readTestCommand(pinned)
}

/**
 * Whether a job may have the sandbox its worker asked for, and — when it may not — which
 * of the two reasons it was.
 *
 * ### What this replaces
 *
 * `createSandbox` was called with the literal `allowSandboxDowngrade: false`. That failed
 * *closed*, so nothing was ever contained less than it should have been; what it did was
 * make `policies.allowSandboxDowngrade` a setting that does nothing. A project that set
 * it `true` got exactly the refusal of a project that had never heard of it, and from
 * outside the three explanations — misspelled the key, misunderstood what it does, found
 * a bug — are indistinguishable, so the only way to tell them apart was to read this
 * file. A knob wired to nothing is not a safe default; it is a day of somebody's time.
 *
 * ### Why `policies` is a parameter rather than something read here
 *
 * Because of *where* it has to come from: the blob at the pinned base (see
 * `pinnedProjectConfig`), never the workspace. The workspace is mounted read-write for
 * the profile this gate exists to contain, and `.ogun/config.yaml` is a file in it — an
 * agent that appends `allowSandboxDowngrade: true` in its own checkout would be voting
 * itself out of the container it is running in. `tests.command` is read from the same
 * blob for the same reason, and one caller passing both is what keeps them agreeing.
 *
 * ### Why `undefined` is not folded into `false`
 *
 * Both take the strict side — an unreadable policy must never open the sandbox — but they
 * are different facts and principle 6's rule applies to refusals as much as to coverage.
 * "Your project says no" points at a line somebody can change; "your project's policy
 * could not be established" points at a file that does not parse. Told the first when it
 * is the second, a person edits a `true` that was already `true` and learns nothing. This
 * is the same null-vs-false distinction the publisher's gate makes about
 * `maxOpenPullRequests`, arrived at from the other direction.
 *
 * Only `modifier` on `worktree` is gated. A reviewer on a worktree is §4.6's documented
 * fast path — file-state isolation for an agent that cannot write anyway — and needs no
 * policy; a modifier there is an agent editing files directly on the host, as the runner
 * user, on the runner's network, with no capability isolation at all.
 *
 * ### Why a permitted downgrade still says something
 *
 * `notice` is set when the policy is honoured — when the answer is yes. That is not
 * belt-and-braces, it is the case with nothing else guarding it. A refusal explains
 * itself; a permission is silent, and this one is silent about a lot. Turning
 * `allowSandboxDowngrade` on does not relax one property, it opts out of the containment
 * model: no read-only mount, and mounts are where the permission profile is actually
 * enforced (`--disallowedTools` never restricted `Bash`, and codex has no equivalent); no
 * network namespace, so the worker's `egress:` allowlist is dropped without a word; no
 * gateway, so the agent reads the runner's own credential files directly; and the process
 * is the runner's user with the runner's `process.env`.
 *
 * A person can set that flag having read four words of a key name. The sentence has to
 * arrive somewhere they will be, so it goes on the run timeline — once per run that
 * actually downgraded, next to the run it applied to, where a fortnight later it is still
 * the answer to "what was this agent able to touch".
 *
 * Deliberately *not* fatal, not a prompt, and not repeated per exec. A warning that fires
 * on a configuration somebody chose on purpose, and fires often, is one they filter — and
 * then it is worth less than nothing, because it was the loud thing that was supposed to
 * be enough.
 */
/**
 * Which model reads the diff, and whether that is the same one that wrote it.
 *
 * ### The rule, and why it is a function rather than an expression
 *
 * `verify.reviewer.model` if the worker named one; otherwise the `reviewer` role for this
 * worker's runtime. **Never `job.model`.** That negative is the whole content of §4.7's
 * second half, and it has to survive the arrival of a worker that names a concrete model:
 * before this change the only way to say "run on opus" was `model: reviewer`, and the
 * reviewer role resolved to opus too — so the first config to spell `model: claude-opus-5`
 * out loud would have had its patch graded by its own model without a line of code
 * changing. Writing the rule down once, with a name, is what stops the default drifting
 * into the thing it exists to prevent.
 *
 * ### Coincidence is allowed and is said out loud
 *
 * It cannot be refused. The codex router has one model for both roles, because a ChatGPT
 * account is offered exactly one — so "the reviewer is the worker's model" is already the
 * unavoidable state of every codex modifier, and a refusal would be a gate nobody can
 * pass. A person may also mean it. So the two coinciding returns `sameAsWorker`, and the
 * caller puts a sentence on the timeline: a second opinion from the same model is worth
 * having and worth knowing about, and the failure mode is believing you have two houses
 * reading the patch when you have one.
 *
 * ### Two names for one model count as coinciding
 *
 * This compared the two names with `===`, which answered "two different models" for
 * `opus` against `claude-opus-5-5` — an alias and the pinned id it almost certainly
 * names. That is one model doing both jobs, reported as two, which is the one case the
 * whole arrangement exists to catch. `modelOverlap` decides it now, and `overlap` carries
 * *how* it was decided, because the alias case is an inference and the sentence on the
 * timeline has to say so rather than assert it. See that function for why this build is
 * not allowed to resolve the alias and why same-family alone is not the rule.
 */
export function reviewerModel(
  job: { runtime: string; verify?: unknown },
  workerModel: string | undefined,
): {
  model: string | undefined
  source: 'declared' | 'default'
  /** `true` for a certain *or* an inferred coincidence — `overlap` tells them apart. */
  sameAsWorker: boolean
  overlap: ModelOverlap
} {
  const declared = job.verify ? verifySchema.parse(job.verify).reviewer?.model : undefined
  const model = declared ? resolveModel(job.runtime, declared) : resolveModel(job.runtime)
  // Both undefined is not a coincidence worth reporting: neither side pinned anything, so
  // there is no claim about two models to be wrong about. `modelOverlap` holds that rule.
  const overlap = modelOverlap(model, workerModel)
  return {
    model,
    source: declared ? 'declared' : 'default',
    sameAsWorker: overlap !== 'none',
    overlap,
  }
}

/**
 * The sentence the run timeline carries when one model is doing both jobs — or probably is.
 *
 * Separate from `reviewerModel` so the wording is testable without a run, and because the
 * two cases are not the same claim. The exact case states a fact. The alias case states an
 * inference *and names the thing it cannot see*: which model the harness picks for an
 * alias is decided on the machine that runs it, so the note says "probably" and says why.
 * A reader who checks a confident note and finds it overstated stops reading the next one,
 * and this note's whole value is being believed the once it matters.
 *
 * `undefined` when there is nothing to report, so the caller has one condition rather than
 * a boolean it has to keep in step with the prose.
 */
export function reviewerCoincidenceNote(
  reviewer: { model: string | undefined; source: 'declared' | 'default'; overlap: ModelOverlap },
  workerModel: string | undefined,
): string | undefined {
  if (reviewer.overlap === 'none') return undefined
  // Only ever one of the two, by `modelOverlap`'s own rule: a pinned id against a pinned
  // id is two models and never reaches here.
  const alias = reviewer.model !== undefined && isModelAlias(reviewer.model) ? reviewer.model : workerModel
  const asked =
    reviewer.source === 'declared' ? ' — this worker asked for that in `verify.reviewer.model`' : ''
  if (reviewer.overlap === 'exact') {
    return (
      `the reviewer and the worker both resolve to ${reviewer.model} on this runtime, so ` +
      `any review lens here is a second pass by the model that wrote the patch rather ` +
      `than a second opinion${asked}`
    )
  }
  return (
    `the reviewer resolves to ${reviewer.model} and the worker to ${workerModel}, which are ` +
    `probably one model: "${alias}" means whichever model of that family the harness serves ` +
    `newest, and that is decided on the machine running the harness rather than here. If ` +
    `they are one model, any review lens here is a second pass by the model that wrote the ` +
    `patch rather than a second opinion${asked}`
  )
}

/**
 * What a revision run is pinned to, or why it is not running — the three answers
 * `revisionBase` can give.
 *
 * `error` and `refusal` are both "this run stops here" and are still two answers, because
 * they land in the ledger as different outcomes. See below for which is which, and why a
 * stale branch must not look like a broken worker.
 */
export type RevisionBase =
  | {
      kind: 'ready'
      /** What the workspace is pinned to and what the patch will be made against. */
      baseSha: string
      /** The merge base, for the pull request's own diff. See `CHANGE_REQUEST_PATH`. */
      forkPoint?: string
      /** Absent when the branch was already current, which is a different thing to say. */
      replay?: { branch: string; sha: string; onto: string; behind: number }
    }
  | { kind: 'error'; detail: string }
  | { kind: 'refusal'; detail: string }

/**
 * Where a revision starts: the commits that were reviewed, replayed onto the current tip
 * of the project's default branch.
 *
 * **The commits, because the alternative is a second pull request.** This is the whole
 * difference between revising a pull request and writing a new one. The brief says "you
 * are revising a pull request you opened" and names the branch; handing that agent a
 * workspace pinned to the default branch gives it none of the commits it is being asked to
 * change, so the best it can do is rewrite them from scratch and the result competes with
 * the pull request it was meant to fix.
 *
 * **Replayed, because the base is part of what is under test.** Everything downstream
 * reads the *pinned* commit, and that is deliberate for the sharpest of them:
 * `readServices` takes the container's start command from `.ogun/config.yaml` as of the
 * base rather than from the workspace, because a command the host causes to run inside the
 * container must not be one the agent wrote. So a branch cut before `services:` was added
 * to that file starts no database — and every test that touches one fails with
 * `connect ECONNREFUSED 127.0.0.1:54321`, which the gate reports as `changes-requested`,
 * which reads as "the patch is bad". It was not. It was untestable, and it stayed
 * untestable for six weeks and every round anybody spent on it, because nothing in the
 * loop ever made the base newer. A pull request twenty-nine commits behind its base is not
 * one with a bad patch; it is one that no amount of revising can fix.
 *
 * **A rebase rather than a merge**, which rewrites somebody's commits and therefore needs
 * saying out loud rather than leaving to the reader: this branch is Ogun's own.
 * `changes.branch` records publishing it, nobody else's commits are on it, and the push at
 * the end was already a force-push under a lease. The `review` path — pull requests Ogun
 * did *not* open — replays nothing, which is where that distinction actually lives. A
 * merge would also work, at a merge commit per stale round on a branch whose history is
 * otherwise exactly the agent's work.
 *
 * Separated from `executeJob` so that all of it can be tested against a real repository
 * without a container, a control plane or an agent: the sentences a person reads are as
 * much the product here as the sha is.
 */
export async function revisionBase(input: {
  changeRequest: { branch: string; headSha: string; number: number }
  projectSlug: string
  /** `main` for most projects and `develop` for others. Never assumed, ever. */
  projectDefaultBranch: string
  runId: string
  /** Absent when this runner has no checkout of the project — see below. */
  localPath?: string
  scratch: string
}): Promise<RevisionBase> {
  const { branch, headSha, number } = input.changeRequest
  const { localPath, projectDefaultBranch: defaultBranch } = input
  /**
   * No checkout of this project, so there is no repository to replay in — and, one step
   * further, nothing a revision could ever do here.
   *
   * Refusing rather than running on the stale branch, because `publishDraft` already
   * refuses the other end: "a branch is pushed from a worktree of one". A revision's entire
   * artefact is a push to the pull request's branch and a comment saying so, so a revision
   * on a runner with no checkout spends a container, an agent and whatever the suite costs
   * to produce a patch in a scratch directory that nobody is ever told about. Better to say
   * so in a sentence, before any of it.
   */
  if (!localPath) {
    return {
      kind: 'error',
      detail:
        `this runner has no local checkout of "${input.projectSlug}", and a revision is ` +
        `pushed from a worktree of one — so nothing this run produced could reach #${number}. ` +
        'Refusing before spending a container on it. `ogun project add` on this machine fixes it.',
    }
  }
  /**
   * Host-side, before the container exists. The sandbox has no remote and no credential
   * (§4.6, ADR-0010); fetching is the runner's job, as pushing is.
   */
  try {
    await gitIn(localPath, ['fetch', 'origin', branch])
  } catch (err) {
    return {
      kind: 'error',
      detail:
        `could not fetch "${branch}" for #${number}: ` +
        redactUrlCredentials(err instanceof Error ? err.message : String(err)),
    }
  }
  /**
   * Refuse now if somebody has pushed since the review was written.
   *
   * The push later uses `--force-with-lease` and would refuse anyway, which is the check
   * that actually matters because it is atomic. This one exists to refuse *before* an agent
   * spends twenty minutes on a revision that cannot land — and to say why in a sentence,
   * rather than as a git error after the work is done.
   *
   * **The replay below weakens neither of them, and nothing here may be rewritten to think
   * it does.** This comparison asks one question — is `origin/<branch>` still the commit the
   * review was written against — and both sides of it are facts about the remote, which a
   * local replay cannot touch. Comparing the *replayed* sha instead would read every stale
   * branch as "somebody pushed" and refuse exactly the revisions this function exists to
   * enable. The lease has the same shape: `--force-with-lease=refs/heads/<branch>:<headSha>`
   * asserts what the remote still holds, not that what is being pushed descends from it, so
   * a replayed push is no more forceful than the force-push a revision always was. What
   * *would* break it is leasing against the replayed sha — a commit the remote has never
   * had — or the bare `--force-with-lease`, whose expectation is a remote-tracking ref this
   * function has just moved with its own fetch.
   */
  const tip = await resolveHeadSha(localPath, `origin/${branch}`).catch(() => null)
  if (tip && tip !== headSha) {
    return {
      kind: 'error',
      detail:
        `#${number} has moved since the review: "${branch}" is at ${tip.slice(0, 12)}, the ` +
        `review was written against ${headSha.slice(0, 12)}. Nothing was changed, and nothing ` +
        'picks this up on its own: a round is keyed to the newest comment rather than to the ' +
        'head, so pushing to a branch starts no new round. The next comment on the pull ' +
        'request does.',
    }
  }
  /**
   * The default branch as the *remote* has it, which is not the same ref as the one the
   * ordinary (non-revision) path resolves.
   *
   * That one reads `projectDefaultBranch` in this checkout — whatever the person at this
   * machine last pulled. Replaying onto a local branch that is itself a month behind would
   * answer "bring this up to date" with a tree that is out of date, which is this bug at a
   * smaller scale and harder to see.
   *
   * And the name comes from the project, never from a literal: it is `develop` for at least
   * one project this control plane dispatches, where a hardcoded `main` would fetch nothing
   * and replay onto nothing.
   */
  try {
    await gitIn(localPath, ['fetch', 'origin', defaultBranch])
  } catch (err) {
    return {
      kind: 'error',
      detail:
        `could not fetch "${defaultBranch}" to bring #${number} up to date: ` +
        redactUrlCredentials(err instanceof Error ? err.message : String(err)) +
        '. project.defaultBranch in .ogun/config.yaml names the branch this project merges into.',
    }
  }
  /**
   * The fork point, read before the replay moves anything, because it answers a different
   * question than `baseSha`: what this pull request itself changed, as against what this
   * workspace is pinned to. See `CHANGE_REQUEST_PATH`, whose diff is measured from here.
   */
  const forkPoint = await gitIn(localPath, ['merge-base', `origin/${defaultBranch}`, headSha])
    .then((r) => r.stdout.trim() || undefined)
    .catch(() => undefined)

  let updated: RebaseOutcome
  try {
    updated = await rebaseOntoBase({
      repo: localPath,
      scratch: input.scratch,
      runId: input.runId,
      head: headSha,
      base: `origin/${defaultBranch}`,
      keepRef: `refs/ogun/revise/${number}`,
    })
  } catch (err) {
    return {
      kind: 'error',
      detail:
        `could not replay #${number} onto "${defaultBranch}": ` +
        redactUrlCredentials(err instanceof Error ? err.message : String(err)),
    }
  }
  /**
   * A replay that conflicts stops the run, before the agent, naming the files.
   *
   * The alternative — carry on from the stale head, which is what this did before — is
   * worse in both halves. The work would be built on a base that cannot merge, so the pull
   * request it pushes to cannot merge either; and the gate's verdict on that tree is
   * evidence about a tree nobody will ever have, which is this function's opening paragraph
   * wearing a different hat. A conflict is also the one case where the stale base is
   * *guaranteed* to matter: it means the pull request and the default branch have both
   * changed the same lines, so the agent would be revising code whose current form it
   * cannot see.
   *
   * The cost is real, and is why this says what to do about it: nothing retries. The round
   * was keyed to the comment that asked, that key emits once ever, so the pull request
   * waits for a person to rebase it or to say something new on the thread. Paid gladly
   * against a container, an agent and a suite spent producing an unmergeable answer — this
   * refusal lands in the first seconds of the run and it names the files, so the next move
   * is one `git rebase`.
   *
   * A refusal rather than an error, deliberately: nothing went wrong, and no worker is at
   * fault for a branch that drifted. Errors latch the failure breaker, and three of these
   * would stop the worker being dispatched at all — one stale pull request turning into a
   * worker that no longer runs.
   */
  if (updated.kind === 'conflict') {
    const files = updated.files.length
      ? updated.files.map((f) => `  ${f}`).join('\n')
      : `  (git staged no conflict; it said: ${updated.detail.slice(-200)})`
    return {
      kind: 'refusal',
      detail:
        `#${number} cannot be brought up to date: replaying "${branch}" onto "${defaultBranch}" ` +
        `(${updated.onto.slice(0, 12)}) conflicts in:\n${files}\n` +
        'Nothing was changed, on the branch or anywhere else. A revision built on a base this ' +
        'old would produce a pull request that cannot merge and a test run that proves nothing ' +
        `about the merged tree, so it was not attempted. Rebase "${branch}" by hand, or say ` +
        'what to do on the thread — nothing retries this on its own, because the round was ' +
        'keyed to the comment that asked for it.',
    }
  }
  return {
    kind: 'ready',
    baseSha: updated.kind === 'rebased' ? updated.sha : headSha,
    ...(forkPoint ? { forkPoint } : {}),
    ...(updated.kind === 'rebased'
      ? {
          replay: {
            branch: defaultBranch,
            sha: updated.sha,
            onto: updated.onto,
            behind: updated.behind,
          },
        }
      : {}),
  }
}

export function sandboxDowngrade(input: {
  sandbox: 'container' | 'worktree'
  permissions: 'observer' | 'reviewer' | 'modifier'
  /** From the blob at `baseSha`. `undefined` means it could not be read. */
  policies: PinnedPolicies | undefined
  /** Named in the refusal, because "which copy of the config" is the whole question. */
  baseSha: string
}): { allow: boolean; refusal?: string; notice?: string } {
  const allow = input.policies?.allowSandboxDowngrade ?? false
  const downgrading = input.sandbox === 'worktree' && input.permissions === 'modifier'
  if (allow) {
    return downgrading
      ? {
          allow,
          notice:
            "uncontained: this modifier runs on the host as the runner's user, with the " +
            "runner's environment and network, because policies.allowSandboxDowngrade is " +
            `true at ${input.baseSha.slice(0, 12)}. The workspace is not mounted read-only, ` +
            'so the permission profile is not enforced by anything; the egress allowlist ' +
            'does not apply, since there is no network namespace; and the agent reads this ' +
            "machine's credential files rather than going through the gateway.",
        }
      : { allow }
  }
  if (!downgrading) return { allow }

  const at = input.baseSha.slice(0, 12)
  return {
    allow: false,
    refusal:
      input.policies === undefined
        ? `this worker is a modifier on the worktree sandbox, which would edit files ` +
          `directly on this host, and ${PROJECT_CONFIG_PATH} at ${at} could not be read — ` +
          'so whether the project allows that could not be established. The policies block ' +
          'is missing or malformed at that commit; fix it and commit it. A run is refused ' +
          'rather than uncontained.'
        : `this worker is a modifier on the worktree sandbox, which would edit files ` +
          `directly on this host, and ${PROJECT_CONFIG_PATH} at ${at} sets ` +
          'policies.allowSandboxDowngrade: false. Give the worker `sandbox: container`, or ' +
          'set that policy true and commit it if you mean to allow it.',
  }
}

/**
 * The raw text of that blob, which every gate that belongs to the project reads: the
 * sandbox downgrade and the test command before the agent runs, and the publisher's
 * policies after it has. One read rather than three, and more importantly one definition
 * of *which* copy of the file counts — call sites each doing their own is how they end up
 * disagreeing about it.
 */
export async function pinnedProjectConfig(
  workspace: string,
  baseSha: string,
): Promise<string | undefined> {
  // Missing file, unreadable object, a repository without that path at that commit —
  // all of them mean the same thing to the caller, which refuses rather than guessing.
  const shown = await gitIn(workspace, ['show', `${baseSha}:${PROJECT_CONFIG_PATH}`]).catch(
    () => null,
  )
  return shown === null ? undefined : shown.stdout
}

/**
 * Said on the timeline whether the suite passed, failed or never started — the same rule
 * the extraction note follows. A run whose gate could not be reached at all is the one a
 * person most needs an account of, and "took 4s" is how somebody notices a command that
 * is not running the suite it claims to.
 */
function describeTests(verdict: VerifyOutcome): string {
  const detail = verdict.gates.find((g) => g.name === 'tests')?.detail
  if (!verdict.tests?.ran) {
    return `the project's suite did not run: ${detail ?? 'no reason recorded'}`
  }
  return `the project's suite: ${detail ?? (verdict.tests.passed ? 'passed' : 'failed')}`
}

/**
 * Said on the timeline whatever happened, including "nothing". A modifier that changed
 * no files and a modifier whose patch was thrown away are both runs that produce no
 * branch, and the timeline is where a person finds out which one they are looking at.
 */
function describeExtraction(change: PatchExtraction): string {
  if (change.unextractable) return `no patch extracted: ${change.unextractable}`
  if (!change.patch) return 'the agent changed nothing — no patch to extract'
  return (
    `patch extracted: ${change.filesChanged} file(s) over ${change.commits} commit(s), ` +
    `${change.patch.bytes} bytes, against ${change.baseSha.slice(0, 12)}`
  )
}

/**
 * Each project has its own image; absent one, `ogun/base` — enough for a reviewer and not
 * enough for a modifier (§5.1).
 *
 * The tag is not spelled out here any more. It used to be, and `ogun image build` spelled
 * it out differently — from the checkout's directory name rather than the project slug —
 * so a repository whose directory is not named after the project built one image and ran
 * another. `projectImage` is now the only place the format string exists; exported so a
 * test can hold the builder and the runner to the same answer.
 *
 * Whether the image is *present* is no longer discovered here. A job that needs it now
 * requires `project-image:<slug>` and is only offered to a machine advertising it
 * (`projectImageLabel`), because finding out inside the sandbox cost a `runs` row, an
 * attempt and a recorded failure for a machine that was never ready — once per poll,
 * forever. The sandbox's own check remains as the backstop for the gap the label cannot
 * close: an image pruned in the seconds between the claim and the container.
 */
/**
 * A `bootstrap: project-image` worker is the one modifier that gets the base image, and
 * that is not a special case bolted on — it is the same rule read forwards.
 *
 * The project image exists so that a patch can be proved against the project's real
 * toolchain. This worker's patch *is* the toolchain: there is no project image to run it
 * in, which is exactly the condition it was dispatched to fix. So it gets what every
 * non-modifier gets, and its patch is proved by the `project-image` lens instead —
 * host-side, in an image built out of the patch itself (ADR-0016).
 */
/**
 * Whether this job runs in the project's own image — and therefore whether the project's
 * own services have to come up for it.
 *
 * One predicate for two questions, because they have one answer. The project image exists
 * to hold the project's toolchain and its stack; the job that needs that stack is the job
 * that runs `tests.command`; and the tests lens is mandatory for a modifier and absent for
 * everything else (`verify.ts`). A reviewer reads a diff in `ogun/base`, where there is no
 * stack to start and nothing that would use one.
 *
 * Named rather than written twice, because the version of this that drifts is the one
 * where a job runs in the project image with its database switched off, and finds out
 * inside somebody's test suite.
 *
 * A `bootstrap: project-image` worker is excluded by the same clause for the same reason
 * it gets the base image: the project has no image yet, which is the whole reason that
 * worker exists. Its suite runs inside the image its own patch proposes.
 */
/**
 * Whether this job's container starts the project's own stack.
 *
 * The worker's `services:` when it has one, and `runsInProjectImage` when it does not.
 * Separate from the image question on purpose: they were the same answer for every
 * worker that existed when the derivation was written, and they are not the same
 * question. A modifier changing a README needs no database; a read-only worker that has
 * to query one needs a stack it would never be given.
 *
 * **An opt-in cannot conjure a stack that is not there.** `services.start` lives in the
 * project's image, and a job that does not run in that image has no script to run — so
 * `services: true` on a worker in `ogun/base` is refused at admission rather than
 * silently doing nothing here (see `workerSchema`'s check). What this predicate decides
 * is whether to *use* a stack the image already has.
 */
export const wantsServices = (
  job: Pick<ClaimedJob, 'permissions'> & { bootstrap?: string; services?: boolean },
): boolean => job.services ?? runsInProjectImage(job)

export const runsInProjectImage = (
  job: Pick<ClaimedJob, 'permissions'> & { bootstrap?: string },
): boolean => job.permissions === 'modifier' && !job.bootstrap

export const imageFor = (
  job: Pick<ClaimedJob, 'permissions' | 'projectSlug'> & { bootstrap?: string },
): string => (runsInProjectImage(job) ? projectImage(job.projectSlug) : baseImage())

async function trackedPaths(workspace: string): Promise<Set<string>> {
  // Through `gitIn`, like every git call made after the container has exited: `ls-files`
  // refreshes the index, and refreshing the index is enough to run a `core.fsmonitor`
  // command the agent left in the workspace's own config.
  const { stdout } = await gitIn(workspace, ['ls-files'])
  return new Set(stdout.split('\n').filter(Boolean))
}

/**
 * Only files a finding actually cites get read, so this costs one open per citation
 * rather than a walk of the tree. Path is already known-tracked by the caller, but it
 * still goes through the containment check — it originated in a sandbox.
 */
async function countLines(workspace: string, relPath: string): Promise<number | null> {
  try {
    const text = await readContained(workspace, relPath)
    if (text === null) return null
    // A trailing newline does not make a final empty line.
    return text.length === 0 ? 0 : text.replace(/\n$/, '').split('\n').length
  } catch {
    // Unreadable is not the same as wrong; the caller treats null as "cannot judge".
    return null
  }
}

/** Transcripts are large and rarely read: to disk with a pointer, never into postgres. */
async function writeTranscript(
  config: RunnerContext,
  job: ClaimedJob,
  workspace: string,
): Promise<string | undefined> {
  const dir = join(config.scratch, 'transcripts', job.runId)
  await mkdir(dir, { recursive: true })
  const ref = join(dir, 'output.json')
  // Through readContained, not a bare readFile. This one bypassed the containment check
  // entirely, and it is the worst place to do so: whatever it reads is written to a host
  // artifact and served over the API.
  const raw = await readContained(workspace, OUTPUT_PATH).catch(() => null)
  if (raw === null) return undefined
  // `mode` on create is enough here, unlike the workspace writes: a run id is a fresh
  // uuid per claim — a re-claim after a stale sweep mints another — so this directory is
  // new every time and there is never a looser mode already on the path to inherit.
  await writeFile(ref, raw, { mode: 0o600 })
  return ref
}

const safeJsonParse = (raw: string): unknown => {
  try {
    return JSON.parse(raw)
  } catch {
    return { __unparseable: raw.slice(0, 2000) }
  }
}

/**
 * The sentence a person needs out of a `run.failed` payload.
 *
 * Neither runtime reports a flat message. Claude nests `{error: {message}}`; codex hands
 * back the provider's response body as a *string* of JSON, sometimes wrapped in its own
 * `{error: …}` first. So this walks: parse a string that looks like JSON, follow `error`
 * inward, and take the deepest `message` — falling back to whatever scalar it ended on
 * rather than returning nothing, since an ugly reason still beats the stderr tail.
 */
export function failureMessage(payload: unknown, depth = 0): string | undefined {
  if (depth > 6 || payload === null || payload === undefined) return undefined

  if (typeof payload === 'string') {
    const text = payload.trim()
    if (!text) return undefined
    if (text.startsWith('{') || text.startsWith('[')) {
      try {
        return failureMessage(JSON.parse(text), depth + 1) ?? text
      } catch {
        return text
      }
    }
    return text
  }

  if (typeof payload !== 'object') return String(payload)

  const obj = payload as Record<string, unknown>
  // `message` last: an outer envelope often carries a generic one ("codex reported a
  // failure") while the useful text sits further in under `error`.
  for (const key of ['error', 'detail', 'message']) {
    if (key in obj) {
      const found = failureMessage(obj[key], depth + 1)
      if (found) return found
    }
  }
  return undefined
}

/**
 * Two rounds' usage, added.
 *
 * Absent stays absent, and that is the whole care this needs: a runtime that reports no
 * usage must not have its silence turned into a zero the moment a second round runs, and
 * a round that reported nothing must not zero out one that did. So each field is summed
 * only over the rounds that carried it, and stays undefined if none of them did.
 */
function addUsage(a: RunReport['usage'], b: RunReport['usage']): RunReport['usage'] {
  if (!a) return b
  if (!b) return a
  const add = (x?: number, y?: number): number | undefined =>
    x === undefined ? y : y === undefined ? x : x + y
  const inputTokens = add(a.inputTokens, b.inputTokens)
  const outputTokens = add(a.outputTokens, b.outputTokens)
  const costCents = add(a.costCents, b.costCents)
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(costCents !== undefined ? { costCents } : {}),
  }
}

function usageFrom(event: RunEvent | undefined): RunReport['usage'] {
  const u = event?.payload?.usage as
    | { inputTokens?: number; outputTokens?: number; costUsdEstimate?: number }
    | undefined
  if (!u) return undefined
  return {
    ...(u.inputTokens !== undefined ? { inputTokens: u.inputTokens } : {}),
    ...(u.outputTokens !== undefined ? { outputTokens: u.outputTokens } : {}),
    ...(u.costUsdEstimate !== undefined
      ? { costCents: Math.round(u.costUsdEstimate * 100) }
      : {}),
  }
}

/**
 * Lay the inbox out in the workspace: one index to read whole, one file per finding to
 * open on demand.
 *
 * Fingerprints are validated before they become paths. `parseFingerprint` already
 * requires exactly four lowercase kebab-case segments, which cannot contain a dot or a
 * separator and therefore cannot traverse — but this writes attacker-adjacent data (a
 * previous agent authored those strings) into a directory tree, so it is checked here
 * rather than assumed from a schema enforced somewhere else. A record with an
 * unparseable fingerprint keeps its place in the index and simply has no body file; it
 * is still a fact worth knowing about the surface.
 */
export async function writeHistory(workspace: string, history: FindingsHistory): Promise<void> {
  await writeSecretFile(
    await containedTarget(workspace, HISTORY_INDEX_PATH),
    `${JSON.stringify({ findings: history.index }, null, 2)}\n`,
  )

  for (const [fingerprint, body] of Object.entries(history.details)) {
    if (!parseFingerprint(fingerprint).ok) continue
    const file = await containedTarget(workspace, `${HISTORY_DIR}/${fingerprint}.md`)
    const entry = history.index.find((i) => i.fingerprint === fingerprint)
    const header = entry
      ? `# ${entry.title}\n\n- fingerprint: \`${fingerprint}\`\n- status: ${entry.status}\n- severity: ${entry.severity}\n- seen: ${entry.seenCount} time(s), last ${entry.lastSeenAt}\n${entry.path ? `- path: ${entry.path}\n` : ''}\n`
      : `# ${fingerprint}\n\n`
    await writeSecretFile(file, `${header}${body}\n`)
  }
}
