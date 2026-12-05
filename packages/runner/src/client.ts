import type {
  ClaimedJob,
  CredentialOutlook,
  RunEvent,
  RunReport,
  RuntimeModels,
} from '@ogun/core'
import { forgetModelProbe } from './model-probe.ts'
import {
  branchLookupResponseSchema,
  claimResponseSchema,
  priorPublishResponseSchema,
} from '@ogun/core'
import type { PriorPublish } from './publish.ts'

/** One compact record per known finding, plus its full body keyed by fingerprint. */
export type FindingsHistory = {
  index: Array<{
    fingerprint: string
    status: string
    severity: string
    title: string
    path?: string
    seenCount: number
    lastSeenAt: string
    statusReason?: string
  }>
  details: Record<string, string>
  /**
   * The anchor of every standing dismissal, for the runner to check against the tree
   * (§4.11). Optional because a control plane that predates re-adjudication sends none,
   * and because a project with no dismissals has none to send — both mean "check nothing",
   * and `finalizeRun` treats an unchecked dismissal as a fact about the night rather than
   * as a pass.
   *
   * Held in the runner process and never written into the workspace. See `evidence.ts`.
   */
  bases?: Array<{ fingerprint: string; path: string; basis: string }>
}

/**
 * The runner's only interface to state. It never opens a database connection, so
 * moving the control plane off this box is a change to `baseUrl` (§3).
 */
export class ControlPlane {
  readonly #baseUrl: string
  readonly #token: string | undefined

  constructor(baseUrl: string, token = process.env.OGUN_RUNNER_TOKEN?.trim() || undefined) {
    this.#baseUrl = baseUrl
    this.#token = token
  }

  /** Absent for a localhost control plane, which needs no token. */
  get #headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      ...(this.#token ? { authorization: `Bearer ${this.#token}` } : {}),
    }
  }

  /**
   * Ask for work, and in the same breath say what this machine currently is.
   *
   * `credentials` rides here rather than on an endpoint of its own, for the reason the
   * gateway runs in the runner process rather than beside it: a second channel creates a
   * state that otherwise cannot exist — claiming but not reporting — which then has to be
   * detected, decided about, and got wrong at 3am. The claim is already the heartbeat and
   * already carries `labels`, which is the same kind of fact: what this box can do. A
   * credential's health is what this box can *authenticate*, and the control plane needs
   * it for exactly the same purpose, so it travels the same way.
   *
   * Optional, so a runner talking to a control plane that predates the field loses
   * nothing, and so the type says out loud that a caller may have nothing to report.
   * Expiries only — a token never leaves the host (ADR-0010).
   */
  async claim(
    runnerName: string,
    labels: string[],
    capacity: number,
    credentials?: CredentialOutlook,
    models?: RuntimeModels,
  ): Promise<ClaimedJob[]> {
    const res = await this.post('/api/jobs/claim', {
      runnerName,
      labels,
      capacity,
      ...(credentials ? { credentials } : {}),
      ...(models ? { models } : {}),
    })
    const parsed = claimResponseSchema.parse(res)
    /**
     * Acted on here rather than returned, because every caller would do the same thing
     * with it and one that forgot would leave an operator pressing a button that does
     * nothing. Forgetting the cache is idempotent and costs nothing when it was already
     * empty, so there is no case where handling it twice is worse than missing it once.
     */
    if (parsed.reprobeModels) forgetModelProbe()
    return parsed.jobs
  }

  /**
   * What this job's upstream nodes produced. Null when there are none, which is every
   * one-node cycle.
   *
   * Throws rather than returning null on a transport or auth failure. Those two cases
   * look identical from here and must not: a triage node that silently receives no
   * input reads the repository, finds nothing to consolidate, and reports a clean
   * night — the exact failure the coverage ledger exists to make impossible.
   */
  async inputs(jobId: string): Promise<unknown | null> {
    const res = await fetch(`${this.#baseUrl}/api/jobs/${jobId}/inputs`, {
      headers: this.#headers,
    })
    if (!res.ok) {
      throw new Error(`could not read job inputs (${res.status}): ${await res.text()}`)
    }
    const body = (await res.json()) as { sources?: unknown[] }
    return body.sources && body.sources.length > 0 ? body : null
  }

  /**
   * What this project's inbox already says, so a reviewer is not blind to its own
   * previous nights.
   *
   * Unlike `inputs`, a failure here is not fatal. A review that runs without history is
   * degraded — it may re-report something known — but a review that does not run at all
   * is worse, and the coverage ledger would record the wrong fact about the surface. The
   * caller notes the absence on the timeline instead.
   */
  async history(jobId: string): Promise<FindingsHistory | null> {
    const res = await fetch(`${this.#baseUrl}/api/jobs/${jobId}/history`, {
      headers: this.#headers,
    })
    if (!res.ok) return null
    const body = (await res.json()) as FindingsHistory
    return body.index.length > 0 ? body : null
  }

  /**
   * Of these branches, which ones has this project recorded publishing?
   *
   * The half of the open pull request cap this process cannot answer. The runner holds
   * the credential and can list what is open on the remote right now; `changes.branch` —
   * the record of what Ogun actually pushed — is in the database, which this class is the
   * only way to reach (§3). So the runner asks, with the branch names GitHub just gave it.
   *
   * **`undefined` rather than a throw, and rather than an empty list.** The caller's
   * fallback is the old rule, counting by branch prefix, and it needs to be able to tell
   * "the control plane says none of these are ours" from "the control plane did not
   * answer". An empty array is the first; `undefined` is the second. A throw would be a
   * third behaviour for a question whose answer only tunes a cap, in a method whose
   * caller is already wrapped — see `publishIfReady`.
   *
   * Parsed rather than cast, like `claim`. A control plane that answered something else —
   * an HTML error page from a proxy, a build that does not have this route — must read as
   * "did not answer" and not as "nothing of yours is open", which is the reading that
   * would quietly switch the cap off.
   */
  async recordedBranches(runId: string, branches: string[]): Promise<string[] | undefined> {
    try {
      const res = await fetch(`${this.#baseUrl}/api/runs/${runId}/branches`, {
        method: 'POST',
        headers: this.#headers,
        body: JSON.stringify({ branches }),
      })
      if (!res.ok) return undefined
      return branchLookupResponseSchema.parse(await res.json()).recorded
    } catch {
      return undefined
    }
  }

  /**
   * What this run's job already published to `branch` — the fact that decides whether a
   * branch of that name may be force-pushed.
   *
   * Every failure becomes `{ state: 'unknown' }` with the reason attached, rather than a
   * throw or an optimistic empty answer, because the publisher's three cases are all
   * meaningfully different and only one of them licenses an overwrite. An outage must
   * read as "could not find out" and refuse; reading it as "nothing published here" would
   * also refuse, but with a sentence pointing a person at the wrong thing.
   */
  async priorPublish(runId: string, branch: string): Promise<PriorPublish> {
    const url = `${this.#baseUrl}/api/runs/${runId}/prior-publish?branch=${encodeURIComponent(branch)}`
    try {
      const res = await fetch(url, { headers: this.#headers })
      if (!res.ok) {
        return { state: 'unknown', detail: `the control plane answered ${res.status}` }
      }
      const body = priorPublishResponseSchema.parse(await res.json())
      return body.publish
        ? { state: 'published', headSha: body.publish.headSha, prUrl: body.publish.prUrl }
        : { state: 'none' }
    } catch (err) {
      return {
        state: 'unknown',
        detail: err instanceof Error ? err.message.slice(0, 200) : String(err),
      }
    }
  }

  async started(runId: string, fields: Record<string, unknown>): Promise<void> {
    await this.post(`/api/runs/${runId}/started`, fields)
  }

  async events(runId: string, events: RunEvent[]): Promise<void> {
    await this.post(`/api/runs/${runId}/events`, { events })
  }

  async report(report: RunReport): Promise<unknown> {
    return this.post(`/api/runs/${report.runId}/report`, report)
  }

  /**
   * The branch and the draft pull request the publisher produced, filled into the
   * `changes` row the report already wrote (ADR-0005).
   *
   * Deliberately not folded into `report`: the pull request does not exist yet when the
   * report is sent, and it is sent first on purpose — a publish that fails halfway leaves
   * a `changes` row with a null branch, which is a state you can see and retry, where the
   * other order leaves a live pull request the database has never heard of.
   *
   * Throws like every other write. The caller catches it and says so on the timeline: by
   * the time this runs the pull request is already open, so a failure here is a record
   * that is behind rather than work that was lost.
   */
  async published(
    runId: string,
    branch: string,
    prUrl: string,
    /**
     * The commit that was pushed. Optional on the wire so an older control plane ignores
     * it; see `changes.head_sha` for what a null column costs a later re-run.
     */
    headSha?: string,
  ): Promise<void> {
    await this.post(`/api/runs/${runId}/published`, {
      branch,
      prUrl,
      ...(headSha ? { headSha } : {}),
    })
  }

  async health(): Promise<boolean> {
    return fetch(`${this.#baseUrl}/api/health`).then(
      (r) => r.ok,
      () => false,
    )
  }

  async authorized(): Promise<boolean> {
    return fetch(`${this.#baseUrl}/api/projects`, { headers: this.#headers }).then(
      (r) => r.status !== 401,
      () => false,
    )
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    const res = await fetch(`${this.#baseUrl}${path}`, {
      method: 'POST',
      headers: this.#headers,
      body: JSON.stringify(body),
    })
    if (!res.ok) {
      throw new Error(`${path} -> ${res.status} ${await res.text().catch(() => '')}`)
    }
    return res.json()
  }
}

/**
 * Events are high-volume and needed live, so they are batched — flush every N events or
 * M milliseconds, whichever comes first (§5.1). A failed flush is retried on the next
 * one rather than dropped: the unique (run_id, seq) index makes that safe.
 */
export class EventFlusher {
  private buffer: RunEvent[] = []
  private timer: NodeJS.Timeout | undefined

  readonly #cp: ControlPlane
  readonly #runId: string
  readonly #maxBatch: number
  readonly #maxDelayMs: number

  constructor(cp: ControlPlane, runId: string, maxBatch = 25, maxDelayMs = 750) {
    this.#cp = cp
    this.#runId = runId
    this.#maxBatch = maxBatch
    this.#maxDelayMs = maxDelayMs
  }

  push(events: RunEvent[]): void {
    this.buffer.push(...events)
    if (this.buffer.length >= this.#maxBatch) void this.flush()
    else if (!this.timer) {
      this.timer = setTimeout(() => void this.flush(), this.#maxDelayMs)
      this.timer.unref()
    }
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.buffer.length === 0) return
    const batch = this.buffer
    this.buffer = []
    try {
      await this.#cp.events(this.#runId, batch)
    } catch (err) {
      // Put them back at the front — ordering is by seq anyway, but keeping them means
      // a transient control-plane blip doesn't punch a hole in the timeline.
      this.buffer = [...batch, ...this.buffer]
      console.warn(`[runner] event flush failed, ${this.buffer.length} buffered:`, err)
    }
  }
}
