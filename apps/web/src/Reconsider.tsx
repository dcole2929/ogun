import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { api, type EmissionCandidate, type SourceEmission } from './api.ts'
import { exact, when } from './ui.tsx'

/**
 * Letting one ticket be emitted again, from the list that says it never will be.
 *
 * This is the single-ticket half of `ogun reconsider`. The classes — every emission nothing
 * judged, every one a worker declined — are deliberately **not** here: they can queue a
 * night's work in one press, the thing worth reading before you do is a table of what each
 * attempt cost, and a page that renders eleven rows and a button is a page where the button
 * is the only part anybody reads. The terminal is where that selection belongs, and its
 * output is the preview. What a row on this page answers is the question the row itself
 * provokes — *this ticket was declined in November and I have rewritten the evaluator since*.
 *
 * ### Press, read, press
 *
 * The first press previews and writes nothing; it is the same dry run the CLI defaults to,
 * through the same route. Two presses rather than a confirm dialog because the thing that
 * makes this safe is not a second click — it is *reading the sentence*: which worker
 * declined it, what the attempt cost, and which source will look again and how often. A
 * modal asking "are you sure?" carries none of that.
 *
 * Neither half decides whether the claim may be released. The server sends a verdict with
 * the preview, by the function that also enforces it on apply (`forgetVerdict`), so a
 * ticket whose work is already a pull request shows the refusal rather than a button.
 */

/**
 * Whether a row is worth offering the control at all — and the answer is every row, which
 * is why this reads the emission rather than guessing at its fate.
 *
 * The list this sits in shows emissions with `outcome: 'emitted'`, and whether one of those
 * became a pull request, is still running, or was declined is not on the wire here; only
 * the preview knows. So the control is offered everywhere and the refusal arrives on the
 * press. The alternative — sending every emission's fate with the list so the button could
 * be hidden — is a fate computed for rows nobody will click, and a second place for the
 * rule to live.
 */
export function ReconsiderRow({
  slug,
  emission,
}: {
  slug: string
  emission: SourceEmission
}) {
  const qc = useQueryClient()
  const [preview, setPreview] = useState<EmissionCandidate | null>(null)
  const [missing, setMissing] = useState(false)

  const ask = useMutation({
    mutationFn: (apply: boolean) => api.reconsider(slug, [emission.externalKey], apply),
    onSuccess: async (result) => {
      const found = result.candidates[0] ?? result.refused[0] ?? null
      setPreview(found)
      setMissing(found === null)
      /**
       * Only on the write, and the write is the one that changed the list: the row's
       * `forgottenAt` arrives from the server and the card beside it stops promising that
       * this ticket will never come back. Invalidating after a *preview* would refetch the
       * list to learn nothing, and would throw away the preview with it.
       */
      if (result.applied) await qc.invalidateQueries({ queryKey: ['sources', slug] })
    },
  })

  /**
   * A row whose claim is already released says so and offers nothing. The press has
   * happened; what has not is the poll, which is why the instant is shown rather than a
   * word like "done".
   */
  if (emission.forgottenAt) {
    return (
      <span className="muted">
        {' · '}
        <strong title={exact(emission.forgottenAt)}>reconsidered {when(emission.forgottenAt)}</strong>
        {' — the next poll emits it again'}
      </span>
    )
  }

  if (ask.error) {
    return (
      <>
        {' · '}
        <span className="error">{ask.error.message}</span>
      </>
    )
  }

  if (missing) {
    // Only reachable if the row and the ledger disagree, which happens when the list in
    // front of you is a minute old and somebody else has acted. Saying so beats a silence.
    return <span className="muted">{' · no live claim on it any more'}</span>
  }

  if (preview === null) {
    return (
      <>
        {' · '}
        <button
          className="linklike"
          disabled={ask.isPending}
          onClick={() => ask.mutate(false)}
          title="what would happen if this ticket were emitted again"
        >
          {ask.isPending ? 'reading…' : 'reconsider'}
        </button>
      </>
    )
  }

  if (!preview.verdict.allowed) {
    return (
      <div className="error" style={{ fontSize: 12, marginTop: 2 }}>
        <strong>Cannot be reconsidered</strong> — {preview.verdict.reason}
      </div>
    )
  }

  if (preview.forgottenAt) {
    return (
      <span className="muted">
        {' · '}
        <strong>claim released</strong>
        {preview.willBePolled
          ? ` — ${preview.willBePolled.source} polls every ${preview.willBePolled.pollMinutes}m and emits it again if it still passes its filter`
          : ' — but no enabled source would poll it back'}
      </span>
    )
  }

  return (
    <div style={{ fontSize: 12, marginTop: 2 }}>
      <div className="muted">
        {preview.story}
        {preview.spentCents !== null && ` · it cost ${money(preview.spentCents)}`}
      </div>
      <div className="muted">
        {/* The honest caveat, before the press and not after it. Releasing the claim is
            necessary and not sufficient: the next poll reads the tracker live, so a ticket
            that has since been closed or moved stays exactly where it is. */}
        {preview.willBePolled
          ? `${preview.willBePolled.source} polls every ${preview.willBePolled.pollMinutes}m, and re-emits it if it still passes that source's filter.`
          : 'No enabled source would poll this back — releasing the claim would change nothing.'}
      </div>
      <span className="row" style={{ marginTop: 4 }}>
        <button disabled={ask.isPending} onClick={() => ask.mutate(true)}>
          {ask.isPending ? 'releasing…' : 'Release the claim'}
        </button>
        <button className="linklike" onClick={() => setPreview(null)}>
          cancel
        </button>
      </span>
    </div>
  )
}

/** Whole cents under a dollar: a scope evaluation costs eleven of them. */
const money = (cents: number): string =>
  cents < 100 ? `${cents}c` : `$${(cents / 100).toFixed(2)}`
