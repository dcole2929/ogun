import type { GateResult } from '@ogun/core'
import { PROJECT_IMAGE_LENS } from './bootstrap.ts'
import { REVIEW_LENS } from './review.ts'
import { TESTS_LENS, type VerifyOutcome } from './verify.ts'

/**
 * Whether a modifier whose patch the gate rejected gets another go, and what it is told
 * (§5.2, §9's phase 3).
 *
 * Until now a rejected patch was simply `changes-requested` and the work was discarded —
 * which is the right answer to "may this be published" and the wrong answer to "is this
 * the best this run can do". The agent is still in a container it has spent twenty
 * minutes reading itself into, its workspace still holds its own commits, and the gate
 * has just produced the one thing it was missing: the suite's own output, naming the test
 * that broke. Throwing all three away and reporting a failure is the expensive mistake.
 *
 * Two questions decide it, and the second is the one that had to be got right. (A round
 * cap and a workspace sweep bound it too; the cap is below and the sweep is the
 * pipeline's, because it touches the workspace and this file is pure.)
 *
 *  - **Not every rejection is a question.** A red suite is evidence a second attempt can
 *    act on. A commit message that closes somebody's issue is not — the only repair is
 *    rewriting history, which is exactly what `extractPatch` refuses, so a retry would
 *    spend a round producing the same refusal or an unpublishable one. Those are facts
 *    about the run, in the sense `admission.ts` uses when it puts "this project has no
 *    test command" ahead of the failure breaker: no retry changes them.
 *  - **A retry that leaves no budget for the gate is worse than no retry.** The gate's
 *    clock is what remains of `job.timeoutMs`, not a fresh one, so a round that runs to
 *    the deadline produces "the suite never ran" — and the publisher refuses that with a
 *    sentence about an absence of evidence, which reads like a broken harness rather than
 *    a bad patch. `fix-a-finding` already sets 45 minutes for exactly that reason; a
 *    retry loop that spends the margin defeats the setting.
 */

/**
 * How many rounds a modifier gets, at most.
 *
 * The *budget* is the operative bound — `retryDecision` refuses long before this on any
 * project whose suite takes minutes — and this is the backstop for the case the budget
 * does not cover: a project whose suite runs in four seconds would otherwise permit
 * dozens of rounds inside one timeout, each spending a full model round to re-read the
 * same failure. Two rather than three because of what a round is worth rather than what
 * it costs: the first retry is handed the suite's output, which is genuinely new
 * information; the second is handed the same complaint about the same code by an agent
 * that has already tried once, and the honest prior is that it thrashes.
 *
 * Not a worker knob. `verify:` could carry one and it would be a knob set from nothing —
 * there is no corpus of retried modifier runs to pick a number from, and a setting that
 * exists before its evidence does is how `failureBreakerThreshold` came to mean nothing
 * for as long as it did. When there are retried runs to read, this constant is where the
 * number is, and moving it out of here is one line.
 */
export const MAX_MODIFIER_ROUNDS = 2

/**
 * Lenses whose failure another round could plausibly repair.
 *
 * An allowlist, not a denylist, and it fails closed: a lens added later — a worker's own
 * `expectations` entry, an agent lens nobody has argued about yet — gets no retry until
 * somebody decides it deserves one. The alternative is that a new check quietly starts
 * costing a second model round for a verdict it will reach again.
 *
 * `review` was argued about, and it earns its place on exactly the test lens's argument
 * even though the two failures look nothing alike. A red suite is retryable because the
 * gate produced something the agent can act on: the name of the test that broke. A
 * refused review is retryable for the same reason and with more of it — the rejection is
 * prose written *for* the agent, naming what is wrong and frequently what would fix it,
 * and `retryPrompt` hands it back verbatim. That is the most actionable rejection this
 * gate can produce.
 *
 * What is not retryable is a review that never *happened*, and `permanence` keeps those
 * apart on `review.ran` exactly as it does on `tests.ran`. A run that could not review
 * its diff — no runtime seam, no budget left, no verdict written — is a fact about the
 * run: another round produces another patch that also cannot be reviewed.
 *
 * `project-image` earns its place more strongly than either, because for that worker the
 * retry is not an improvement on the loop — it *is* the loop. A containerise worker writes
 * a Dockerfile it cannot build and a test command it cannot run: there is no docker socket
 * in a sandbox (§4.6) and it is sitting in `ogun/base`, which has none of the toolchain it
 * is describing. The gate is the only thing that ever tells it whether any of it works, so
 * the round after the gate is its first and only sight of a build log.
 */
const RETRYABLE_LENSES = new Set<string>([TESTS_LENS, REVIEW_LENS, PROJECT_IMAGE_LENS])

export type RetryDecision =
  | { retry: false; reason: string }
  | {
      retry: true
      reason: string
      /**
       * What the retry round is given as its own timeout, so it cannot eat the gate's
       * share. Passed to `sandbox.exec`, which otherwise applies the sandbox's timeout —
       * the *whole* job budget — to every round it is asked to run.
       */
      agentBudgetMs: number
      /** What is being held back for the gate, and why the round got what it got. */
      reserveMs: number
    }

export function retryDecision(input: {
  /** 1-based, and the round that was just graded. */
  round: number
  maxRounds: number
  permissions: 'observer' | 'reviewer' | 'modifier'
  gates: GateResult[]
  tests: VerifyOutcome['tests']
  /** Absent when this worker asked for no review of its diff, which is most of them. */
  review?: VerifyOutcome['review']
  /** Absent for every worker that is not bootstrapping a project image, which is most of them. */
  image?: VerifyOutcome['image']
  /** `deadline - Date.now()`, taken by the caller so this function is pure. */
  remainingMs: number
}): RetryDecision {
  /**
   * Retry is a modifier concept (§5.2, settled). A reviewer's gate decides whether
   * findings persist; re-delivering a rejected findings document to the same agent is a
   * different feature with a different failure mode, and it is not this one.
   */
  if (input.permissions !== 'modifier') {
    return { retry: false, reason: 'retry is a modifier concept; this run is not one' }
  }

  const failed = input.gates.filter((g) => !g.passed)
  if (failed.length === 0) return { retry: false, reason: 'the gate passed; nothing to retry' }

  /**
   * Ahead of the round cap, because when both are true this is the more useful sentence.
   * "You are out of rounds" invites somebody to raise the cap; "no round can change this"
   * tells them the cap was never the problem.
   */
  const permanent = failed
    .map((g) => permanence(g, input.tests, input.review, input.image))
    .filter((r): r is string => r !== undefined)
  if (permanent.length > 0) {
    return {
      retry: false,
      reason:
        `no second attempt: ${permanent.join('; ')}. That is a fact about this run rather ` +
        'than a question another round could answer',
    }
  }

  if (input.round >= input.maxRounds) {
    return {
      retry: false,
      reason:
        `no second attempt: this run has used all ${input.maxRounds} of its rounds and the ` +
        `gate still refuses it (${failed.map((g) => g.name).join(', ')})`,
    }
  }

  /**
   * The reserve, and the reason it is a measurement rather than a constant.
   *
   * The gate has to run the suite again after the retry exits, and the only honest
   * estimate of what that costs is what it just cost. A fixed reserve would be a second
   * number able to disagree with `timeoutMs` — the same objection `testsCheck` makes to
   * giving the gate a timeout of its own — and it would be wrong in both directions: too
   * small on a repository whose suite takes ten minutes, absurdly large on one whose
   * suite takes four seconds.
   *
   * `permanence` has already refused every case where no measurement exists, so this is a
   * backstop for a future retryable lens that fails without the suite having run at all.
   */
  /**
   * Absence and zero are kept apart, deliberately, and getting that wrong is a real bug
   * rather than a style point: a suite that finished in under a millisecond measures `0`,
   * which is a measurement, and folding it into "nothing measured" would refuse a second
   * round to exactly the projects whose gate is cheapest to run again.
   */
  const suiteMs = input.tests?.durationMs
  const imageMs = input.image?.durationMs
  if (suiteMs === undefined && imageMs === undefined) {
    return {
      retry: false,
      reason:
        'no second attempt: nothing measured what this gate costs to run again — no suite ' +
        'and no image build finished — so the share of what remains that would have to be ' +
        'held back for it could not be worked out',
    }
  }

  /**
   * What the gate will cost again, plus one suite run for the agent itself.
   *
   * The reserve is everything the *next* gate has to do over: the suite, and — for a
   * worker that asked for one — the review of the diff, which is a model round and is not
   * free. A reserve covering only the suite was right while the suite was the whole gate;
   * with a review lens it sends a round out with enough budget to write a patch and not
   * enough for the gate to finish judging it, which produces "the review never happened"
   * and refuses to publish for a reason that reads like a broken harness rather than a
   * bad patch. Both halves are measurements of what each step just cost, for the reason
   * given above: a constant here would be a second number able to disagree with
   * `timeoutMs`.
   *
   * The extra suite run on top is for the *agent* — `references/making-a-change.md` §5
   * tells a modifier to prove its change before it finishes, and a round that cannot
   * afford a single suite run is a round that must guess. A retry that guesses is a retry
   * that produces a second red patch and spends the rest of the budget doing it.
   */
  const reviewMs = input.review?.durationMs ?? 0
  const reserveMs = (suiteMs ?? 0) + reviewMs + (imageMs ?? 0)
  /**
   * What the *agent's* round has to be worth to be worth granting, and the one place a
   * bootstrap run differs.
   *
   * For an ordinary modifier this is one suite run, per `references/making-a-change.md`
   * §5. A bootstrap agent cannot run either half — no docker socket, and it is in
   * `ogun/base` rather than in the image it is describing — so `imageMs` here is not "time
   * for the agent to build". It is the floor that keeps a second round from being shorter
   * than the gate that will judge it: a round given less time than one build takes is a
   * round whose gate is refused for budget before it starts, which is a worse artefact
   * than no round at all. A measurement rather than a constant, on the same grounds the
   * reserve is.
   */
  const agentShareMs = (suiteMs ?? 0) + (imageMs ?? 0)
  if (input.remainingMs < agentShareMs + reserveMs) {
    return {
      retry: false,
      reason:
        `no second attempt: ${Math.round(input.remainingMs / 1000)}s of the job's timeout ` +
        `remain and the gate needs ${Math.round(reserveMs / 1000)}s to judge a patch again ` +
        `(the suite takes ${Math.round((suiteMs ?? 0) / 1000)}s` +
        (imageMs ? `, building the image ${Math.round(imageMs / 1000)}s` : '') +
        (reviewMs > 0 ? `, the review of the diff ${Math.round(reviewMs / 1000)}s` : '') +
        `), on top of ${Math.round(agentShareMs / 1000)}s for the agent itself. A round the gate cannot finish ` +
        'judging produces "the suite never ran", or a diff nothing reviewed, which ' +
        'refuses to publish for a reason that looks like a broken harness rather than a ' +
        'bad patch',
    }
  }

  return {
    retry: true,
    agentBudgetMs: input.remainingMs - reserveMs,
    reserveMs,
    reason:
      `retrying: ${failed.map((g) => g.name).join(', ')} failed, ` +
      `${Math.round((input.remainingMs - reserveMs) / 1000)}s for the agent with ` +
      `${Math.round(reserveMs / 1000)}s held back for the gate`,
  }
}

/**
 * Why this failed gate is permanent, or `undefined` if it is not.
 *
 * A reason rather than a boolean, because the reasons are not interchangeable and the
 * caller has no way to reconstruct them. "The suite never ran" and "a commit message
 * closes an issue" are both unretryable and one of them is fixed by giving the job more
 * time while the other is fixed by a person reading the patch — telling them apart is the
 * ledger's whole job (principle 6), and a decision that said only "not retryable" would
 * be the collapse this codebase keeps refusing to make.
 *
 * A `tests` failure is retryable only when the suite actually *ran*: `ran: false` covers
 * a project with no test command and a gate that started with the budget already spent,
 * and neither is repaired by writing more code. That is the distinction
 * `VerifyOutcome.tests` was split in two to keep, used here for the first time.
 */
const permanence = (
  gate: GateResult,
  tests: VerifyOutcome['tests'],
  review: VerifyOutcome['review'],
  image: VerifyOutcome['image'],
): string | undefined => {
  if (!RETRYABLE_LENSES.has(gate.name)) {
    return `${gate.name} failed, and it is not a lens another round can repair`
  }
  if (gate.name === TESTS_LENS) {
    if (tests?.ran !== true) {
      return "the project's suite never ran, so no round produced anything to act on"
    }
    if (tests.durationMs === undefined) {
      return "the project's suite never finished, so nothing measured what the gate would need again"
    }
  }
  /**
   * The bootstrap gate, kept apart on exactly the tests lens's distinction: a build that
   * *ran* and failed is a Dockerfile another round can fix, and everything before the
   * build is a fact about what this run produced.
   *
   * The three cases below are all "nothing measured what a second gate would cost", and
   * they are given three sentences rather than one because the repairs are unrelated —
   * one is a patch that did not contain a Dockerfile, one is a job that needs longer, and
   * the third is a suite that hung. A single "not retryable" would send whoever reads it
   * to look at all three.
   */
  if (gate.name === PROJECT_IMAGE_LENS) {
    if (image?.ran !== true) {
      return (
        'no image was built from this patch, so nothing measured what another round would ' +
        'cost to judge — the reason above says what was missing'
      )
    }
    if (image.durationMs === undefined) {
      return 'the image build never finished, so nothing measured what the gate would need again'
    }
    if (tests?.ran === true && tests.durationMs === undefined) {
      return (
        "the proposed suite never finished inside the image, so nothing measured what the " +
        'gate would need again'
      )
    }
  }
  if (gate.name === REVIEW_LENS && review?.ran !== true) {
    return (
      'the diff was never reviewed, so no round produced a complaint to act on — another ' +
      'attempt would produce another patch nothing could review either'
    )
  }
  return undefined
}

/**
 * What the agent is handed on its second round.
 *
 * A rejection is evidence, and a vague "try again" wastes the round this whole mechanism
 * exists to buy. So the gate's own detail goes back verbatim — for the test lens that is
 * the last forty lines the suite printed, which is the thing a person would look at
 * first, and it is safe to return because every byte of it came out of this sandbox in
 * the first place. Nothing here reveals anything the agent could not already read: the
 * test command is in the workspace, the lens names are its own gate, and the budget
 * numbers are its own clock.
 *
 * The three instructions after it are each a failure mode that has cost a whole round
 * somewhere:
 *
 *  - **Your work is still here.** §5.2 settled that the workspace is provisioned once and
 *    every retry reuses it, which means an agent that starts over is re-doing work it
 *    already has and paying twice for it.
 *  - **Commit forward.** The obvious repair for "my patch was rejected" is `--amend` or
 *    `reset`, and an agent that resets past the pinned base makes the run unextractable —
 *    at which point everything, including the first round's work, is deleted with the
 *    workspace. This is the one instruction whose absence loses more than the round.
 *  - **Reverting is a result.** A modifier that cannot get the suite green should undo
 *    its change and say so, which is an `approved` run with a note rather than a second
 *    red patch. Said out loud because the pressure at this point in a round is entirely
 *    the other way.
 *
 * And one thing it is told that used to be the opposite. This prompt said "a run that ends
 * refused produces no pull request at all", which was true and was the sharpest thing in
 * it; a patch that passed the tests lens is now pushed to a draft pull request before the
 * review of it runs, so what a refused round ends with is a draft nobody has cleared. The
 * replacement is not softer — the next round's commits land on that same branch, which
 * means the thing an agent is being asked to improve is already somewhere a person can
 * see.
 */
export function retryPrompt(input: {
  round: number
  maxRounds: number
  gates: GateResult[]
  agentBudgetMs: number
  reserveMs: number
  /** Workspace root as the *agent* sees it, which is not the host path (§5.1). */
  guestRoot: string
  outputPath: string
  /**
   * A `bootstrap: project-image` round, which is told something different at the end.
   *
   * The ordinary closing advice is "run the suite yourself while you still have time to
   * act on what it says", and for this worker that is not merely unhelpful — it is
   * impossible, and instructions an agent cannot follow are how a round gets spent
   * looking for a docker socket that is not there. What it can do instead is read the
   * build log it has just been handed, which is the first and only sight of one it will
   * get.
   */
  bootstrap?: boolean
}): string {
  const failed = input.gates.filter((g) => !g.passed)
  const minutes = Math.max(1, Math.round(input.agentBudgetMs / 60_000))

  return [
    'Your work was extracted and graded, and the verify gate refused to let it through.',
    `This is round ${input.round} of ${input.maxRounds}, and there is no round after the`,
    'last one. If your work passed the test gate it is already pushed to a draft pull',
    'request; your next commits go onto that same branch, and the draft is only handed to',
    'a person once the gate stops refusing it. A round that ends refused leaves a draft',
    'carrying this complaint.',
    '',
    'What the gate said, verbatim:',
    '',
    ...failed.map((g) => `[${g.name}] ${g.detail ?? 'failed, with no detail recorded'}`),
    '',
    'Your previous round\'s changes are still present in this workspace — it was never',
    'reset. Run `git status` and `git log` and `git diff` before you do anything else, and',
    'build on what is there. Starting over re-does work you already have.',
    '',
    'Commit forward. Do not `--amend`, `reset`, `rebase`, or check out another ref: the',
    'host is holding the commit this workspace was pinned to, and a HEAD that stops being',
    'a descendant of it cannot be turned into a patch at all. That would throw away this',
    'round *and* the last one.',
    '',
    `You have about ${minutes} minute(s). That is what remains of the job's timeout minus`,
    `the ${Math.round(input.reserveMs / 1000)}s the gate needs to judge a patch again after`,
    'you exit — it is not a fresh budget, and the gate does not get one either.',
    '',
    ...(input.bootstrap
      ? [
          'You cannot run any of this yourself: there is no docker socket in this sandbox',
          'and you are in `ogun/base`, not in the image you are describing. The output',
          'above is the only report you will get, and it is the whole of what the host saw.',
          'Read it as a build log, change the Dockerfile or the test command, and commit.',
          '',
          'If this repository cannot be containerised — its suite needs a credential, or a',
          'service nothing can put inside an image — `git revert` your own commits so the',
          'tree matches the base again and write your account of it to',
          `${input.guestRoot}/${input.outputPath} with \`ogun findings write\`, naming what`,
          'is in the way. A clear decline is a result: somebody can act on it. A Dockerfile',
          'that builds around the problem is a project registered with a gate that proves',
          'nothing.',
        ]
      : [
          'Run the suite yourself while you still have time to act on what it says.',
          '',
          'If you cannot get it green, `git revert` your own commits so the tree matches the',
          'base again and write your account of it to',
          `${input.guestRoot}/${input.outputPath} with \`ogun findings write\`. A run that`,
          'changed nothing and explained why is recorded as approved and is a better result than',
          'a red patch nobody can publish.',
        ]),
  ].join('\n')
}
