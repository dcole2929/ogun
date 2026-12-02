import { and, eq } from 'drizzle-orm'
import { schema } from '@ogun/core/db'
import type { Db } from '@ogun/core/db'
import { fleet, unmetRemedy } from './reach.ts'

const { jobs } = schema

/**
 * How many batches may be waiting on the same unmet capability before Ogun stops creating
 * more of them.
 *
 * Three, and the unit is **batches rather than jobs** because the two count different
 * things. A cycle with four modifiers in it produces four jobs on one night, all stuck on
 * the same unbuilt image; counting jobs would call that a backlog and halt the project
 * before it had repeated itself even once. Three batches is three *occasions* — three
 * nights, three source emissions — which is the thing the owner was objecting to.
 *
 * Why not one. The first repeat is genuinely ambiguous: the image may be mid-build, the
 * machine may be coming back this afternoon, somebody may be about to run `ogun image
 * build`, and `reach.ts` is deliberate that "no machine has this" is a fact about this
 * minute. Halting on the second occasion would make the brake fire on exactly the gaps that
 * close by themselves, which is how an operator learns to disable it.
 *
 * Why not thirty. By the third identical occasion the fact has outlived every transient
 * explanation available, and each further batch is a copy of work that is already queued
 * and already waiting for the same thing. Three is also what `failureBreakerThreshold`
 * defaults to for the per-worker breaker, and the instinct is the same: twice is luck,
 * three times is a pattern.
 *
 * A constant and not a `policies:` key, deliberately. The number is an argument, and that
 * argument is written here; a config key would invite tuning it without reading any of
 * this, and a project that wants a different answer wants it for a reason this mechanism
 * does not have a shape for yet (see the module comment on what is not built). The one
 * knob that exists is the real one: give a machine the capability.
 */
export const WITHHOLD_AFTER_BATCHES = 3

/** Why one node was not created, in the words that go to the ledger and to a person. */
export type Withholding = {
  /** The backed-up labels this node asked for — a subset of what it declared. */
  missing: string[]
  /** How many earlier cycle runs already have a job queued on them. */
  batches: number
  /** The sentence for `coverage.reason`: the cause, the count, and what to type. */
  reason: string
}

/**
 * The enqueue brake: whether this project should be given *more* work nothing can take.
 *
 * ### The gap this closes, and the one it deliberately does not
 *
 * A job whose `requires` no runner advertises is never offered to anything — the claim
 * query's `requires <@ labels` simply does not match — so it stays `queued`. Keeping it
 * there is the right trade and stays the behaviour: a runner is restarting, an image is
 * mid-build, somebody is about to run `ogun image build`, and discarding the night's work
 * for a gap that closes before lunch would be worse than the wait (`reach.ts` argues this
 * at length, and §4.3 reports the fact at three surfaces).
 *
 * What was unbounded is the *other* end. Nothing drains that queue, and the schedule keeps
 * adding to it, so a project whose image nobody builds accumulates one job per night
 * forever — thirty rows that all say the same sentence, and a queue depth as the only
 * symptom. Expiring the old jobs was the first design and is the wrong one twice: it throws
 * away the work the whole mechanism exists to save, and — since the queue only drains
 * because something stopped adding to it — a brake that cleared when the queue drained
 * would re-open, re-fill, and trip again, on a cycle whose period is the expiry window. The
 * brake below cannot do that, for the reason given under "how it clears".
 *
 * ### What it stops, and what it pointedly does not
 *
 * One node, not a project and not a cycle. A nightly whose modifier needs an unbuilt image
 * and whose three reviewers run in `ogun/base` keeps reviewing: the brake is asked about
 * each node's own `requires`, so it refuses exactly the work that could not have run.
 * Halting the whole run would stop reviewers that were working, which is a larger hole than
 * the one being filled.
 *
 * A node it does withhold gets the treatment an admission refusal gets — a `skipped` job
 * and a coverage row — and that is allowed here where expiry was not, because of *which*
 * copy is being dropped. Three batches of this node are queued and will run the moment a
 * machine advertises the label. What is not created is the fourth copy of them. Nothing is
 * lost that was not already waiting, and the ledger says so per batch.
 *
 * **A person pressing run is never braked** (see `StartCycleRunInput.byHand`). The operator
 * typing `ogun trigger` after building the image is the one caller whose work is *not* a
 * duplicate of what is queued — they are testing whether the fix took — and a brake that
 * answers them with "withheld" is a brake they will rip out. They are also bounded by their
 * own patience, which is the property the unattended paths lack.
 *
 * ### How it trips
 *
 * Per **label**, not per worker and not per project. The identity of the problem is the
 * capability nobody has: one unbuilt image backs up every modifier in the project, and that
 * is one fact with one fix, so the batches are counted against the label and any node
 * asking for a backed-up label is withheld. Counting per worker would hold `limit` batches
 * *each* and let a wide cycle rebuild the pile the brake exists to cap.
 *
 * Only `unmatched` counts, which is what keeps a restart from tripping it. A machine that is
 * rebooting, asleep or rebuilt still has its labels on its `runners` row, so its jobs are
 * `offline` — a fact about the fleet's uptime, which resolves itself — and neither the
 * backlog nor the candidate is ever counted from them, however long it is down.
 *
 * **A fleet with no registered runner at all is excluded**, and that is not a special case
 * so much as a different question. There every label is unadvertised — including the
 * `claude` and `docker` every worker carries — so a per-label brake would halt every
 * schedule on the control plane and file rows blaming labels nobody forgot to declare. The
 * fact is one fact with one fix, `ogun runner init`, and it is already said at the two
 * surfaces somebody is looking at: `ogun project sync` and the Runs page both branch on
 * exactly this, which is what `reindex.ts` carries `registeredRunners` for. Keeping the
 * brake out of it also keeps its scope honest: it is about a fleet that exists and is
 * missing one capability, which is the situation `requires` created and the only one where
 * "give that machine the capability" is a sentence anybody can act on.
 *
 * ### How it clears
 *
 * By itself, and with nothing stored. The brake *is* a reading of `jobs` and `runners`: the
 * moment a machine advertises the label, those queued jobs stop being `unmatched`, get
 * claimed, and the count that tripped it is gone. There is no `openedAt` to reset, which is
 * the opposite of the per-worker failure breaker on purpose — consecutive failures are
 * *history* that nothing else records, so that breaker has to latch and be cleared by hand,
 * while this condition is a live fact anybody can read off the queue. A latch here would be
 * a second copy of that fact, and the copy that is wrong the morning somebody builds the
 * image.
 *
 * It cannot oscillate, because the thing it stops is not the thing that drains the queue.
 * Withholding tonight's copy does not make the three queued jobs claimable; only a machine
 * does. So the condition clears exactly once, when the actual problem is fixed.
 *
 * ### How it relates to the failure breaker
 *
 * It does not overlap it, and the populations are different. `breakers` counts *consecutive
 * failures of one worker* — jobs that were claimed, ran, and broke — and refuses that
 * worker at admission until a person clears it. Those jobs never accumulate: a refused node
 * is written `skipped` immediately, so the queue does not grow and there is nothing to
 * apply backpressure to. This counts jobs that **never started at all** and never will,
 * which no failure count will ever see, and it is asked per label rather than per worker
 * because the fault is in the fleet rather than in the work. A worker whose breaker is open
 * never reaches this check at all — admission speaks first, and its sentence is the
 * operative one.
 */
export type QueueBrake = {
  /** `undefined` means create the job. Anything else is why it was not created. */
  verdict: (requires: string[]) => Withholding | undefined
}

/**
 * Read the queue and the fleet once, and answer per node.
 *
 * A snapshot for the same reason `fleet` is one: `startCycleRun` asks this of every node in
 * a graph, and a brake re-queried per node would let a claim landing halfway down the list
 * produce a cycle run whose nodes disagree about the same backlog. It is taken *before* the
 * transaction that creates the run, which is also what stops a wide cycle from tripping
 * itself — the nodes being created are not in the snapshot, so a four-modifier graph on
 * night one is counted as the zero batches it is.
 */
export async function queueBrake(db: Db, projectId: string): Promise<QueueBrake> {
  const machines = await fleet(db)
  // Nothing registered: a different problem, with one fix that two other surfaces already
  // name. See the type's comment. Returned before the queue is even read, because there is
  // no label-shaped answer to give about a fleet that does not exist.
  if (machines.live === 0) return { verdict: () => undefined }

  const waiting = await db
    .select({ cycleRunId: jobs.cycleRunId, requires: jobs.requires })
    .from(jobs)
    .where(and(eq(jobs.projectId, projectId), eq(jobs.state, 'queued')))

  /**
   * Label → the distinct cycle runs with a queued job nothing can claim on it.
   *
   * A set of cycle runs rather than a count of jobs, because one batch's four modifiers
   * waiting on one image is one occasion of the problem and not four.
   */
  const batchesByLabel = new Map<string, Set<string>>()
  for (const job of waiting) {
    const { reach, missing } = machines.verdict(job.requires)
    if (reach !== 'unmatched') continue
    for (const label of missing) {
      const batches = batchesByLabel.get(label) ?? new Set<string>()
      batches.add(job.cycleRunId)
      batchesByLabel.set(label, batches)
    }
  }

  return {
    verdict: (requires) => {
      // A node this fleet can serve — or one whose machine is merely asleep — is not this
      // function's business, whatever is piled up behind other labels. The one place that
      // decides what unreachable means stays `reach.ts`.
      const { reach, missing } = machines.verdict(requires)
      if (reach !== 'unmatched') return undefined

      const backedUp = missing.filter((label) => (batchesByLabel.get(label)?.size ?? 0) >= WITHHOLD_AFTER_BATCHES)
      if (backedUp.length === 0) return undefined

      // The worst of them, because the sentence is about the problem that has been true
      // longest, and a node asking for two backed-up labels has the worse of its two.
      const batches = Math.max(...backedUp.map((label) => batchesByLabel.get(label)!.size))
      return {
        missing: backedUp,
        batches,
        /**
         * The cause and the count first: `ogun coverage` prints the first sixty characters
         * of this, and the label is what tells a reader which of the two problems they
         * have. The remedy is composed now rather than at render time — see `unmetRemedy`.
         */
        reason:
          `${batches} batches are already queued waiting for ${backedUp.join(', ')}, which ` +
          `nothing in the fleet advertises, so this one was not enqueued — ` +
          unmetRemedy(backedUp),
      }
    },
  }
}

/**
 * What a person would need to be told, once per batch that was partly withheld.
 *
 * The structured fields and the prose both travel. `missing` and `batches` are what a
 * channel needs to recognise a repeat it has already sent; `reason` is the sentence written
 * where the fleet was known, so a notifier never has to compose one against a fleet it is
 * reading at a different moment (see `unmetRemedy`).
 */
export type WithheldNotice = {
  project: string
  cycle: string
  /** One entry per node that was not created. Never empty — see `announceWithheld`. */
  nodes: Array<{ worker: string } & Withholding>
}

/**
 * **The notifier seam.** One function, one call site, in the shape `PublishRemote` and
 * `LinearApi` use: everything above it is decisions, and this is the only thing that would
 * have to change to put the message somewhere a person actually looks.
 *
 * Today it writes a line to the control plane's log, which is the channel that exists. That
 * is enough to make the brake non-silent beside the two durable surfaces — a `withheld`
 * coverage row per node (principle 6: the night that did not happen has to leave evidence)
 * and the Runs page's standing queue — and it is deliberately not enough to count as
 * telling somebody who is asleep.
 *
 * What a real channel has to decide, and the reason none is wired here:
 *
 *  - **Where.** Ogun already holds a GitHub App installation token for every project it
 *    publishes from, so an issue comment on the repository is a message the operator already
 *    receives, with no new credential, no new dependency and no address to configure. Email
 *    would need all three. That choice is the owner's to make and is being made elsewhere.
 *  - **How often.** This fires once per braked batch, which is nightly for as long as the
 *    capability is missing — right for a log and wrong for anything that pushes. Dedupe
 *    belongs to the implementation because only the channel knows what "too often" is: the
 *    notice carries the cause and the batch count, which is what a once-per-cause rule needs
 *    to recognise a repeat.
 *
 * Failures are the caller's problem, not the cycle run's: a notifier that throws must not
 * take the batch with it, which is why this returns nothing and swallows nothing it did not
 * cause (the caller logs). Nothing here awaits a network, so it stays synchronous until
 * something needs otherwise.
 */
export function announceWithheld(notice: WithheldNotice): void {
  for (const node of notice.nodes) {
    console.warn(
      `[foreman] ${notice.project}/${notice.cycle}: did not enqueue ${node.worker} — ${node.reason}`,
    )
  }
}
