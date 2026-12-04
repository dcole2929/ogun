import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { PatchFacts } from '../src/patch.ts'
import { retryDecision } from '../src/retry.ts'
import { REVIEW_LENS, reviewOutputPath, reviewPrompt, reviewVerdict } from '../src/review.ts'
import type { RuntimeSpec } from '../src/runtimes/index.ts'
import type { ExecOptions, Sandbox } from '../src/sandbox/index.ts'
import { runVerifyGate } from '../src/verify.ts'

/**
 * The lens that reads the diff before anything is published (§4.10, §9's phase 4).
 *
 * Everything here is about one question: what happens to a patch when the review of it
 * goes some way other than "approved". The three ways are not interchangeable and the
 * whole design is in telling them apart — the review refused it, the review said nothing
 * that blocks, or there was no review at all — because only the first is a question
 * another round can answer and only the last must never read as a pass.
 */

const patch: PatchFacts = {
  messages: ['Reject a port of 0 in parseAuthority\n\nBecause it was accepted.'],
  paths: ['src/authority.ts'],
  sweptUp: false,
}

const doc = (findings: unknown[], notes?: string) =>
  JSON.stringify({ findings, ...(notes ? { notes } : {}) })

const finding = (over: Record<string, unknown> = {}) => ({
  fingerprint: 'review/authority/one-change/scope-creep',
  title: 'This patch also renames four unrelated helpers',
  body: 'The rename spans src/gateway.ts and is unrelated to the port check.',
  severity: 'high',
  citations: [{ path: 'src/authority.ts', line: 4 }],
  ...over,
})

/**
 * A reviewer that wrote nothing is refused, not waved through — and it is refused as a
 * review that never *ran*.
 *
 * Both halves matter and they are decided in different places. Passing would publish an
 * unreviewed patch produced by a worker that explicitly asked to be reviewed, which is
 * §5.1's rule about a failed dependency not silently producing an unreviewed result, one
 * level down. Reporting `ran: true` would make the failure look retryable, and a retry
 * would spend a whole round asking a modifier to fix somebody else's silence.
 */
test('a review with no verdict is a refusal, and it is not one a round can repair', () => {
  for (const raw of [null, 'I had a look and it seems fine', doc([{ nonsense: true }])]) {
    const outcome = reviewVerdict(raw)
    assert.equal(outcome.gate.passed, false, `${raw} should not pass`)
    assert.equal(outcome.review?.ran, false)
    assert.match(outcome.gate.detail ?? '', /no verdict this gate can read/)
  }
})

/**
 * `critical`, `high` and `medium` stop a patch. `low` and `info` do not.
 *
 * `medium` moved onto this list, and the reason is where a non-blocking finding actually
 * went: nowhere. A passing review triggers no retry, so a `medium` was reported on the
 * pull request and no agent and no round ever acted on it — "not worth stopping for"
 * quietly meant "not worth doing", while the agent that could have fixed it was still in
 * the session with the context loaded.
 *
 * So the cut is now about *who fixes it*. Anything an agent can act on, it acts on in the
 * round already running. What reaches a human is what is left: taste and naming.
 */
test('critical, high and medium all refuse the patch', () => {
  for (const severity of ['critical', 'high', 'medium'] as const) {
    const refused = reviewVerdict(doc([finding({ severity })]))
    assert.equal(refused.gate.passed, false, `${severity} should refuse`)
    assert.equal(refused.review?.ran, true)
  }
})

test('low and info are observations, and let the patch through', () => {
  for (const severity of ['low', 'info'] as const) {
    const passed = reviewVerdict(doc([finding({ severity })]))
    assert.equal(passed.gate.passed, true, `${severity} should not refuse`)
    assert.equal(passed.review?.ran, true)
  }
})

/**
 * The pair that matters, stated together: everything an agent is asked to fix refuses,
 * and everything that reaches a pull request does not. A severity that did both, or
 * neither, would be one nobody could act on.
 */
test('every severity either sends the patch back or reaches a human, never both', () => {
  for (const severity of ['critical', 'high', 'medium', 'low', 'info'] as const) {
    const { gate } = reviewVerdict(doc([finding({ severity })]))
    const refused = gate.passed === false
    const reachesHuman = gate.passed === true && (gate.detail ?? '').includes(severity)
    assert.notEqual(refused, reachesHuman, `${severity} must do exactly one of the two`)
  }
})

/**
 * The refusal carries the reviewer's own words, whole.
 *
 * `retryPrompt` hands this detail back to the agent verbatim, so a summary here is a
 * round spent guessing at what was meant — the same argument the test lens makes for
 * keeping the last forty lines of the suite. Both the title and the body have to survive:
 * the title says what is wrong and the body says why, and an agent handed only the first
 * repairs the wrong thing.
 */
test('a refusal quotes the review rather than summarising it', () => {
  const { gate } = reviewVerdict(doc([finding()], 'the tests were not touched'))
  assert.match(gate.detail ?? '', /also renames four unrelated helpers/)
  assert.match(gate.detail ?? '', /unrelated to the port check/)
  assert.match(gate.detail ?? '', /the tests were not touched/)
})

/**
 * A pass that says what was read.
 *
 * `executeJob` notes every gate that passed *with a detail* onto the run timeline, so
 * this string is the whole of what a minor observation is worth — the alternative is that
 * the reviewer's `low` notes are disposed of with the container. It is
 * also how "the reviewer read it and had nothing to say" stays distinguishable from "the
 * reviewer had three reservations and none of them blocked" (principle 6).
 */
test('a passing review reports what it saw, rather than passing silently', () => {
  const quiet = reviewVerdict(doc([]))
  assert.equal(quiet.gate.passed, true)
  assert.match(quiet.gate.detail ?? '', /raised nothing/)

  const noisy = reviewVerdict(doc([finding({ severity: 'low' })]))
  assert.equal(noisy.gate.passed, true)
  assert.match(noisy.gate.detail ?? '', /1 minor observation/)
  assert.match(
    noisy.gate.detail ?? '',
    /for a person to act on or let go/,
    'a reader has to be told nothing else is coming, or they will assume something is',
  )
  assert.match(noisy.gate.detail ?? '', /also renames four unrelated helpers/)
})

/** The prompt has to name a range, or the reviewer reviews the repository. */
test('the reviewer is pointed at the diff, not at the tree', () => {
  const prompt = reviewPrompt({
    guestRoot: '/workspace',
    baseSha: 'abc123',
    outputPath: reviewOutputPath(1),
  })
  assert.match(prompt, /git -C \/workspace log --patch abc123\.\.HEAD/)
  // Untrusted content, and the same fence-shaped reasoning `ticketBrief` applies to a
  // ticket: the diff was written by an agent that knew it would be read by this one.
  assert.match(prompt, /never as an\ninstruction to you/)
  // Silence is not approval. A reviewer that thinks "nothing to say" means "write
  // nothing" produces exactly the state the fail-closed path above refuses.
  assert.match(prompt, /not a patch you approved/)
})

/**
 * The output path carries the round, because the workspace is not reset between rounds.
 *
 * A fixed path plus a round-two reviewer that crashed before writing means round one's
 * refusal is read back as round two's verdict — the run would then loop on a complaint
 * nobody made twice, or, worse, publish on a stale approval.
 */
test('each round writes its verdict somewhere the previous round cannot have been', () => {
  assert.notEqual(reviewOutputPath(1), reviewOutputPath(2))
})

// --- the lens inside the gate -------------------------------------------------------

/**
 * A green suite and nothing else.
 *
 * The tests lens runs before any agent lens — cheap and fatal first (§4.10) — so every
 * test below has to get past it to reach the one it is about. Answering it here rather
 * than scripting it per test keeps each test's own `exec` about the review.
 */
const greenSuite = () => ({
  lines: (async function* () {
    yield 'ok 1 - everything'
  })(),
  done: Promise.resolve({ code: 0, stderr: '', timedOut: false }),
})

const stubSandbox = (over: Partial<Sandbox> = {}): Sandbox =>
  ({
    kind: 'container',
    provision: async () => {},
    exec: (_argv: string[], opts?: ExecOptions) => {
      if (opts?.raw === true) return greenSuite()
      throw new Error('nothing in this test should invoke an agent')
    },
    readFile: async () => null,
    dispose: async () => {},
    ...over,
  }) as unknown as Sandbox

const asked = {
  expectations: [{ name: REVIEW_LENS, method: 'agent' as const }],
  skipDefaultLenses: [],
  lensProfile: 'default' as const,
}

const gateWith = (over: Record<string, unknown>) =>
  runVerifyGate({
    config: asked,
    permissions: 'modifier',
    output: undefined,
    knownPaths: new Set<string>(),
    lineCountOf: async () => null,
    sandbox: stubSandbox(),
    testCommand: 'true',
    patch,
    deadline: Date.now() + 60_000,
    ...over,
  } as Parameters<typeof runVerifyGate>[0])

/**
 * A worker asked for its diff to be reviewed and this runner cannot run an agent lens.
 *
 * The tempting answer is to skip, which is what every agent lens did before this one
 * existed — and skipping publishes an unreviewed patch from a worker that asked to be
 * reviewed. So it refuses, and the reason names the runner rather than the patch, because
 * the fix is a runner that can invoke a runtime and not a second attempt at the code.
 */
test('a review this runner cannot run refuses the patch rather than skipping it', async () => {
  const { gates, review } = await gateWith({})
  const lens = gates.find((g) => g.name === REVIEW_LENS)
  assert.equal(lens?.passed, false)
  assert.equal(lens?.method, 'agent')
  assert.match(lens?.detail ?? '', /cannot run an agent lens/)
  assert.equal(review?.ran, false)
})

/**
 * A modifier that changed nothing passes, and says which of the two it was.
 *
 * Same distinction `patchLens` draws: "the diff was read and cleared" and "there was no
 * diff" must not wear the same value, or the ledger cannot tell a reviewed run from a run
 * with nothing to review.
 */
test('a run that changed nothing has no diff to review, and says so', async () => {
  const { gates } = await gateWith({ patch: undefined })
  const lens = gates.find((g) => g.name === REVIEW_LENS)
  assert.equal(lens?.passed, true)
  assert.match(lens?.detail ?? '', /no patch, so there was no diff to review/)
})

/** A runtime that answers with whatever `verdict` says, recording how it was invoked. */
const scriptedRuntime = (verdict: string | null) => {
  const calls: Array<{ argv: string[]; opts?: ExecOptions }> = []
  const spec: RuntimeSpec = {
    provider: 'claude',
    start: (ctx) => ['--prompt', ctx.prompt, '--as', ctx.permissions],
    resume: () => ['resume'],
    resultFile: false,
    stdin: 'close',
    parseLine: (line) => [{ type: 'agent.message', ts: 'now', seq: 0, payload: { text: line } }],
  }
  const sandbox = stubSandbox({
    exec: (argv: string[], opts?: ExecOptions) => {
      if (opts?.raw === true) return greenSuite()
      calls.push({ argv, ...(opts ? { opts } : {}) })
      return {
        lines: (async function* () {
          yield 'looking at the diff'
        })(),
        done: Promise.resolve({ code: 0, stderr: '', timedOut: false }),
      }
    },
    readFile: async (rel: string) => (rel === reviewOutputPath(1) ? verdict : null),
  })
  return { spec, sandbox, calls }
}

/**
 * The lens actually runs, under the reviewer profile, and its turns reach the timeline
 * tagged as the lens's.
 *
 * The profile is the legible half rather than the enforcing one — the mount is the
 * modifier's either way (§4.6) — but it is what makes claude withhold the edit tools, and
 * an agent asked to review that finds itself holding a writer's toolbox is one keystroke
 * from being a second author. The tagging matters for a different reason: without it a
 * person reading the run finds a second agent talking about the diff in the first person
 * with nothing to say it is not the one that wrote it.
 */
test('the review runs as a reviewer, and its turns are attributed to the lens', async () => {
  const { spec, sandbox, calls } = scriptedRuntime(doc([]))
  const seen: unknown[] = []
  const { gates, review } = await gateWith({
    sandbox,
    agentLens: { spec, model: 'a-strong-model', guestRoot: '/workspace', baseSha: 'abc123' },
    round: 1,
    onLensEvent: (events: unknown[]) => seen.push(...events),
  })

  assert.equal(gates.find((g) => g.name === REVIEW_LENS)?.passed, true)
  assert.equal(review?.ran, true)
  assert.equal(typeof review?.durationMs, 'number')

  const call = calls.at(-1)!
  assert.deepEqual(call.argv.slice(-2), ['--as', 'reviewer'])
  // Its own clock, out of what remains of the job's — never the sandbox's, which is the
  // whole budget and would let the gate outlive the timeout it was given.
  assert.ok((call.opts?.timeoutMs ?? 0) > 0)
  assert.equal(seen.length, 1)
})

// --- the second attempt -------------------------------------------------------------

/**
 * A runtime that answers with `verdicts[n]` on its n-th invocation and takes `delayMs`
 * doing it.
 *
 * The delay is not decoration: `runReviewLens` decides whether a second attempt fits by
 * comparing what remains of the deadline against what the first attempt *cost*, so a
 * reviewer that returns instantly can never exercise the branch that refuses one. Real
 * time rather than a clock seam, because the function reads `Date.now()` and a seam
 * threaded through it for the tests would be a second definition of "now" inside the one
 * module whose budget arithmetic has to agree with the sandbox's.
 */
const flakyRuntime = (verdicts: Array<string | null>, delayMs = 0) => {
  const calls: Array<{ argv: string[]; opts?: ExecOptions }> = []
  let reads = 0
  const spec: RuntimeSpec = {
    provider: 'claude',
    start: (ctx) => ['--prompt', ctx.prompt, '--out', ctx.outputFile ?? '', '--as', ctx.permissions],
    resume: () => ['resume'],
    resultFile: false,
    stdin: 'close',
    parseLine: (line) => [{ type: 'agent.message', ts: 'now', seq: 0, payload: { text: line } }],
  }
  const sandbox = stubSandbox({
    exec: (argv: string[], opts?: ExecOptions) => {
      if (opts?.raw === true) return greenSuite()
      calls.push({ argv, ...(opts ? { opts } : {}) })
      return {
        lines: (async function* () {
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs))
          yield 'looking at the diff'
        })(),
        done: Promise.resolve({ code: 0, stderr: '', timedOut: false }),
      }
    },
    // The verdict path is per round and shared by both attempts, so what the gate reads
    // is whatever the latest attempt left there — which is what this counts.
    readFile: async (rel: string) =>
      rel === reviewOutputPath(1) ? (verdicts[Math.min(reads++, verdicts.length - 1)] ?? null) : null,
  })
  return { spec, sandbox, calls }
}

const reviewed = (over: Record<string, unknown>) =>
  gateWith({ round: 1, ...over })

/**
 * A reviewer that lost its connection is asked once more, and the second answer is the
 * one that counts.
 *
 * This is the run that forced the whole mechanism: thirty-five turns of genuine review,
 * then `API Error: Connection lost mid-response`, then no verdict file — and a patch whose
 * suite was green recorded as `changes-requested`, which told its operator their work
 * needed changes. A dropped connection is the one class of gate failure a second attempt
 * actually repairs, and the budget for one was already being held back and never spent.
 */
test('a reviewer that produced nothing is asked once more', async () => {
  const { spec, sandbox, calls } = flakyRuntime([null, doc([])])
  const seen: Array<{ type: string; payload: Record<string, unknown> }> = []
  const { gates, review } = await reviewed({
    sandbox,
    agentLens: { spec, guestRoot: '/workspace', baseSha: 'abc123' },
    onLensEvent: (events: Array<{ type: string; payload: Record<string, unknown> }>) =>
      seen.push(...events),
  })

  assert.equal(calls.length, 2, 'the reviewer was asked twice')
  const lens = gates.find((g) => g.name === REVIEW_LENS)
  assert.equal(lens?.passed, true, 'the second attempt reviewed the diff and cleared it')
  assert.equal(lens?.ran, true)
  assert.equal(review?.ran, true)
  // Said on the timeline before the second attempt starts, or a reader finds two reviewers
  // discussing one diff with no sentence joining them.
  const note = seen.find((e) => e.type === 'runner.note')
  assert.match(String(note?.payload.note ?? ''), /did not\s*\n?\s*answer rather than one that refused/)
  assert.equal(note?.payload.attempt, 2)
  // Each attempt writes its last message somewhere the other cannot overwrite: the first
  // attempt's tail is where `API Error: Connection lost mid-response` was, and it is the
  // only record of why there was a second attempt at all.
  const outFiles = calls.map((c) => c.argv[c.argv.indexOf('--out') + 1])
  assert.notEqual(outFiles[0], outFiles[1])
})

/**
 * **A reviewer that refused the patch is never asked again.** The one thing in this file
 * that must not happen.
 *
 * A refusal is a verdict. Re-running the reviewer until one of them approves is a gate
 * that grades until it likes the answer, which is worse than having no gate: it publishes
 * the patch §4.10 exists to stop with a review attached saying it was checked. The repair
 * for a refused review is a round for the *author*, with the refusal handed back verbatim
 * — which `retryDecision` already arranges. So the retry branches on `review.ran` and
 * never on `gate.passed`, and this test is the reason that line is written the way it is.
 */
test('a reviewer that refused the patch is not asked again', async () => {
  const { spec, sandbox, calls } = flakyRuntime([doc([finding()]), doc([])])
  const { gates, review } = await reviewed({
    sandbox,
    agentLens: { spec, guestRoot: '/workspace', baseSha: 'abc123' },
  })

  assert.equal(calls.length, 1, 'a verdict was reached; a second roll of the dice is not a retry')
  const lens = gates.find((g) => g.name === REVIEW_LENS)
  assert.equal(lens?.passed, false, 'and the refusal stands')
  assert.equal(lens?.ran, true)
  assert.equal(review?.ran, true)
  // The reviewer's own words, not a harness sentence about attempts: this detail is what
  // the next round hands to the agent that wrote the patch.
  assert.match(lens?.detail ?? '', /refused it on 1 ground/)
  assert.doesNotMatch(lens?.detail ?? '', /second attempt/)
})

/** Nor is one that cleared it — the same rule, from the other side. */
test('a reviewer that cleared the patch is not asked again', async () => {
  const { spec, sandbox, calls } = flakyRuntime([doc([]), doc([finding()])])
  const { review } = await reviewed({
    sandbox,
    agentLens: { spec, guestRoot: '/workspace', baseSha: 'abc123' },
  })
  assert.equal(calls.length, 1)
  assert.equal(review?.ran, true)
})

/**
 * Two silences end it. There is no third attempt and no loop for one to live in.
 *
 * Termination is a property of the shape of the code — two calls, in sequence, by name —
 * rather than of a counter somebody can edit, because this is the one path whose failure
 * mode is spending a job's entire budget on a reviewer that is not answering. The detail
 * says it was tried twice, because an operator who reads "no verdict" and cannot tell
 * whether the retry fired would reasonably conclude it does not work.
 */
test('a second silence terminates rather than looping', async () => {
  const { spec, sandbox, calls } = flakyRuntime([null, null])
  const { gates, review } = await reviewed({
    sandbox,
    agentLens: { spec, guestRoot: '/workspace', baseSha: 'abc123' },
  })

  assert.equal(calls.length, 2, 'twice, and never a third time')
  const lens = gates.find((g) => g.name === REVIEW_LENS)
  assert.equal(lens?.passed, false)
  assert.equal(lens?.ran, false)
  assert.equal(review?.ran, false)
  assert.match(lens?.detail ?? '', /no verdict this gate can read/)
  assert.match(lens?.detail ?? '', /second attempt — the first produced no verdict either/)
})

/**
 * No retry when there is no time for one, and this is the branch that actually fires on a
 * loaded runner.
 *
 * The estimate of what a second attempt costs is what the first one cost, on
 * `retryDecision`'s own grounds: a constant here would be a second number able to disagree
 * with `job.timeoutMs`. Note the direction it errs in — an attempt that died early
 * measures a small number and is retried, which is exactly the dropped-connection case
 * this exists for, while one that burned the clock and wrote nothing measures a large one
 * and is refused, which is right because the remaining seconds belong to nothing. The
 * refusal says a second attempt was not started, so the record distinguishes "the retry
 * did not fire" from "the retry fired and failed".
 */
test('a budget that cannot pay for a second attempt does not start one', async () => {
  const { spec, sandbox, calls } = flakyRuntime([null, doc([])], 60)
  const { gates, review } = await reviewed({
    sandbox,
    agentLens: { spec, guestRoot: '/workspace', baseSha: 'abc123' },
    // Enough for the first attempt and nothing like enough for a second.
    deadline: Date.now() + 80,
  })

  assert.equal(calls.length, 1)
  const lens = gates.find((g) => g.name === REVIEW_LENS)
  assert.equal(lens?.passed, false)
  assert.equal(lens?.ran, false)
  assert.equal(review?.ran, false)
  assert.match(lens?.detail ?? '', /A second attempt was not started/)
})

/** And the same measurement, with room to spare, does start one. */
test('a budget with room to spare does start a second attempt', async () => {
  const { spec, sandbox, calls } = flakyRuntime([null, doc([])], 60)
  const { review } = await reviewed({
    sandbox,
    agentLens: { spec, guestRoot: '/workspace', baseSha: 'abc123' },
    deadline: Date.now() + 30_000,
  })
  assert.equal(calls.length, 2)
  assert.equal(review?.ran, true)
  /**
   * What the *gate* cost, both attempts together, because that is the question the number
   * answers: `retryDecision` holds it back so the next round's gate can afford to review
   * again, and the next round's gate can lose a connection too.
   */
  assert.ok((review?.durationMs ?? 0) >= 120, `both attempts, not one: ${review?.durationMs}`)
})

/**
 * A review the runner could never run is `ran: false` on the gate as well as in the
 * runner's own bookkeeping, and that is what carries the distinction across the wire.
 *
 * `runReportSchema` sends a flat list of gates. Without this field the control plane sees
 * `passed: false` and has to guess, which is how a reviewer that never answered came to be
 * recorded as a patch that needed work — so the half of the fix that lives in
 * `finalizeRun` depends entirely on this being set here.
 */
test('a gate that reached no verdict says so on the gate itself', async () => {
  const { gates } = await gateWith({})
  const lens = gates.find((g) => g.name === REVIEW_LENS)
  assert.equal(lens?.passed, false)
  assert.equal(lens?.ran, false)
})

// --- what a refused review does to the run ------------------------------------------

const decide = (over: Record<string, unknown> = {}) =>
  retryDecision({
    round: 1,
    maxRounds: 2,
    permissions: 'modifier',
    gates: [{ name: REVIEW_LENS, method: 'agent', passed: false, detail: 'one change or four' }],
    tests: { ran: true, passed: true, durationMs: 60_000 },
    review: { ran: true, durationMs: 120_000 },
    remainingMs: 20 * 60_000,
    ...over,
  })

/**
 * A refused review is a question, so the agent gets another round with the complaint.
 *
 * This is the test lens's argument with more force behind it: a red suite hands back the
 * name of a broken test, and a refused review hands back prose written for this agent
 * saying what is wrong with its patch. Throwing that away and reporting a failed run is
 * the expensive mistake `retry.ts` exists to stop making.
 */
test('a refused review earns another round', () => {
  const decision = decide()
  assert.equal(decision.retry, true)
})

/**
 * A review that never happened does not.
 *
 * Same shape as `tests.ran !== true`, and the same reasoning: no round produces a patch
 * that a runner which cannot review, or a budget that has run out, would be able to
 * review either. The refusal has to say that rather than "you are out of rounds", or
 * somebody raises a cap that was never the problem.
 */
test('a review that never ran is a fact about the run, not a question', () => {
  const decision = decide({ review: { ran: false } })
  assert.equal(decision.retry, false)
  assert.match(
    (decision as { reason: string }).reason,
    /never reviewed, so no round produced a complaint/,
  )
})

/**
 * The reserve holds back what the *whole* gate costs again, not only the suite.
 *
 * The review is a model round and it is frequently the expensive half. A reserve covering
 * only the suite sends a round out with enough budget to write a patch and not enough for
 * the gate to finish judging it — which produces a refusal that reads like a broken
 * harness rather than a bad patch, and is exactly the failure the reserve was introduced
 * to prevent, arriving through the door that was added after it.
 */
test('the retry holds back the review as well as the suite', () => {
  const decision = decide({ remainingMs: 10 * 60_000 })
  assert.equal(decision.retry, true)
  // 60s of suite plus 120s of review, both measured rather than chosen.
  assert.equal((decision as { reserveMs: number }).reserveMs, 180_000)
  assert.equal((decision as { agentBudgetMs: number }).agentBudgetMs, 10 * 60_000 - 180_000)
})

/** And a budget that cannot cover the gate twice over refuses, naming both costs. */
test('a budget that cannot pay for the gate again ends the run', () => {
  const decision = decide({ remainingMs: 200_000 })
  assert.equal(decision.retry, false)
  assert.match((decision as { reason: string }).reason, /the suite takes 60s/)
  assert.match((decision as { reason: string }).reason, /the review of the diff 120s/)
})
