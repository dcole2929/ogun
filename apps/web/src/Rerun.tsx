import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router'
import { api, isInFlight, type RunSummary } from './api.ts'

/**
 * Running a finished job again, in the two places somebody asks for it.
 *
 * One file rather than a copy in each page, because the interesting part is not the button
 * — it is what happens either side of it. Both surfaces have to invalidate the same two
 * queries, and both have to say the same thing about the same refusal; a second
 * implementation of either is a second place for the list and the run page to disagree
 * about whether a run can be repeated.
 *
 * Neither surface decides *whether* it can be. The server sends `rerun.available` with the
 * run, by the function that also enforces it on the way back in — see `rerunVerdict`. A
 * page that worked it out from the row in front of it would offer the control on a failed
 * first attempt whose second attempt opened a pull request, which is the one case the rule
 * exists to refuse.
 */
type Run = Pick<RunSummary, 'run' | 'rerun' | 'job'>

function useRerun(runId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: () => api.rerunRun(runId),
    onSuccess: async () => {
      /**
       * Both lists, because the press moves a row from one to the other: the job leaves
       * the finished table's "this can be repeated" state and appears in Waiting. The run
       * page refetches for the same reason — its own `rerun.available` is now false, since
       * the job is queued again and an unfinished job cannot be repeated.
       */
      await qc.invalidateQueries({ queryKey: ['runs'] })
      await qc.invalidateQueries({ queryKey: ['run', runId] })
    },
  })
}

/**
 * The control on the run page, in the header beside "all runs".
 *
 * Rendered only when it is offered. A disabled button with the reason hidden in a `title`
 * is the shape this started as and it is the worst of the options: the refusals here are
 * sentences about the state of the work — *this was published as #412* — and a tooltip on
 * a greyed control is where a sentence goes to not be read. The sentence has its own place
 * in the Result card below; see `RerunRefusal`.
 */
export function RerunButton({ run }: { run: Run }) {
  const rerun = useRerun(run.run.id)
  if (!offered(run, rerun)) return null

  return (
    <span className="row">
      {run.rerun?.available && (
        <button className="primary" disabled={rerun.isPending} onClick={() => rerun.mutate()}>
          {rerun.isPending ? 'Queueing…' : 'Run again'}
        </button>
      )}
      <Outcome rerun={rerun} toQueue />
    </span>
  )
}

/**
 * The same act as a word inside a sentence, for the Result column of the runs list.
 *
 * A bordered button in a nine-column table is a column's worth of furniture on every row
 * that has one, and the cell it belongs in already says `failed` — which is the word
 * somebody is reading when they decide to do this. `.linklike` exists for exactly this:
 * an action inside a sentence.
 */
export function RerunLink({ run }: { run: Run }) {
  const rerun = useRerun(run.run.id)
  if (!offered(run, rerun)) return null

  return (
    <>
      {' · '}
      {run.rerun?.available && (
        <button
          className="linklike"
          disabled={rerun.isPending}
          onClick={() => rerun.mutate()}
          title="queue this job again, in the same cycle run, with the same ticket"
        >
          {rerun.isPending ? 'queueing…' : 'run again'}
        </button>
      )}
      {/* The space is load-bearing. React renders adjacent elements with no whitespace
          between them, so without it the acknowledgement arrives welded to the control
          that produced it: "run againimplement is queued again". */}
      {rerun.data || rerun.error ? ' ' : null}
      <Outcome rerun={rerun} />
    </>
  )
}

/**
 * Whether this component has anything to show: the control, or what became of pressing it.
 *
 * The second half is the whole reason this is a function. A successful press invalidates
 * the runs query, the refreshed row comes back with `available: false` — correctly, since
 * the job is queued again and an unfinished job cannot be repeated — and a component that
 * rendered on availability alone therefore erased its own confirmation a few hundred
 * milliseconds after the press. The acknowledgement would arrive and vanish, which reads
 * exactly like a button that did nothing.
 */
const offered = (run: Run, rerun: ReturnType<typeof useRerun>): boolean =>
  (run.rerun?.available ?? false) || rerun.data !== undefined || rerun.error !== null

/**
 * Why the control is not there, when the answer is worth a reader's attention.
 *
 * Only the refusals about *finished* work: a job that has not finished is explained
 * already by every other part of the page saying it is running, and repeating it as "there
 * is nothing to do again yet" is the page arguing with itself. `isInFlight` is the
 * predicate that decides, rather than a second reading of the state string — one rule, so
 * the two pages cannot disagree about the same row (see its own note).
 */
export function RerunRefusal({ run }: { run: Run }) {
  if (run.rerun === undefined || run.rerun.available) return null
  if (isInFlight(run)) return null
  return (
    <p className="muted" style={{ fontSize: 12, margin: '10px 0 0' }}>
      {/* An em dash and not a full stop: the server's reasons are written as the second
          half of a sentence — they are also what `ogun rerun` prints after `error:` — so a
          period here would be followed by a lowercase word. */}
      <strong>Cannot be run again</strong> — {run.rerun.reason}
    </p>
  )
}

/**
 * What the press did, in place.
 *
 * Nothing navigates: the page you were reading is the page that explains why you pressed
 * it, and being thrown back to a list is how you lose the error message you were about to
 * go and act on.
 *
 * `toQueue` is for the run page only. The job that was just queued is in the Waiting table
 * on Runs: somewhere else when you are reading one run, and the very table three inches up
 * the page when you are reading the list — where a link to the page you are already on
 * teaches a reader that this control's links do nothing.
 */
function Outcome({
  rerun,
  toQueue,
}: {
  rerun: ReturnType<typeof useRerun>
  toQueue?: boolean
}) {
  if (rerun.error) {
    /**
     * The server's own sentence — `json` unwraps `{ error }` so this is the reason and not
     * the transport. Reached when the verdict changed between the page being painted and
     * the press: somebody else pressed first, or the breaker opened in between. Rare, and
     * exactly the moment a reader needs the sentence rather than a status code.
     */
    return (
      <span className="error" style={{ fontSize: 12 }}>
        {rerun.error.message}
      </span>
    )
  }
  if (!rerun.data) return null
  return (
    <span className="muted" style={{ fontSize: 12 }}>
      {`${rerun.data.nodeKey} is queued again`}
      {rerun.data.reopened.length > 0 &&
        `, and ${rerun.data.reopened.join(', ')} ${
          rerun.data.reopened.length === 1 ? 'runs' : 'run'
        } after it`}
      {rerun.data.reach === 'unmatched' && (
        <span className="error">
          {` — no runner advertises ${(rerun.data.missing ?? []).join(', ')}`}
        </span>
      )}
      {toQueue && (
        <>
          {' — it is in '}
          <Link to="/runs">Waiting</Link>
        </>
      )}
    </span>
  )
}
