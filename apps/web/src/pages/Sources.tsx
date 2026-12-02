import { Fragment, useMemo, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router'
import {
  api,
  type CycleOption,
  type GithubConditions,
  type LinearConditions,
  type LinearOptions,
  isGithubConditions,
  type SourceConditions,
  type SourceReport,
} from '../api.ts'
import { Choice, Empty, exact, Filters, matches, Page, Pill, Search, when } from '../ui.tsx'
import { TokenPicker, type Suggestion } from '../TokenPicker.tsx'
import { useProjectScope } from '../scope.tsx'

/**
 * Sources — the thing that turns tickets into work, and until now the only part of
 * config.yaml with no surface at all.
 *
 * Coverage shows whether a source is healthy, which answers "is it working". It cannot
 * answer "what is it looking for", and it certainly cannot change it: every adjustment
 * to a poll interval or a status list meant editing yaml on the machine holding the
 * repo and running `ogun project sync`. That is the right story for a worker, which is
 * a durable definition somebody reviews in a diff. It is the wrong one for the question
 * a source actually gets asked — *why has this not picked up my ticket* — which is
 * answered by looking at the conditions beside the ticket that failed them.
 */

/**
 * One condition: what is being asked of a ticket or a pull request, and this source's
 * answer.
 *
 * Deriving the pairs once and laying them out twice is the point. Two surfaces render a
 * source's conditions — this page as a grid, Coverage as one line under a source's
 * health — and the only thing that may differ between them is the layout. Two renderings
 * of the rule itself is how they come to disagree about what a source admits, which is the
 * one question this whole page exists to answer.
 */
type Condition = {
  term: string
  answer: ReactNode
  /**
   * What makes the answer true, where that is a mechanism rather than part of the answer.
   *
   * It exists for exactly one condition — see `branchPrefix` below — and it is a separate
   * field rather than text appended to `answer` so that the grid can mute it and the line
   * can parenthesise it without either of them rewriting the other's sentence.
   */
  note?: ReactNode
}

function conditionsOf(conditions: SourceConditions): Condition[] {
  /**
   * A github source admits a pull request, not a ticket, so these are different questions
   * and not a sparser version of the same ones: repositories rather than teams, one label
   * rather than three lists, and who opened it.
   */
  if (isGithubConditions(conditions)) {
    return [
      {
        term: conditions.repos.length === 1 ? 'repository' : 'repositories',
        answer: conditions.repos.join(', '),
      },
      { term: 'label', answer: conditions.label },
      {
        /**
         * `branchPrefix` said "branches under ogun/", which is the implementation
         * describing itself: it names the mechanism and leaves the reader to work out what
         * it buys. What it buys is the whole point of the condition — **only pull requests
         * Ogun itself opened** — because Ogun's publisher only ever creates branches under
         * that prefix. So the fact is the answer and the prefix is the footnote, which is
         * also the order in which somebody reading a list of sources needs them.
         */
        term: 'opened by',
        answer: 'Ogun itself, nothing else',
        note: (
          <>
            its publisher only ever branches under{' '}
            <span className="mono">{conditions.branchPrefix}</span>
          </>
        ),
      },
      {
        term: 'drafts',
        answer: conditions.includeDrafts ? 'included' : 'skipped',
        ...(conditions.includeDrafts
          ? { note: 'Ogun opens its own pull requests as drafts' }
          : {}),
      },
    ]
  }

  const { label } = conditions
  return [
    { term: 'team', answer: conditions.team.join(', ') },
    { term: 'status', answer: conditions.status.join(', ') },
    /**
     * The label lists are named as the editor names them, down to the dash. A reader who
     * has just seen "any of admin, agent-ready" on a card and opens the form should find
     * the field under the same words, and `any_of:` in config.yaml under them again.
     *
     * Absent rather than empty when a list is not asked: "none of —" is a row that looks
     * like a condition and is not one, and this is a list of sources rather than a schema.
     */
    ...(label.all_of.length > 0
      ? [{ term: 'labels — all of', answer: label.all_of.join(', ') }]
      : []),
    ...(label.any_of.length > 0
      ? [{ term: 'labels — any of', answer: label.any_of.join(', ') }]
      : []),
    ...(label.none_of.length > 0
      ? [{ term: 'labels — none of', answer: label.none_of.join(', ') }]
      : []),
    ...(conditions.notBlocked
      ? [{ term: 'blockers', answer: 'an unresolved blocker excludes the ticket' }]
      : []),
  ]
}

/**
 * The conditions in one line, for a row with no room for a grid — Coverage renders this
 * inside a sentence about one source, where a block would break the sentence.
 */
export function ConditionSummary({ conditions }: { conditions: SourceConditions }) {
  return (
    <span className="muted">
      {conditionsOf(conditions).map((c, i) => (
        <span key={c.term}>
          {i > 0 && ' · '}
          {c.term} <strong>{c.answer}</strong>
          {c.note && <> ({c.note})</>}
        </span>
      ))}
    </span>
  )
}

/**
 * The same conditions as a labelled grid — what makes this source fire, at a glance.
 *
 * It was the line above, on a card: `team EXC, HEI · status Todo · any of admin,
 * agent-ready · none of needs-design · not blocked`. Every word of that is true and it is
 * read as one long string, so answering "what does this fire on" means parsing a sentence
 * for the operator words hidden between the values. A column of terms beside a column of
 * answers is scanned instead of read, and the terms line up down the card, which is what
 * makes two sources comparable without reading either in full.
 */
export function ConditionGrid({ conditions }: { conditions: SourceConditions }) {
  return (
    <dl className="conditions">
      {conditionsOf(conditions).map((c) => (
        <Fragment key={c.term}>
          <dt>{c.term}</dt>
          <dd>
            {c.answer}
            {c.note && <span className="muted"> — {c.note}</span>}
          </dd>
        </Fragment>
      ))}
    </dl>
  )
}

/**
 * Everything in a source's conditions that is worth matching a search box against, as one
 * string.
 *
 * Per kind, because the fields differ — and because the flat version of this is what
 * crashed the page: `conditions.status.join(' ')` typechecked against a shape every
 * source was assumed to have, and threw inside `filter` on the first github source.
 */
const searchableConditions = (conditions: SourceConditions | null): string => {
  if (!conditions) return ''
  if (isGithubConditions(conditions)) {
    return [...conditions.repos, conditions.label, conditions.branchPrefix].join(' ')
  }
  return [
    ...conditions.team,
    ...conditions.status,
    ...conditions.label.all_of,
    ...conditions.label.any_of,
    ...conditions.label.none_of,
  ].join(' ')
}

export function SourcesPage() {
  const { projects, slug: scope, isAll } = useProjectScope()
  const [query, setQuery] = useState('')
  const [state, setState] = useState('all')

  const shown = isAll ? projects : projects.filter((p) => p.slug === scope)

  return (
    <Page
      title="Sources"
      subtitle="What turns a ticket — or a pull request Ogun opened — into work: what has to be true of one, and how often to look. Defined in .ogun/config.yaml."
    >
      <Filters>
        <Search value={query} onChange={setQuery} placeholder="name, cycle, repo, team, label…" />
        <Choice
          label="State"
          value={state}
          onChange={setState}
          options={[
            ['all', 'any'],
            ['enabled', 'enabled'],
            ['disabled', 'disabled'],
          ]}
        />
      </Filters>

      {projects.length === 0 && (
        <Empty>
          no projects registered
          <br />
          <span className="muted mono">ogun project sync</span>
        </Empty>
      )}
      {shown.map((p) => (
        <ProjectSources
          key={p.id}
          slug={p.slug}
          heading={isAll}
          query={query}
          state={state}
        />
      ))}
    </Page>
  )
}

function ProjectSources({
  slug,
  heading,
  query,
  state,
}: {
  slug: string
  heading: boolean
  query: string
  state: string
}) {
  const [editing, setEditing] = useState<string | null>(null)
  const { data, isLoading } = useQuery({
    queryKey: ['sources', slug],
    queryFn: () => api.sources(slug),
  })

  const all = data?.sources ?? []
  const sources = all.filter(
    (s) =>
      matches(query, s.name, s.cycle, s.kind, searchableConditions(s.conditions)) &&
      (state === 'all' || (state === 'enabled') === s.enabled),
  )

  if (isLoading) return <Empty>loading…</Empty>
  if (all.length === 0 && heading) return null

  return (
    <>
      {heading && (
        <div className="scope-section">
          <h2>{slug}</h2>
        </div>
      )}

      {all.length === 0 && (
        <Empty>
          no sources
          <br />
          <span className="muted">
            A <span className="mono">sources:</span> block in{' '}
            <span className="mono">.ogun/config.yaml</span> points a Linear team, or a
            repository Ogun has pull requests open on, at a cycle. Nothing here can create
            one yet — it needs the credential too, which is{' '}
            <Link to="/settings">Settings</Link>.
          </span>
        </Empty>
      )}

      {all.length > 0 && sources.length === 0 && (
        <Empty>nothing matches the filters above</Empty>
      )}

      {/*
        The editor is handed the conditions, narrowed here rather than inside it. A config
        this build cannot parse has none to seed a form from — so the card offers no Edit
        button for one, and a prop that cannot be null means that decision cannot be
        undone by a caller who did not read the card.
      */}
      {sources.map((source) =>
        editing === source.name && source.conditions ? (
          <SourceForm
            key={source.name}
            slug={slug}
            source={source}
            conditions={source.conditions}
            onDone={() => setEditing(null)}
          />
        ) : (
          <SourceCard
            key={source.name}
            source={source}
            onEdit={() => setEditing(source.name)}
          />
        ),
      )}
    </>
  )
}

/**
 * How much of a failure belongs in a row.
 *
 * `detail` is written for somebody who has already decided to read it, and the longest one
 * seen in the wild is a 900-character SQL error carrying fifteen bound uuids; `remedy` adds
 * a further paragraph under it. Pasted into a list, one broken source is taller than the
 * four working ones above it and the thing it pushed off the screen is the conditions
 * somebody came to compare.
 *
 * Ninety-odd characters, which is about the width of the card at the font the row uses —
 * so the row is one line whatever is behind it, and the rest is one click away rather than
 * thrown away.
 */
const GIST = 92

export const gistOf = (detail: string): string => {
  // The first line only: a stack trace or a wrapped SQL statement puts its useful half
  // first and the rest is what the disclosure is for.
  const line = (detail.split('\n')[0] ?? '').trim()
  if (line.length <= GIST) return line
  const cut = line.slice(0, GIST)
  const space = cut.lastIndexOf(' ')
  // A word boundary, unless the line has no spaces near the cut — a bare uuid or a url
  // would otherwise be trimmed back to almost nothing.
  return `${(space > GIST / 2 ? cut.slice(0, space) : cut).trimEnd()}…`
}

function SourceCard({ source, onEdit }: { source: SourceReport; onEdit: () => void }) {
  const [open, setOpen] = useState(false)
  const { health } = source
  const gist = health.detail ? gistOf(health.detail) : null
  /**
   * Nothing to open is no disclosure at all. A healthy source that has been polling for a
   * month has no detail and no remedy, and a control that opens onto its poll history is
   * the only thing on the card that is not about what the source admits.
   */
  const hasPanel = health.detail !== null || health.remedy !== null || source.polls.length > 0

  return (
    <div className="card" style={{ marginBottom: 12 }}>
      <div className="spread">
        <div style={{ minWidth: 0 }}>
          <div className="row" style={{ marginBottom: 6 }}>
            <strong>{source.name}</strong>
            <span className="muted" style={{ fontSize: 12 }}>{source.kind}</span>
            <Pill value={health.state} />
            {/* The kind of failure rides beside the state and is never folded into it:
                `auth` sends somebody to `ogun connect` and `ratelimited` sends them
                nowhere at all. */}
            {health.kind && (
              <span className="muted" style={{ fontSize: 11 }}>{health.kind}</span>
            )}
            {!source.enabled && <span className="pill">disabled</span>}
          </div>
          {source.conditions ? (
            <ConditionGrid conditions={source.conditions} />
          ) : (
            <p className="error" style={{ margin: '0 0 4px', fontSize: 13 }}>
              Its stored config is not a shape this build can read, so the poller skips it.
            </p>
          )}
          <div className="muted" style={{ fontSize: 12, marginTop: 7 }}>
            → <span className="mono">{source.cycle}</span> · every {source.pollMinutes}m ·
            at most {source.maxPerPoll} per poll
            {health.lastPolledAt && (
              <>
                {' · last looked '}
                <span title={exact(health.lastPolledAt)}>{when(health.lastPolledAt)}</span>
              </>
            )}
          </div>
          {hasPanel && (
            <p className="source-why">
              {/* Muted, with the tone left to the pill above. A red sentence beside a red
                  pill says the same thing twice, and the second one costs the page a
                  colour it needs for the states that are worse. */}
              {gist && <span className="muted">{gist}</span>}
              <button
                type="button"
                className="linklike"
                aria-expanded={open}
                onClick={() => setOpen(!open)}
              >
                {open ? 'hide' : gist || health.remedy ? 'why' : 'recent polls'}
              </button>
            </p>
          )}
          {open && <SourceHealthPanel source={source} gist={gist} />}
        </div>
        {/*
          A source whose stored config this build cannot read is the one kind with no
          editor, and that is not an omission: the form would have nothing to seed its
          fields from, so saving it would write whatever the empty form held over the
          config somebody is trying to recover.
        */}
        {source.conditions ? (
          <button onClick={onEdit}>Edit</button>
        ) : (
          <span className="muted" style={{ fontSize: 12 }}>
            edit in <span className="mono">.ogun/config.yaml</span>
          </span>
        )}
      </div>
    </div>
  )
}

/**
 * The failure in full, and when it started — the two things the row deliberately withholds.
 *
 * Behind a disclosure rather than on a detail page of its own. The question it answers is
 * never asked on its own: it is always *this one is failing, why* — asked a second after
 * the row said so, about the row that is still on screen. A page you have to navigate to
 * loses the four sources above it, which is the context that makes "this one" meaningful.
 */
function SourceHealthPanel({ source, gist }: { source: SourceReport; gist: string | null }) {
  const { health } = source
  return (
    <div className="source-panel">
      {health.remedy && <p className="note">{health.remedy}</p>}
      {/* The whole detail, unless the row's line was already all of it — repeating a
          sentence somebody has just read is how a panel teaches people not to open it. */}
      {health.detail && health.detail !== gist && (
        <p className="source-detail">{health.detail}</p>
      )}
      <p className="muted" style={{ margin: '0 0 8px', fontSize: 12 }}>
        {health.pollsRecorded} polls recorded
        {health.lastOkAt && (
          <>
            {' · last ok '}
            <span title={exact(health.lastOkAt)}>{when(health.lastOkAt)}</span>
          </>
        )}
        {health.firstPollAt && (
          <>
            {' · first '}
            <span title={exact(health.firstPollAt)}>{when(health.firstPollAt)}</span>
          </>
        )}
      </p>
      <PollHistory polls={source.polls} />
    </div>
  )
}

/**
 * The last twenty polls, as the route hangs them off the report.
 *
 * Shared with Coverage for the same reason `conditionsOf` is: this is the answer to *since
 * when*, and two tables rendering the same rows with different columns would be two
 * answers. Bounded and not paged — a surface that could page through every poll ever would
 * be the log that `source-health.ts` exists to avoid becoming.
 */
export function PollHistory({ polls }: { polls: SourceReport['polls'] }) {
  if (polls.length === 0) {
    return <p className="muted" style={{ margin: 0, fontSize: 12 }}>no polls recorded</p>
  }
  return (
    <table>
      <thead>
        <tr>
          <th>When</th>
          <th>Outcome</th>
          <th>Seen</th>
          <th>Admitted</th>
          <th>Emitted</th>
          <th>Why</th>
        </tr>
      </thead>
      <tbody>
        {polls.map((p, i) => (
          <tr key={i}>
            <td className="muted" title={exact(p.startedAt)}>{when(p.startedAt)}</td>
            <td>
              <Pill value={p.outcome} />
              {p.kind && (
                <span className="muted" style={{ fontSize: 11, marginLeft: 6 }}>{p.kind}</span>
              )}
            </td>
            <td className="muted">{p.seen}</td>
            <td className="muted">{p.admitted}</td>
            <td className="muted">
              {p.emitted}
              {/* Trimmed is work queued behind `maxPerPoll`, not work lost — the next poll
                  takes it. Shown because "emitted 3" beside a backlog of 40 is a different
                  situation from "emitted 3" beside nothing. */}
              {p.trimmed > 0 && <span> (+{p.trimmed} held)</span>}
            </td>
            <td className="muted" style={{ maxWidth: 420 }}>{p.detail ?? ''}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/**
 * The editor. Writes `.ogun/config.yaml` and reindexes, so what it saves is what the
 * next poll reads — there is no second copy to drift.
 */
/**
 * The order statuses are offered in, which is not the order Linear returns them.
 *
 * Linear's `workflowStates` comes back in whatever order the workspace stores them —
 * "In Review" first, "Todo" sixth, in the workspace this was built against. A source
 * almost always gates on something not yet started, so those go at the top, and the
 * terminal states go last where they are still reachable but not adjacent to the ones
 * somebody meant to pick. `type` is Linear's fixed vocabulary, so this list is complete
 * rather than a prefix; anything unrecognised sorts to the end rather than disappearing.
 */
const STATE_ORDER = ['triage', 'unstarted', 'backlog', 'started', 'completed', 'canceled', 'duplicate']

const STATE_GROUP: Record<string, string> = {
  triage: 'triage',
  unstarted: 'not started',
  backlog: 'backlog',
  started: 'in progress',
  completed: 'done',
  canceled: 'cancelled',
  duplicate: 'duplicate',
}

/**
 * Statuses as suggestions, narrowed to the teams the source names.
 *
 * A workflow state belongs to a team, so a source scoped to EXC should not be offered
 * HEI's columns — it would admit nothing and the picker would have helped somebody write
 * a condition that cannot match. With no teams chosen yet, everything is offered, because
 * the alternative is an empty dropdown on a fresh source.
 *
 * Deduplicated by name, which is what the rule matches on: two teams with a column called
 * `Todo` are one suggestion, not two identical rows.
 */
export const stateSuggestions = (options: LinearOptions | undefined, teams: string[]): Suggestion[] => {
  if (!options) return []
  const wanted = new Set(teams.map((t) => t.toUpperCase()))
  const states = options.states.filter(
    (s) => wanted.size === 0 || wanted.has(s.team.toUpperCase()),
  )
  const seen = new Map<string, Suggestion & { rank: number }>()
  for (const state of states) {
    const key = state.name.toLowerCase()
    if (seen.has(key)) continue
    const rank = STATE_ORDER.indexOf(state.type)
    seen.set(key, {
      value: state.name,
      group: STATE_GROUP[state.type] ?? state.type,
      rank: rank === -1 ? STATE_ORDER.length : rank,
    })
  }
  return [...seen.values()]
    .sort((a, b) => a.rank - b.rank || a.value.localeCompare(b.value))
    .map(({ rank: _rank, ...rest }) => rest)
}

export const labelSuggestions = (options: LinearOptions | undefined): Suggestion[] =>
  (options?.labels ?? [])
    .map((l) => ({ value: l.name, ...(l.team ? { hint: l.team } : {}) }))
    .sort((a, b) => a.value.localeCompare(b.value))

/**
 * Which cycle an admitted ticket starts.
 *
 * A `<select>` rather than the picker above, because this is one value and because the
 * list is *local* — it comes from the same config.yaml being edited, so it is as
 * authoritative as anything here gets. The server refuses an unknown cycle with a 400,
 * which is the right answer: unlike a status, a cycle cannot be created by typing it.
 *
 * The escape hatch is still there, and it earns its place in one case — a cycle added to
 * the file since the last `ogun project sync`, which the index does not know about yet.
 * The current value is always an option even when the list has never heard of it, so
 * opening the editor on such a source and saving something else cannot silently rewrite
 * the cycle to whatever happened to be first.
 *
 * Workers are in their own group because every worker is a one-node cycle (§5.1) and
 * pointing a source straight at one is the smallest useful configuration — but a list
 * that mixes them with real graphs under one heading reads as twice as many pipelines as
 * the project has.
 */
function CycleField({
  value,
  onChange,
  cycles,
}: {
  value: string
  onChange: (next: string) => void
  cycles: CycleOption[] | undefined
}) {
  const [typing, setTyping] = useState(false)
  const graphs = (cycles ?? []).filter((c) => !c.standalone)
  const workers = (cycles ?? []).filter((c) => c.standalone)
  const known = (cycles ?? []).some((c) => c.name === value)

  if (typing || !cycles) {
    return (
      <label>
        <span>Cycle</span>
        <input type="text" value={value} onChange={(e) => onChange(e.target.value)} />
        <small>
          {cycles ? (
            <>
              Typed, not picked.{' '}
              <button type="button" className="linklike" onClick={() => setTyping(false)}>
                choose from the list
              </button>{' '}
              instead. The server refuses a cycle this project does not have.
            </>
          ) : (
            'Loading this project’s cycles…'
          )}
        </small>
      </label>
    )
  }

  return (
    <label>
      <span>Cycle</span>
      <select
        value={value}
        onChange={(e) => {
          // The empty string is the sentinel because the schema is `min(1)`, so no
          // cycle can be called it — unlike any readable marker, which one could.
          if (e.target.value === '') setTyping(true)
          else onChange(e.target.value)
        }}
      >
        {!known && <option value={value}>{value} — not in this project</option>}
        {graphs.length > 0 && (
          <optgroup label="Cycles">
            {graphs.map((c) => (
              <option key={c.id} value={c.name}>
                {c.name}
              </option>
            ))}
          </optgroup>
        )}
        {workers.length > 0 && (
          <optgroup label="Workers — each is a one-node cycle">
            {workers.map((c) => (
              <option key={c.id} value={c.name}>
                {c.name}
              </option>
            ))}
          </optgroup>
        )}
        <option value="">Type a name…</option>
      </select>
      {/* "Ticket or pull request", because this field is shared by both editors and a
          github source admits neither tickets nor anything a cycle is named after. */}
      <small>
        The cycle each admitted ticket or pull request starts — scope it, then plan it, and
        so on. A worker’s own name works too.
      </small>
    </label>
  )
}

/**
 * The editor: the fields every source has, with the conditions of whichever kind it is
 * between them.
 *
 * One shell and two condition blocks rather than two editors. Everything around the
 * conditions — the cycle, the cadence, the two caps, the enabled switch, the save and the
 * compare-and-swap it rides on — is `commonShape` in the config schema and is identical
 * for both kinds; a second editor would be a second copy of all of it, and the copy is
 * where a field stops being saved. What differs is one block, so one block is what
 * differs here.
 */
function SourceForm({
  slug,
  source,
  conditions: initial,
  onDone,
}: {
  slug: string
  source: SourceReport
  /** Seeded from the listing, which has already parsed it — see `ProjectSources`. */
  conditions: SourceConditions
  onDone: () => void
}) {
  const qc = useQueryClient()
  const [cycle, setCycle] = useState(source.cycle)
  const [pollMinutes, setPollMinutes] = useState(String(source.pollMinutes))
  const [maxPerPoll, setMaxPerPoll] = useState(String(source.maxPerPoll))
  const [maxPages, setMaxPages] = useState(String(source.maxPages))
  const [enabled, setEnabled] = useState(source.enabled)
  /**
   * The conditions as one value of the union, not a field per key.
   *
   * It is what makes the shape and the kind inseparable: the block that renders is chosen
   * by narrowing this, the `kind` sent to the server is read off the same narrowing, and
   * there is no second piece of state that could say `github` while holding a team list.
   */
  const [conditions, setConditions] = useState<SourceConditions>(initial)

  const { data: cycleData } = useQuery({
    queryKey: ['cycles', slug],
    queryFn: () => api.cycles(slug),
    staleTime: 5 * 60_000,
  })

  const save = useMutation({
    mutationFn: () =>
      api.saveSource(slug, source.name, {
        cycle,
        pollMinutes: Number(pollMinutes),
        maxPerPoll: Number(maxPerPoll),
        maxPages: Number(maxPages),
        enabled,
        // Derived from the conditions rather than remembered beside them, so the two
        // halves of the body cannot describe different sources.
        ...(isGithubConditions(conditions)
          ? { kind: 'github' as const, conditions }
          : { kind: 'linear' as const, conditions }),
      }),
    onSuccess: async () => {
      // Everything the index feeds may have moved: the source row, its health, the
      // coverage ledger that reads it.
      await qc.invalidateQueries()
      onDone()
    },
  })

  return (
    <div className="card" style={{ marginBottom: 12 }}>
      <div className="spread" style={{ marginBottom: 12 }}>
        <span className="row">
          <strong>{source.name}</strong>
          <span className="muted" style={{ fontSize: 12 }}>{source.kind}</span>
        </span>
        <label className="row" style={{ fontSize: 13 }}>
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          enabled
        </label>
      </div>

      <div className="form">
        <CycleField value={cycle} onChange={setCycle} cycles={cycleData?.cycles} />
        <label>
          <span>Poll every (minutes)</span>
          <input
            type="text"
            value={pollMinutes}
            onChange={(e) => setPollMinutes(e.target.value)}
          />
          <small>A poll asks what matches now, so a missed one is not a missed occurrence.</small>
        </label>

        {isGithubConditions(conditions) ? (
          <RequestConditionFields value={conditions} onChange={setConditions} />
        ) : (
          <TicketConditionFields slug={slug} value={conditions} onChange={setConditions} />
        )}

        <label>
          <span>Max per poll</span>
          <input type="text" value={maxPerPoll} onChange={(e) => setMaxPerPoll(e.target.value)} />
          <small>
            The runaway bound. What it trims is not lost — the next poll takes the next few.
          </small>
        </label>
        <label>
          <span>Max pages</span>
          <input type="text" value={maxPages} onChange={(e) => setMaxPages(e.target.value)} />
          {/* Fifty per page for both kinds — see `PAGE_SIZE` in the poller — so this hint
              says "each" rather than naming tickets, which a github source has none of. */}
          <small>Fifty each, newest first. A list that outgrows this says so on the poll.</small>
        </label>
      </div>

      {save.error && <p className="error" style={{ fontSize: 13 }}>{String(save.error)}</p>}

      <div className="row" style={{ marginTop: 14 }}>
        <button className="primary" disabled={save.isPending} onClick={() => save.mutate()}>
          {save.isPending ? 'Saving…' : 'Save'}
        </button>
        <button disabled={save.isPending} onClick={onDone}>
          Cancel
        </button>
        <span className="muted" style={{ fontSize: 12 }}>
          writes <span className="mono">.ogun/config.yaml</span>
        </span>
      </div>
    </div>
  )
}

/**
 * Which tickets a linear source admits — teams, workflow states and three label lists.
 *
 * **The only part of the UI that asks Linear anything**, and the reason the query lives
 * here rather than in the shell: mounting this block is the event that justifies the call.
 * It spends from the same hourly budget the poller does, so it happens for somebody about
 * to type a status and not for somebody who opened the editor of a github source.
 */
function TicketConditionFields({
  slug,
  value,
  onChange,
}: {
  slug: string
  value: LinearConditions
  onChange: (next: LinearConditions) => void
}) {
  /**
   * `retry: false` because every failure already arrives as a 200 with a reason. A retry
   * would re-ask a question that was answered, three times, while a person waits.
   */
  const { data: options } = useQuery({
    queryKey: ['linear-options', slug],
    queryFn: () => api.linearOptions(slug),
    retry: false,
    staleTime: 5 * 60_000,
  })

  const reachable = options?.reachable ?? false
  const teamSuggestions = useMemo(
    (): Suggestion[] => (options?.teams ?? []).map((t) => ({ value: t.key, hint: t.name })),
    [options],
  )
  const statusSuggestions = useMemo(() => stateSuggestions(options, value.team), [options, value.team])
  const labels = useMemo(() => labelSuggestions(options), [options])

  return (
    <>
      {options && !options.reachable && (
        /**
         * Said once, above the five pickers it is about, rather than under each of them:
         * the reason is the same for all five and repeating it would bury the fields.
         */
        <p className="note">
          <strong>No suggestions.</strong> {options.reason} — every field below still takes
          a typed value.
        </p>
      )}

      <TokenPicker
        wide
        label="Teams"
        values={value.team}
        onChange={(team) => onChange({ ...value, team })}
        suggestions={teamSuggestions}
        reachable={reachable}
        placeholder="pick a team, or type its key"
        hint={
          <>
            Any of them matches. This is also what the poll asks Linear for, so it bounds
            what is read — and it narrows the statuses offered below.
          </>
        }
      />

      <TokenPicker
        wide
        label="Statuses"
        values={value.status}
        onChange={(status) => onChange({ ...value, status })}
        suggestions={statusSuggestions}
        reachable={reachable}
        placeholder="pick a status, or type one"
        hint={
          <>
            Matched ignoring case, against the column name your team chose. Required — a
            source with none fires on the whole team.
          </>
        }
      />

      <TokenPicker
        label="Labels — all of"
        values={value.label.all_of}
        onChange={(all_of) => onChange({ ...value, label: { ...value.label, all_of } })}
        suggestions={labels}
        reachable={reachable}
        placeholder="pick or type a label"
        hint="Every one must be present."
      />
      <TokenPicker
        label="Labels — any of"
        values={value.label.any_of}
        onChange={(any_of) => onChange({ ...value, label: { ...value.label, any_of } })}
        suggestions={labels}
        reachable={reachable}
        placeholder="pick or type a label"
        hint="At least one must be present. Empty means not asked."
      />
      <TokenPicker
        label="Labels — none of"
        values={value.label.none_of}
        onChange={(none_of) => onChange({ ...value, label: { ...value.label, none_of } })}
        suggestions={labels}
        reachable={reachable}
        placeholder="pick or type a label"
        hint="Any of these excludes the ticket."
      />
      <label className="inline">
        <input
          type="checkbox"
          checked={value.notBlocked}
          onChange={(e) => onChange({ ...value, notBlocked: e.target.checked })}
        />
        <span>Skip tickets with an unresolved blocker</span>
      </label>
    </>
  )
}

/**
 * Which pull requests a github source acts on.
 *
 * Four fields where the ticket block has six, and the asymmetry is the design rather than
 * an unfinished editor: a ticket arrives from a tracker where anybody may have written
 * anything, so its filter carries the whole burden of deciding what is work, while a pull
 * request here is one Ogun itself opened and the narrowing is mostly structural.
 *
 * **Nothing here is suggested, and no request is made to find out.** There is no endpoint
 * that lists a project's repositories or their labels, and adding a GitHub call to
 * populate a form would spend an installation token on a page that otherwise touches no
 * credential. The picker is the same control the Linear fields use with its list empty,
 * which is the state it was built for — see `TokenPicker` on why typing is never the
 * fallback path.
 */
function RequestConditionFields({
  value,
  onChange,
}: {
  value: GithubConditions
  onChange: (next: GithubConditions) => void
}) {
  return (
    <>
      <TokenPicker
        wide
        label="Repositories"
        values={value.repos}
        onChange={(repos) => onChange({ ...value, repos })}
        suggestions={[]}
        reachable={false}
        placeholder="owner/repo"
        hint={
          <>
            <span className="mono">owner/repo</span>, at least one. A list rather than one
            per source, so three repositories cost one poll and one place to look when it
            fails.
          </>
        }
      />

      <label>
        <span>Label</span>
        <input
          type="text"
          value={value.label}
          onChange={(e) => onChange({ ...value, label: e.target.value })}
        />
        <small>
          The one label that means “revise this”. One, not a list: the question asked of a
          pull request Ogun opened is whether somebody has asked for another round.
        </small>
      </label>

      <label>
        <span>Branch prefix</span>
        <input
          type="text"
          value={value.branchPrefix}
          onChange={(e) => onChange({ ...value, branchPrefix: e.target.value })}
        />
        {/* The field is the mechanism; the sentence is what it is for. A source that
            polled every pull request in a repository and asked an agent about each one is
            a different and much worse feature, and this is the line that prevents it. */}
        <small>
          What limits this source to pull requests <strong>Ogun itself opened</strong> —
          its publisher only ever creates branches under this prefix. Nothing else in a
          repository is touched.
        </small>
      </label>

      <label className="inline">
        <input
          type="checkbox"
          checked={value.includeDrafts}
          onChange={(e) => onChange({ ...value, includeDrafts: e.target.checked })}
        />
        <span>Act on draft pull requests too</span>
      </label>
      {/* The hint for the checkbox beside it, in the grid's second column rather than
          inside the label — a sentence this long inside a flex row pushes the box it
          explains off the edge of the card. */}
      <small style={{ alignSelf: 'center' }}>
        Normally on: Ogun opens its own pull requests as drafts, so turning this off is a
        source that ignores almost everything it would otherwise find.
      </small>
    </>
  )
}
