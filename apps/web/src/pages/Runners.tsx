import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../api.ts'
import { Choice, Empty, exact, Filters, matches, Page, Search, when } from '../ui.tsx'

/**
 * One control plane, N machines.
 *
 * **Runners connect outward; the control plane never dials a runner.** That is what
 * lets a laptop be one — a machine that sleeps, changes networks, and sits behind NAT
 * can still ask for work whenever it is awake, with no inbound port and no fixed
 * address. So "add a runner" here means: mint a credential, and carry it there.
 */
export function RunnersPage() {
  const [adding, setAdding] = useState(false)
  const { data, isLoading } = useQuery({
    queryKey: ['runners'],
    queryFn: api.runners,
    refetchInterval: 10_000,
  })
  const [query, setQuery] = useState('')
  const [state, setState] = useState('all')

  /**
   * Not project-scoped, deliberately. A runner serves every project on the control plane
   * — its labels say what it can do, not what it is for — so scoping this page to one
   * would be scoping it to nothing. It still gets a filter bar, because a machine list is
   * a list.
   */
  const all = data?.runners ?? []
  const runners = all.filter(
    (r) =>
      matches(query, r.name, r.labels.join(' ')) &&
      (state === 'all' ||
        (state === 'online' ? r.online && !r.revokedAt : false) ||
        (state === 'offline' ? !r.online && !r.revokedAt : false) ||
        (state === 'revoked' ? Boolean(r.revokedAt) : false)),
  )
  const live = runners.filter((r) => r.online)
  const revoked = runners.filter((r) => r.revokedAt)

  /**
   * Asking every machine to re-probe, which is a request rather than a result.
   *
   * The toast says *asked*, with the names and the delay, because that is all that is
   * true: a runner is not addressable, so this writes a note it reads on its next claim.
   * Saying "refreshed" would be a lie about any machine that happens to be offline, and
   * an operator who believed it would go looking for a bug in the probe.
   */
  const [asked, setAsked] = useState<string[] | null>(null)
  const refresh = useMutation({
    mutationFn: api.refreshRunnerModels,
    // No invalidate: this page already refetches every ten seconds, and the answer it
    // is waiting for arrives on the runner's next claim rather than from this request.
    onSuccess: (r) => setAsked(r.asked),
  })

  return (
    <Page
      title="Runners"
      subtitle="Machines that execute jobs. Runs happen on-device, wherever the control plane lives."
      actions={
        !adding && (
          <>
            {/*
              Secondary, and next to the thing it is about rather than on Settings, where
              the model table is read: this acts on *machines*, and machines are listed
              here. A button on the page that shows the answer would look like it
              recomputes the answer, when what it does is ask somebody else to.
            */}
            <button onClick={() => refresh.mutate()} disabled={refresh.isPending}>
              {refresh.isPending ? 'Asking…' : 'Refresh models'}
            </button>
            <button className="primary" onClick={() => setAdding(true)}>
              Add a runner
            </button>
          </>
        )
      }
    >
      {asked !== null && (
        <div className="card" style={{ marginBottom: 12 }}>
          {asked.length === 0 ? (
            <span className="muted">
              No runner to ask — none is enrolled and live on this control plane.
            </span>
          ) : (
            <span className="muted">
              Asked <span className="mono">{asked.join(', ')}</span> to probe again. Each
              answers on its next claim, about three seconds for a machine that is up; one
              that is offline answers when it comes back. Settings shows what they report.
            </span>
          )}
        </div>
      )}

      <Filters count={runners.length} total={all.length} noun="runners">
        <Search value={query} onChange={setQuery} placeholder="name, label…" />
        <Choice
          label="State"
          value={state}
          onChange={setState}
          options={[
            ['all', 'any'],
            ['online', 'online'],
            ['offline', 'offline'],
            ['revoked', 'revoked'],
          ]}
        />
      </Filters>

      {adding && (
        <EnrollForm
          addresses={data?.addresses ?? []}
          tokenRequired={data?.tokenRequired ?? false}
          warning={data?.reachabilityWarning ?? null}
          onDone={() => setAdding(false)}
        />
      )}

      {isLoading && <Empty>loading…</Empty>}
      {!isLoading && all.length > 0 && runners.length === 0 && (
        <Empty>
          nothing matches
          <br />
          <span className="muted">{all.length} runners registered — try a wider filter</span>
        </Empty>
      )}
      {!isLoading && all.length === 0 && !adding && (
        <Empty>
          no runners
          <br />
          <span className="muted">
            This machine can be one — <span className="mono">pnpm runner</span>
          </span>
        </Empty>
      )}

      {runners.length > 0 && <RunnerTable runners={runners} />}

      {revoked.length > 0 && (
        <p className="muted" style={{ fontSize: 12 }}>
          {revoked.length} revoked — kept so the name is not silently reused. Forget one to
          remove it; run history keeps its name either way.
        </p>
      )}

      {runners.length > 0 && live.length === 0 && revoked.length < runners.length && (
        <p className="error" style={{ fontSize: 13 }}>
          Nothing is online. Queued jobs will wait — they are not lost, but nothing will
          pick them up.
        </p>
      )}
    </Page>
  )
}

function RunnerTable({ runners }: { runners: NonNullable<Awaited<ReturnType<typeof api.runners>>>['runners'] }) {
  const qc = useQueryClient()
  const invalidate = () => qc.invalidateQueries({ queryKey: ['runners'] })
  const revoke = useMutation({ mutationFn: api.revokeRunner, onSuccess: invalidate })
  const forget = useMutation({ mutationFn: api.forgetRunner, onSuccess: invalidate })
  const [confirming, setConfirming] = useState<string | null>(null)

  return (
    <table>
      <thead>
        <tr>
          <th />
          <th>Runner</th>
          <th>Can run</th>
          <th>Can log in</th>
          <th>Capacity</th>
          <th>Last seen</th>
          <th>Added</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {runners.map((r) => (
          <tr key={r.id} style={{ opacity: r.online ? 1 : 0.6 }}>
            <td>
              {r.revokedAt ? (
                <span className="pill">revoked</span>
              ) : r.pending ? (
                <span className="pill yellow">waiting</span>
              ) : r.online ? (
                <span className="live" />
              ) : (
                <span className="pill">off</span>
              )}
            </td>
            <td className="mono">{r.name}</td>
            <td>
              <div className="row" style={{ flexWrap: 'wrap' }}>
                {r.labels.length === 0 ? (
                  <span className="muted">—</span>
                ) : (
                  r.labels.map((l) => (
                    <span key={l} className="pill">
                      {l}
                    </span>
                  ))
                )}
              </div>
            </td>
            <td>
              <Credentials reported={r.credentials} />
            </td>
            <td className="muted">{r.maxConcurrency}</td>
            <td className="muted" title={exact(r.lastSeenAt)}>
              {r.pending ? <span className="muted">never connected</span> : when(r.lastSeenAt)}
            </td>
            <td className="muted" title={exact(r.createdAt)}>
              {when(r.createdAt)}
            </td>
            <td style={{ textAlign: 'right' }}>
              {/* Revoke stops it claiming and keeps the row; forget removes the row.
                  Run history stores the name as text, so forgetting loses nothing. */}
              {r.revokedAt ? (
                <button onClick={() => forget.mutate(r.id)} disabled={forget.isPending}>
                  Forget
                </button>
              ) : confirming === r.id ? (
                <span className="row" style={{ justifyContent: 'flex-end' }}>
                  <span className="muted" style={{ fontSize: 12 }}>
                    it stops claiming work — sure?
                  </span>
                  <button className="danger" onClick={() => revoke.mutate(r.id)}>
                    Revoke
                  </button>
                  <button onClick={() => setConfirming(null)}>Cancel</button>
                </span>
              ) : (
                <button onClick={() => setConfirming(r.id)}>Revoke</button>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/**
 * What a machine last said about its own model credentials.
 *
 * This column exists because the control plane's belief about a runner is now a thing
 * that can be wrong in a way neither end shows on its own: `ogun runner doctor` says what
 * the machine thinks, and until the machine started reporting, nothing anywhere said what
 * the control plane had been *told*. When a run comes back `refused` over a credential,
 * this is the row that separates "the token is dead" from "that machine has not reported".
 *
 * Three renderings, never two. "Not reported" is its own thing and gets a neutral pill:
 * it is what an older runner shows, it is what admission admits on, and drawing it as a
 * cross would teach whoever sees it to go and fix a machine that is fine (principle 6).
 */
function Credentials({
  reported,
}: {
  reported: NonNullable<Awaited<ReturnType<typeof api.runners>>>['runners'][number]['credentials']
}) {
  if (!reported) {
    return (
      <span className="pill" title="this machine has not reported — jobs are not refused for it">
        not reported
      </span>
    )
  }
  // Only the states that mean a job would fail on auth. `no-expiry` is an API key and
  // `unknown-expiry` is a codex token whose file records nothing; both are working
  // machines, and a warning on either is a warning people learn to ignore.
  const bad = (state: string) =>
    state === 'absent' || state === 'expired' || state === 'expiring'
  const providers = [
    ['claude', reported.anthropic],
    ['codex', reported.openai],
  ] as const
  return (
    <div className="row" style={{ flexWrap: 'wrap' }}>
      {providers.map(([label, state]) => (
        <span
          key={label}
          className={bad(state) ? 'pill red' : 'pill'}
          title={`${state}, as of ${exact(reported.reportedAt)}`}
        >
          {label}
        </span>
      ))}
    </div>
  )
}

function EnrollForm({
  addresses,
  tokenRequired,
  warning,
  onDone,
}: {
  addresses: string[]
  tokenRequired: boolean
  warning: string | null
  onDone: () => void
}) {
  const qc = useQueryClient()
  const [id, setId] = useState('')
  const [url, setUrl] = useState(addresses[0] ?? '')
  const [labels, setLabels] = useState(['claude', 'codex', 'docker'])
  const [issued, setIssued] = useState<{ command: string } | null>(null)

  const enroll = useMutation({
    mutationFn: () => api.enrollRunner({ id, labels, serverUrl: url }),
    onSuccess: async (result) => {
      await qc.invalidateQueries({ queryKey: ['runners'] })
      setIssued({ command: result.command })
    },
  })

  const idValid = /^[a-z0-9]+(?:[-.][a-z0-9]+)*$/.test(id)
  const toggle = (l: string) =>
    setLabels((prev) => (prev.includes(l) ? prev.filter((x) => x !== l) : [...prev, l]))

  if (issued) {
    return (
      <div className="card" style={{ marginBottom: 22 }}>
        <h2 style={{ marginTop: 0 }}>Run this on {id}</h2>
        <pre className="md-code">{issued.command}</pre>
        <p className="muted" style={{ fontSize: 12 }}>
          The token is shown once — only its hash is stored here, so a lost one is
          re-issued rather than recovered. It can claim work and report on it; it cannot
          define a worker, so a compromised runner cannot hand itself a new prompt to run.
        </p>
        <button onClick={onDone}>Done</button>
      </div>
    )
  }

  return (
    <div className="card" style={{ marginBottom: 22 }}>
      <h2 style={{ marginTop: 0 }}>Add a runner</h2>

      {/* Shown before the form, not after a failed connection: an address that looks
          plausible and cannot work is the most expensive thing to debug here. */}
      {warning && (
        <>
          <p className="error" style={{ fontSize: 13, marginTop: 0 }}>
            The detected address will not reach this machine from another one.
          </p>
          <pre className="md-code" style={{ fontSize: 11 }}>
            {warning}
          </pre>
        </>
      )}

      <div className="form">
        <label>
          <span>Name</span>
          <input value={id} onChange={(e) => setId(e.target.value)} placeholder="macbook" />
          <small className={id && !idValid ? 'error' : 'muted'}>
            {id && !idValid ? 'lowercase, dashes and dots only' : 'how this machine appears here'}
          </small>
        </label>

        <label>
          <span>This control plane, as that machine will see it</span>
          <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://…" />
          <small className="muted">
            {addresses.length > 1 && (
              <>
                also detected:{' '}
                {addresses.slice(1).map((a) => (
                  <button
                    key={a}
                    style={{ padding: '0 5px', marginRight: 4, fontSize: 11 }}
                    onClick={() => setUrl(a)}
                  >
                    {a}
                  </button>
                ))}
                <br />
              </>
            )}
            {/* localhost is the default bind and is exactly what will not work here. */}
            {url.includes('localhost') || url.includes('127.0.0.1')
              ? 'another machine cannot reach this — bind the server wider, or use a VPN address'
              : 'must be reachable from that machine; a Tailscale address travels between networks'}
          </small>
        </label>

        <label className="wide">
          <span>What it can run</span>
          <div className="row">
            {['claude', 'codex', 'docker'].map((l) => (
              <label key={l} className="inline">
                <input type="checkbox" checked={labels.includes(l)} onChange={() => toggle(l)} />
                <span>{l}</span>
              </label>
            ))}
          </div>
          <small className="muted">
            A job only goes to a runner advertising everything it needs. The runner
            corrects this from what it actually finds on first connect.
          </small>
        </label>
      </div>

      {!tokenRequired && (
        <p className="muted" style={{ fontSize: 12 }}>
          This control plane is on localhost with no admin token, so nothing outside this
          machine can reach it yet. Run <span className="mono">ogun token new</span>, then
          start the server with <span className="mono">OGUN_BIND=0.0.0.0</span>.
        </p>
      )}
      {enroll.error && <p className="error">{errorText(enroll.error)}</p>}

      <div className="row" style={{ marginTop: 14 }}>
        <button
          className="primary"
          disabled={!idValid || !url || enroll.isPending}
          onClick={() => enroll.mutate()}
        >
          {enroll.isPending ? 'issuing…' : 'Issue token'}
        </button>
        <button onClick={onDone}>Cancel</button>
      </div>
    </div>
  )
}

const errorText = (err: unknown): string => {
  const raw = err instanceof Error ? err.message : String(err)
  const match = /"error":"((?:[^"\\]|\\.)*)"/.exec(raw)
  return match?.[1]?.replace(/\\"/g, '"') ?? raw
}
