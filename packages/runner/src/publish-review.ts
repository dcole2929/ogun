import { findingsDocumentSchema, reviewComment, type RunOutcome } from '@ogun/core'
import type { PublishRemote } from './publish.ts'

/**
 * Put a reviewer's findings on the pull request they are about.
 *
 * ### Why this is not part of `publishIfReady`
 *
 * That function publishes a **patch**: it needs a local checkout, a scratch worktree, the
 * open pull request cap, a branch name, a base sha and a `--force-with-lease`. A review
 * has none of those. It needs one `gh pr comment`, and the only thing the two paths share
 * is `PublishRemote` — which is the seam that holds the credential, so sharing it is the
 * whole point and sharing anything else would be coincidence.
 *
 * Keeping them apart also keeps the dangerous half honest. `publishPatch` decides whether
 * a push is allowed against `changes.branch`, the open pull request cap and a prior
 * publish; none of those questions has an answer for a pull request Ogun did not open, and
 * a review of somebody else's code passing through a function whose job is to push is a
 * function one refactor away from pushing.
 *
 * ### Why it posts a comment and not a formal review
 *
 * GitHub will not let an account review its own pull request, and Ogun publishes as
 * whichever account holds the credential. On Ogun's own pull requests a
 * `CHANGES_REQUESTED` review is therefore impossible — the same wall `RequestFilter.label`
 * describes from the other side. A comment works on every pull request, Ogun's and
 * everybody else's, and one mechanism that always works beats two that each work half the
 * time. When Ogun has a GitHub App identity of its own this becomes a real review, and the
 * only thing that changes is which method of `PublishRemote` is called.
 */
export async function publishReview(input: {
  /** The one holder of the credential (ADR-0009, ADR-0010). */
  remote: PublishRemote
  /** `job.review` — the pull request, the round and the bound. */
  review: { repo: string; number: number; round: number; maxRounds: number }
  /**
   * What the agent wrote, exactly as it was reported: unvalidated, because the agent
   * wrote it, and re-parsed below rather than trusted.
   */
  document: unknown
  workerName: string
  runId: string
  /**
   * The model that read the diff, for the footer. See `reviewComment`.
   *
   * This worker *is* the reviewer — a `review-a-pr` run's own model is the one whose
   * opinion the comment carries — so it is the job's model and not `verify.reviewer`,
   * which is the model that grades a *modifier's* patch inside its gate.
   */
  model?: string
  runtime?: string
  /**
   * The outcome **the control plane recorded**, not the one this runner proposed.
   *
   * The gate is the whole reason to read it from there. A reviewer whose document failed
   * the schema lens, or whose citations failed the grounding check, is recorded as
   * `changes-requested` and *nothing was persisted* — so posting its prose would put a
   * review on somebody's pull request that Ogun's own record does not contain, and that
   * nobody can later look up, dismiss or re-adjudicate. The pull request is the one
   * surface where a review Ogun does not stand behind is indistinguishable from one it
   * does.
   *
   * So the comment goes up only on `approved`, which for a reviewer means "ran, gate
   * passed, findings persisted" — including the zero-findings case, which is a result and
   * is worth saying out loud.
   */
  outcome: RunOutcome
  /** The run timeline, so every refusal and failure here is visible where the run is. */
  note: (text: string, fields?: Record<string, unknown>) => void
}): Promise<void> {
  if (input.outcome !== 'approved') {
    input.note(
      `no review posted: the control plane recorded this run as "${input.outcome}", so its ` +
        'findings were not persisted and must not be posted as though they were',
    )
    return
  }

  /**
   * Re-parsed here rather than taken from the gate, for `gatherEvidence`'s reason: a
   * worker may legitimately skip the schema lens (§4.10), so "the gate passed" does not by
   * itself mean the document has the shape this renderer reads. A cast would turn a
   * missing `findings` array into a comment that says `undefined finding(s)`.
   */
  const parsed = findingsDocumentSchema.safeParse(input.document)
  if (!parsed.success) {
    input.note(
      'no review posted: the run reported no findings document this build can read, so ' +
        'there is nothing to say on the pull request',
    )
    return
  }

  const body = reviewComment({
    document: parsed.data,
    round: input.review.round,
    max: input.review.maxRounds,
    workerName: input.workerName,
    runId: input.runId,
    ...(input.model ? { model: input.model } : {}),
    ...(input.runtime ? { runtime: input.runtime } : {}),
  })

  try {
    await input.remote.comment({
      repo: input.review.repo,
      number: input.review.number,
      body,
    })
    input.note(
      `review posted on ${input.review.repo}#${input.review.number} — round ` +
        `${input.review.round} of ${input.review.maxRounds}, ` +
        `${parsed.data.findings.length} finding(s)`,
      {
        repo: input.review.repo,
        number: input.review.number,
        round: input.review.round,
        findings: parsed.data.findings.length,
      },
    )
  } catch (err) {
    /**
     * Noted, not thrown. The findings are already in the inbox — `cp.report` happened
     * before this — so what failed is the *delivery* of a review that exists, and a
     * reviewer whose run is marked `error` because GitHub was briefly unreachable would
     * feed the per-worker failure breaker on a fault that is not the worker's.
     *
     * The round is spent either way, and that is deliberate rather than overlooked: the
     * bound counts attempts, because an attempt is what cost a container. The alternative
     * — refund the round when the comment fails — means the budget depends on a live read
     * of GitHub, which is the second source of truth `ReviewBudget` refuses to have.
     */
    const detail = err instanceof Error ? err.message : String(err)
    input.note(
      `the review could not be posted on ${input.review.repo}#${input.review.number}: ` +
        `${detail}. The findings are in the inbox; this round is still counted against the ` +
        'bound.',
    )
    console.error(`[runner] run=${input.runId} review comment failed`, err)
  }
}
