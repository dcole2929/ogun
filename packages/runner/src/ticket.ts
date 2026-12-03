import {
  linearScopeRefusal,
  linearWritesAllowed,
  readProjectSecret,
  scrubSecrets,
  type LinearWrite,
  type ProjectSecret,
} from '@ogun/core'
import { z } from 'zod'

/**
 * Putting a run's answer back on the ticket it came from, on the host, after the container
 * has exited.
 *
 * The third crossing in this package, and deliberately the same shape as the other two.
 * `patch.ts` turns a workspace into an mbox; `publish.ts` turns that mbox into a branch and
 * a pull request; this turns a run's outcome into a comment, a status and a child issue on
 * one Linear ticket. All three run host-side after the sandbox is gone, and the container is
 * on neither end of any of them.
 *
 * ### Why this is not something the sandbox does, when the sandbox can already reach Linear
 *
 * It can. That is the first thing to get straight, because the obvious design — let the
 * skill call Linear itself — is not blocked by ADR-0010 the way it looks like it should be.
 * A worker that writes `connections: [linear]` gets `api.linear.app` on its session's
 * allowlist and the gateway splices the project's real OAuth token into every
 * `POST /graphql` it sends (`packages/gateway/src/connections.ts`). The container holds a
 * placeholder, so there is no token to steal — but the *capability* is live, and the
 * gateway's own header says what an injected agent can do with it: "issue arbitrary GraphQL
 * against the whole workspace the grant covers, with the granted scopes."
 *
 * While the grant is `read`, that is a disclosure risk the repository has weighed and
 * accepted. With `comments:create` and `issues:create` on it, the same sentence describes
 * an agent that can comment on any ticket in the workspace, move any card, and create
 * issues at will — on the strength of a sentence somebody wrote into a ticket body that the
 * agent then read. Every containment property below would be decorative: an attacker would
 * not bother proposing a write through this file when it can make the call itself.
 *
 * So the two halves of this feature are one decision, not two. The grant is allowed to
 * carry write scopes **and** `linearConnection` in `sandbox/connections.ts` refuses to
 * inject a write-capable grant into a container. The writes happen here, where the target
 * is derived from the claimed job rather than from anything an agent said.
 *
 * ### What is proved and what is not
 *
 * No Linear credential exists on the machine this was written on and no write has ever been
 * performed against the owner's workspace — deliberately, not incidentally. Every document
 * below was built against Linear's published schema, every refusal is exercised against a
 * stub `fetch` in `test/ticket.test.ts`, and the *shape* of a successful mutation is
 * asserted against a recorded-looking response rather than a real one. What that proves is
 * the request this sends and the decisions it makes about the answer. What it does not
 * prove is that Linear accepts these four documents, which is the same caveat
 * `packages/server/src/integrations/linear.ts` carries for the poll's two.
 *
 * ### What is not decided here
 *
 * **Nothing in the pipeline calls `writeTicketBack` yet, and that is deliberate.** Three
 * channels could carry a run's intent into it — a structured artefact the skill writes to
 * `.ogun-out/` beside the verdict and the findings; the pipeline deriving it from the
 * recorded outcome, so a decline comments its own reason with no agent cooperation at all; or
 * a worker declaring in `config.yaml` which writes it may make. They have different failure
 * modes and the choice is worth making on its own rather than as a side effect of landing the
 * credential. What this file fixes is the part that must not be negotiable whichever wins: the
 * credential is host-side, the target comes from the claimed job, and agent prose is prose.
 *
 * **There is no idempotency key, and whichever channel wins needs one.** A run can be run
 * again — `419e68a` shipped exactly that — and nothing here can tell a retry from a first
 * attempt, so a writeback whose comment landed and whose status move failed posts a second
 * comment on the next go. It is not solvable at this layer: "has this already been said"
 * is a question about what Ogun recorded, which is a database this process cannot open
 * (the same reason `openPullRequestBranches` returns names instead of a count). The
 * emission ledger is where the answer lives.
 */

/**
 * Where a write can fail, kept apart because the remedies are unrelated — the same split
 * `LinearUnavailable` makes for the poll, plus the two that only a *write* has.
 *
 *  - `auth` — Linear rejected the credential. The fix is `ogun connect linear`.
 *  - `scope` — the credential is fine and was never granted this. **Nothing retried ever
 *    fixes it**, because a scope is fixed at authorization time; a person runs one command.
 *    Separate from `auth` because reading it as `auth` sends an operator to reconnect
 *    exactly as they already did, and it would work exactly as badly.
 *  - `refused` — the write was not allowed to happen: it named a ticket that is not this
 *    run's, or a status the team does not have. A fact about what was asked for rather than
 *    about Linear, and the only kind here that may be an attack.
 *  - `ratelimited` — passes on its own.
 *  - `transport` — the network, or an answer this build cannot parse.
 */
export type TicketFailureKind = 'auth' | 'scope' | 'refused' | 'ratelimited' | 'transport'

export class TicketWriteFailed extends Error {
  readonly kind: TicketFailureKind
  constructor(kind: TicketFailureKind, message: string) {
    super(message)
    this.name = 'TicketWriteFailed'
    this.kind = kind
  }
}

/** A ticket key as a tracker spells it, split into the two halves Linear filters on. */
export type TicketKey = { team: string; number: number }

/**
 * `HEI-35` → `{ team: 'HEI', number: 35 }`, or `undefined` for anything that is not one.
 *
 * **Parsed rather than passed through, and that is the first containment layer.** `ticket`
 * on a claimed job is documented as untrusted: it is whatever a tracker returned, carried
 * through a poll and a database column, and `branchFor` already puts it through an
 * allowlist before it can reach `git push` as part of a ref. It reaches a GraphQL *variable*
 * here rather than a document — nothing in this file interpolates — so injection is dead
 * either way, and what this guards is narrower and still worth guarding: the two halves are
 * re-assembled into an identifier and compared against what Linear returned, which only
 * works if the halves mean what they are supposed to.
 *
 * The shape is Linear's: a team key is upper-case alphanumeric, the number is a positive
 * integer. A `github` source's key — `owner/repo#42` — fails here and is *supposed* to: a
 * run that answers to a pull request has no Linear ticket, and the caller must not quietly
 * write to whatever `owner/repo#42` happens to resolve to.
 */
export function parseTicketKey(raw: string): TicketKey | undefined {
  const match = /^([A-Z][A-Z0-9]*)-([1-9][0-9]{0,8})$/.exec(raw.trim())
  if (!match) return undefined
  const team = match[1]
  const number = Number(match[2])
  if (team === undefined || !Number.isSafeInteger(number)) return undefined
  return { team, number }
}

declare const resolvedFromTheJob: unique symbol

/**
 * One ticket, resolved live, that a write may be addressed to. Only `resolveTarget` can
 * produce one.
 *
 * The same brand trick `AdmittedTicket` and `AdmittedRequest` use, and here it is carrying
 * the containment rule stated in the header. Every method on `TicketRemote` takes one of
 * these rather than an issue id or a ticket key, so there is no signature anywhere in this
 * package through which a caller — or an agent whose text a caller passed along without
 * thinking — can name a ticket.
 *
 * ### What the brand does and does not buy, precisely
 *
 * It makes a target impossible to *construct*: the type has a property no other module can
 * write, so `{ id: someAgentString }` does not typecheck anywhere. What it does not do is
 * make one impossible to *forge* — `as unknown as TicketTarget` compiles, and
 * `resolveTarget` is exported, so a future module could mint one from an arbitrary string
 * without editing this file. The brand is not a capability system; it is the thing that
 * makes every path to a target grep-able, and today there is one: `resolveTarget` holds the
 * only cast in the tree and checks the echoed identifier before it, and `writeTicketBack`
 * is its only caller.
 *
 * And the honest limit one level further out: a Linear grant is workspace-wide, so the
 * identifier check buys *consistency*, not authority — the property reduces to trusting
 * `job.ticket`. That chain is short and it holds: the value is `sourceEmissions.externalKey`,
 * written from an `AdmittedTicket`'s own `identifier` by the poll that admitted it, and read
 * off the emission row when a job is claimed. No request body and no agent reaches it.
 *
 * The brand is a phantom property: it does not exist at runtime and costs nothing.
 *
 * It carries `projectSlug` because that is how the credential is found — the methods take
 * no token, exactly as `PublishRemote`'s take no token and find `gh`'s through `repo`.
 */
export type TicketTarget = {
  projectSlug: string
  /** Linear's UUID. What the mutations address. */
  id: string
  /** `HEI-35`. What a person reads, and what `identifier` was checked against. */
  key: string
  /** The team's UUID, for creating a child issue in the same team as its parent. */
  teamId: string
  teamKey: string
  url: string
  /** The status the ticket was in when it was resolved. */
  status: string
} & { readonly [resolvedFromTheJob]: true }

/**
 * The one thing in this file that holds a credential.
 *
 * `PublishRemote`'s counterpart, down to the reasoning: everything else here — parsing a
 * key, quoting agent prose, deciding whether a status exists — is ordinary local work that
 * needs no secret and is tested without one. This type is where that stops, and it is the
 * smallest surface that can still do the job.
 *
 * Four methods and one credential path. `locate` is on it for the reason `headOf` is on
 * `PublishRemote`: it reads the remote, and reading a private workspace needs the
 * credential this type is the only holder of. It returns facts rather than a `TicketTarget`
 * because an implementation must not be able to mint the brand — `resolveTarget` checks
 * what came back against the key that was asked for, and that check is the thing the brand
 * stands for.
 *
 * There is exactly one implementation, `linearTickets`. A second is expected and the seam
 * exists so that it arrives as new methods rather than as a rewrite: GitHub Issues is the
 * obvious one, since a `github` source already emits jobs whose `ticket` is
 * `owner/repo#42`, and nothing above this line is about Linear.
 */
export type TicketRemote = {
  /**
   * What the tracker says is at this key right now, or `undefined` when nothing is.
   *
   * Read live and written down nowhere (ADR-0004). The status in particular has to be
   * current: a run that decided to move a card from `Todo` is making a claim about a column
   * somebody may have moved it out of an hour ago.
   */
  locate(input: {
    projectSlug: string
    key: TicketKey
    /**
     * The writes the caller is about to attempt, so that a grant which cannot make them
     * refuses **here** rather than after a read that worked.
     *
     * `locate` itself needs only `read`. This parameter exists because of where the refusal
     * is read: a scope is granted at authorization time, so the remedy is a person running
     * one command, and the one moment that is cheap to say is before anything is attempted.
     *
     * It has to be the writes *actually* intended rather than a fixed one. Asking for
     * `comment` unconditionally — which is what this did first — meant a grant holding only
     * `issues:create` could not move a card it was perfectly entitled to move, and was told
     * to reconnect for a capability nobody had asked for. `announce` would have printed "it
     * can write back: status, sub-issue" to the same operator an hour earlier.
     */
    needs: readonly LinearWrite[]
  }): Promise<LocatedTicket | undefined>
  /**
   * Say something on the ticket.
   *
   * **`body` is raw agent prose and the implementation quotes it** — the opposite of
   * `PublishRemote.comment`, which documents its body as "markdown, posted as written" and
   * says a caller passing agent prose owns the mention problem. The convention is inverted
   * here on purpose, and the reason is that on this seam there is no other kind of caller:
   * every write-back body is something an agent wrote after reading an attacker-authored
   * ticket. A seam whose safe use depended on each caller remembering to call `quoted` would
   * be safe until the second caller. See `quoted` for what the quoting is and what it
   * refuses to do instead.
   */
  comment(input: { target: TicketTarget; body: string }): Promise<void>
  /**
   * Move the ticket to a named status.
   *
   * The name, not an id, because a name is what somebody writes in config.yaml and an id is
   * a UUID nobody can read — the same decision `ISSUES_QUERY` makes about matching
   * `state.name`. Resolving the name to the team's own state is this method's job, and a
   * name the team does not have is a `refused` rather than a no-op.
   */
  setStatus(input: { target: TicketTarget; status: string }): Promise<void>
  /** Create a child issue under the ticket, in the same team. */
  createSubIssue(input: {
    target: TicketTarget
    title: string
    body: string
  }): Promise<{ key: string; url: string }>
}

export type LocatedTicket = {
  id: string
  /** As Linear spells it. Compared against the key that was asked for. */
  identifier: string
  teamId: string
  teamKey: string
  url: string
  status: string
}

/**
 * The run's own ticket, resolved to something a write can be addressed to — and the only
 * place a `TicketTarget` comes from.
 *
 * ### Why the check is here rather than in the implementation
 *
 * Because this is the function the brand vouches for. `locate` sends a filter and parses an
 * answer; it has no way to know which ticket the *run* came from, and an implementation that
 * returned a target would be an implementation trusted to get containment right. So it
 * returns facts, and the comparison — *is what came back the ticket we asked about* — is
 * made once, here, against the key the caller passed.
 *
 * The comparison is on the identifier Linear echoed rather than on the filter having been
 * correct. A filter is a request; an identifier is the answer, and the two differ exactly
 * when something has gone wrong in a way worth stopping for. Two issues matching one
 * `team + number` filter is impossible in Linear's model, which is why `locate` asks for
 * two and this refuses on the second: an impossible answer is not something to pick from.
 *
 * `key` must come from the claimed job's `ticket`, and that is a rule about the caller which
 * no type can express — which is why there is exactly one caller, below, and it takes the
 * job.
 */
export async function resolveTarget(input: {
  remote: TicketRemote
  projectSlug: string
  /** The claimed job's `ticket`, verbatim. */
  ticket: string
  /** The writes about to be attempted, so an under-scoped grant refuses before the read. */
  needs: readonly LinearWrite[]
}): Promise<TicketTarget> {
  const key = parseTicketKey(input.ticket)
  if (!key) {
    throw new TicketWriteFailed(
      'refused',
      `"${input.ticket}" is not a linear ticket key, so there is no linear ticket for this ` +
        'run to write to. A `github` source emits `owner/repo#42`, and a run from one of ' +
        'those answers to a pull request rather than to a ticket',
    )
  }

  const found = await input.remote.locate({
    projectSlug: input.projectSlug,
    key,
    needs: input.needs,
  })
  if (!found) {
    /**
     * **Reach, not scope** — and the two have to read differently, because the remedies have
     * nothing to do with each other.
     *
     * A `client_credentials` token reaches the workspace's *public* teams and no others, so
     * a project whose team is private authenticates perfectly, holds every write scope, and
     * finds no issue at the key its own poll emitted. That is the failure shape ADR-0014
     * names as the worst there is: nothing errors, nothing looks wrong, and the fix is a
     * different *grant* rather than a wider one. Reconnecting with the same command would
     * produce an identical token and an identical silence, so the sentence must not point
     * there — `--consent` is the only way to a token that sees a private team.
     *
     * The scope case cannot arrive here at all: `locate` checks the writes first and throws
     * `scope`, which is a separate kind carrying a separate sentence. This branch means the
     * credential worked and the issue was not visible to it.
     */
    throw new TicketWriteFailed(
      'refused',
      `linear answered with no issue ${key.team}-${key.number} for this project's ` +
        'credential — the credential worked, so this is about what it can *see* rather ' +
        'than what it may do. Either the ticket has been archived or deleted, or ' +
        `${key.team} is a private team: a client-credentials token reaches public teams ` +
        'only, and reconnecting would mint the same one. `ogun connect linear --consent` ' +
        'is the flow whose token sees what the person approving it sees',
    )
  }

  const asked = `${key.team}-${key.number}`
  if (found.identifier !== asked) {
    /**
     * Unreachable through a filter that matched, and that is exactly why it is checked. The
     * cost of being wrong here is a comment on somebody else's ticket, or a card moved on a
     * board where nobody asked for it, with the run's own transcript as the only evidence —
     * so the one fact that would make that possible is asserted rather than assumed.
     */
    throw new TicketWriteFailed(
      'refused',
      `asked linear for ${asked} and it answered with ${found.identifier}. Nothing was ` +
        'written: a run writes to the ticket it came from and to nothing else',
    )
  }

  return {
    projectSlug: input.projectSlug,
    id: found.id,
    key: found.identifier,
    teamId: found.teamId,
    teamKey: found.teamKey,
    url: found.url,
    status: found.status,
  } as TicketTarget
}

/**
 * What a run asks to have written back, as a value rather than as three calls.
 *
 * It is a plain record and not a document an agent writes. Which channel carries a run's
 * intent — a structured artefact in `.ogun-out/`, a pipeline that derives it from the
 * outcome, or a worker declaring in config.yaml what it may write — is the next decision and
 * is deliberately not made here. What this type fixes is the part that must not be
 * negotiable: a body is prose, a status is one name, and **nothing in it can name a
 * ticket**.
 */
export type TicketWriteback = {
  /** Agent prose. Quoted, never interpreted — see `quoted`. */
  comment?: string
  /** A workflow state name on the ticket's own team. */
  status?: string
  /** Work a plan carved off and did not do. */
  subIssues?: { title: string; body: string }[]
}

/**
 * What happened, as the caller has to record it.
 *
 * The shape of `Publication` and for the same reasons. `refused` is set for every
 * non-write including the ordinary ones, so a caller asking "why is there no comment on the
 * ticket" has one place to look; `warning` is a write that half-happened, which is a third
 * state because flattening it either way loses the sentence.
 *
 * Three fields rather than one, because the three writes fail independently and a run whose
 * comment landed and whose status move was refused for a scope must report both. A single
 * boolean would make an operator guess which.
 */
export type TicketWriteReport = {
  ticket?: string
  commented?: boolean
  statusSetTo?: string
  subIssues?: { key: string; url: string }[]
  /**
   * Written to be read by a person, and **not yet safe to post back to a ticket.**
   *
   * `refused` and `warning` are assembled from the refusals the writes produced, and two of
   * those interpolate values an agent wrote — the status name it asked for, a sub-issue
   * title. That is harmless on a run timeline, which is where this goes. If a later change
   * makes a run report its own writeback *as a comment*, this is prose that has not been
   * through `quoted`, and it becomes the one path around the fence.
   */
  refused?: string
  warning?: string
}

/**
 * Write a run's answer back to the ticket it came from. The one caller of `TicketRemote`.
 *
 * ### Why there is one entry point and it takes the job
 *
 * `resolveTarget` cannot check that the key it was handed is the run's own — a string is a
 * string. What can be checked is that nothing else in the tree calls it: this function reads
 * `job.ticket` and `job.projectSlug` off the claimed job and resolves the target itself, so
 * the writeback a caller supplies has no field through which a ticket can be named. That is
 * the same arrangement `publishPatch` has with `PublishRemote.publish`, and it is the reason
 * the gate belongs to the caller rather than to the seam.
 *
 * It is a convention held in one place, not a guarantee: `resolveTarget` is exported, so a
 * second caller is possible and would be the thing to look for in review. One entry point
 * is what makes "look for it" a single grep.
 *
 * ### Nothing here throws
 *
 * A failed writeback must not fail a run. The patch is published, the gates passed, the
 * findings are recorded — losing a comment on a ticket is worth a line in a report and
 * nothing more, and a throw here would turn a Linear outage into a modifier that looks
 * broken. So every failure becomes `refused` or `warning`, in the same words the operator
 * needs, and the caller writes it down.
 *
 * The one exception is the shape of the ordering: the comment goes first and the status
 * second, deliberately. A card moved to `Done` with no comment saying why is the state
 * nobody can act on; a comment with no status move is just a comment. If only one of the
 * two can happen, it should be the one that carries the reason.
 */
export async function writeTicketBack(input: {
  remote: TicketRemote
  job: { projectSlug: string; ticket?: string | undefined }
  writeback: TicketWriteback
}): Promise<TicketWriteReport> {
  const { comment, status, subIssues } = input.writeback
  /**
   * Whether there is a comment is decided by what *survives* quoting, not by whether the
   * field was set.
   *
   * A raw `"\u0001"` is truthy and quotes to an empty code block, so a guard on the raw
   * string posts a comment that says nothing — which is exactly what an agent whose runtime
   * emitted only control characters produces. `quoted` is the only thing that knows what
   * survives, so it is what answers. The raw value is still what goes to the seam, which
   * quotes it itself: this calls `quoted` to *ask a question*, and quoting here as well
   * would fence the text twice.
   */
  const hasComment = comment !== undefined && quoted(comment).replace(/[`\n]/g, '') !== ''
  if (!hasComment && !status && (subIssues ?? []).length === 0) {
    return { refused: 'the run asked for nothing to be written back' }
  }
  if (!input.job.ticket) {
    return {
      refused:
        'this run answers to no ticket — a scheduled run and a manual trigger both have ' +
        'nowhere to write back to',
    }
  }

  /**
   * The writes this writeback actually needs, so the scope check up front is about them and
   * nothing else — see `needs` on the seam for what asking for a fixed one cost.
   */
  const needs: LinearWrite[] = [
    ...(hasComment ? (['comment'] as const) : []),
    ...(status ? (['status'] as const) : []),
    ...((subIssues ?? []).length > 0 ? (['sub-issue'] as const) : []),
  ]

  let target: TicketTarget
  try {
    target = await resolveTarget({
      remote: input.remote,
      projectSlug: input.job.projectSlug,
      ticket: input.job.ticket,
      needs,
    })
  } catch (err) {
    return { ticket: input.job.ticket, refused: asMessage(err) }
  }

  const report: TicketWriteReport = { ticket: target.key }
  const problems: string[] = []

  if (hasComment && comment !== undefined) {
    try {
      await input.remote.comment({ target, body: comment })
      report.commented = true
    } catch (err) {
      problems.push(asMessage(err))
    }
  }

  if (status) {
    try {
      await input.remote.setStatus({ target, status })
      report.statusSetTo = status
    } catch (err) {
      problems.push(asMessage(err))
    }
  }

  /**
   * How many child issues one run may file, and why there is a number at all.
   *
   * A plan that carves a ticket into three files two. A run that proposes thirty has either
   * looped or been told to — and the writeback is derived from text an agent wrote after
   * reading an attacker-authored ticket body, so "file a hundred issues on this board" is a
   * sentence somebody can put in a ticket. Each one is a notification, and they cannot be
   * deleted in bulk by whoever wakes up to them.
   *
   * The ones past the cap are **reported rather than dropped silently**, because the
   * difference between "the plan carved off two" and "the plan carved off forty and we filed
   * eight" is the whole of what a person needs in order to go and look.
   */
  const CAP = 8
  const wanted = subIssues ?? []
  if (wanted.length > CAP) {
    problems.push(
      `the run asked for ${wanted.length} sub-issues and ${CAP} is the most one run files; ` +
        `the first ${CAP} were filed and the rest were not. A plan that carves a ticket into ` +
        'three files two, so this is a run that looped or was told to',
    )
  }

  for (const sub of wanted.slice(0, CAP)) {
    try {
      const made = await input.remote.createSubIssue({ target, title: sub.title, body: sub.body })
      report.subIssues = [...(report.subIssues ?? []), made]
    } catch (err) {
      problems.push(asMessage(err))
    }
  }

  if (problems.length === 0) return report

  /**
   * `refused` when nothing landed and `warning` when something did, because those are the
   * two different things an operator does next. A run that wrote nothing needs the reason;
   * a run that commented and could not move the card has a ticket in a state that looks
   * untouched with a comment on it saying otherwise, and that needs a person.
   */
  const landed = report.commented === true || report.statusSetTo || (report.subIssues?.length ?? 0) > 0
  if (landed) report.warning = problems.join('; ')
  else report.refused = problems.join('; ')
  return report
}

// ── the one implementation ─────────────────────────────────────────────────

const LINEAR_GRAPHQL = 'https://api.linear.app/graphql'

/**
 * The four documents this client can send, as module constants so that nothing can ask it
 * to mutate something else. The same rule `linear.ts` keeps for the poll's two, and it
 * matters more here: these are mutations.
 *
 * Variables everywhere, so nothing a tracker returned or an agent wrote is ever
 * concatenated into a document.
 *
 * `number` is a `Float!` rather than an `Int!` and that is Linear's schema, not a mistake
 * here: `NumberComparator.eq` is a `Float`, because an issue's `number` field is one.
 */
const LOCATE_QUERY = `query OgunTicketTarget($team: String!, $number: Float!) {
  issues(filter: { team: { key: { eq: $team } }, number: { eq: $number } }, first: 2) {
    nodes {
      id
      identifier
      url
      team { id key }
      state { name }
    }
  }
}`

/**
 * Every workflow state on one team, to turn a name into the id `issueUpdate` needs.
 *
 * Asked of the *ticket's own team*, which is the containment point: a status is a name, and
 * the same name exists on several teams in most workspaces. Resolving it workspace-wide and
 * taking the first match would move a card to a state belonging to another team, which
 * Linear would either refuse or — worse — accept.
 *
 * 250 is Linear's page cap and there is no pagination, for the reason `OPTIONS_QUERY` gives:
 * a team with 251 workflow states is not a team whose 251st state anybody is moving a card
 * into. Unlike the picker, this one *refuses* rather than degrading, so the failure is a
 * named status that could not be found rather than a card moved somewhere else.
 *
 * **Not `/api/projects/:slug/linear-options`, which already fetches this.** That route is on
 * the control plane and answers for the *whole workspace*, which is right for a form's
 * dropdown and wrong twice over here: the runner cannot call a control-plane route it may be
 * on the far side of, and a workspace-wide list would have to be narrowed to the ticket's
 * team afterwards — which is the narrowing that has to be right, so it belongs in the filter
 * rather than in a loop over somebody else's answer. What `linear-options` is genuinely the
 * right source for is refusing a status **at config time**, before a night spends a run on
 * it, and that is where it should be reused: the config field a worker declares a status in
 * does not exist yet, and validating it is the other half of this feature.
 */
const STATES_QUERY = `query OgunTicketStates($team: String!) {
  workflowStates(filter: { team: { key: { eq: $team } } }, first: 250) {
    nodes { id name type }
  }
}`

const COMMENT_MUTATION = `mutation OgunTicketComment($issueId: String!, $body: String!) {
  commentCreate(input: { issueId: $issueId, body: $body }) {
    success
    comment { id url }
  }
}`

const STATUS_MUTATION = `mutation OgunTicketStatus($id: String!, $stateId: String!) {
  issueUpdate(id: $id, input: { stateId: $stateId }) { success }
}`

const SUB_ISSUE_MUTATION = `mutation OgunTicketSubIssue($teamId: String!, $parentId: String!, $title: String!, $description: String!) {
  issueCreate(
    input: { teamId: $teamId, parentId: $parentId, title: $title, description: $description }
  ) {
    success
    issue { id identifier url }
  }
}`

const errorsSchema = z
  .array(
    z.object({
      message: z.string(),
      extensions: z.object({ code: z.string().optional() }).optional(),
    }),
  )
  .optional()

const locateSchema = z.object({
  issues: z.object({
    nodes: z.array(
      z.object({
        id: z.string(),
        identifier: z.string(),
        url: z.string(),
        team: z.object({ id: z.string(), key: z.string() }),
        state: z.object({ name: z.string() }),
      }),
    ),
  }),
})

const statesSchema = z.object({
  workflowStates: z.object({
    nodes: z.array(z.object({ id: z.string(), name: z.string(), type: z.string() })),
  }),
})

const commentSchema = z.object({ commentCreate: z.object({ success: z.boolean() }) })
const statusSchema = z.object({ issueUpdate: z.object({ success: z.boolean() }) })
const subIssueSchema = z.object({
  issueCreate: z.object({
    success: z.boolean(),
    issue: z.object({ identifier: z.string(), url: z.string() }).nullable(),
  }),
})

export type TicketRemoteOptions = {
  /** Injected by the tests, which have no `~/.ogun/config.json`. */
  read?: (projectSlug: string, name: 'linear') => Promise<ProjectSecret>
  /** Injected so a test can assert what was sent without a socket. */
  fetch?: typeof globalThis.fetch
  endpoint?: string
}

/**
 * The only implementation of `TicketRemote` today: Linear's GraphQL API, with the project's
 * own OAuth grant read off this machine.
 *
 * ### Why `readProjectSecret`, and why per call
 *
 * `readProjectSecret` because it is the one function that decides which credential a project
 * authenticates to Linear with (ADR-0014 decision 5), and a second reader here would be a
 * second opinion about that — the same argument `sandbox/connections.ts` makes for consuming
 * the union whole. Per call rather than once at construction because a job runs for half an
 * hour and the control plane renews a grant in place: a client that captured the token when
 * it was built would present a dead one to the write at the end of a long run, which is the
 * failure `SessionConnections.read` being a function exists to prevent one layer over.
 *
 * ### A personal API key is refused, exactly as it is for a sandbox
 *
 * And for the sharper of the two reasons given there. Linear attributes every write to the
 * key's owner **by name**, so a comment Ogun posts with a personal key is a person's name on
 * text they did not write, on a board other people make decisions from. ADR-0014 exists
 * because of that sentence; reading it was tolerable, and writing is the thing it was
 * actually about. `connect list` already says the key is "the credential that is a person".
 *
 * ### The runner may not be the machine that holds it
 *
 * `~/.ogun/config.json` lives on the machine running the control plane (ADR-0012), and a
 * runner can be a different box. That state is `absent` and it is reported as itself rather
 * than as a Linear failure, because the fix is a credential on this host and no amount of
 * retrying is one. The honest consequence is that write-back is a feature of a runner
 * co-located with the control plane until something ships that carries the intent back to
 * the control plane instead — which is a real finding and named rather than hidden.
 */
export function linearTickets(options: TicketRemoteOptions = {}): TicketRemote {
  const endpoint = options.endpoint ?? LINEAR_GRAPHQL
  const doFetch = options.fetch ?? globalThis.fetch
  const read = options.read ?? ((slug: string, name: 'linear') => readProjectSecret(slug, name))

  /**
   * The project's access token, or the reason there is none — and the scopes for the writes
   * named are checked here rather than at the mutation.
   *
   * Checking *before* the request is the whole point: Linear answers an under-scoped
   * mutation with an authentication-shaped error, and an operator reading "linear rejected
   * the oauth access token" reconnects an application that is perfectly fine and gets the
   * same result. The grant records what it was granted, so this question can be answered
   * locally, correctly, with the command that fixes it in the sentence.
   *
   * **Variadic, and zero writes is a legitimate call.** `locate` is a read, and a caller
   * that names no write gets a token without a scope check — which is what makes the read
   * work for a grant holding `issues:create` and not `comments:create`. The writes are
   * named by the caller rather than assumed here, because this function cannot know which
   * of them is about to happen and guessing one was the bug.
   */
  const token = async (projectSlug: string, ...writes: readonly LinearWrite[]): Promise<string> => {
    const secret = await read(projectSlug, 'linear')
    switch (secret.state) {
      case 'granted': {
        const allowed = linearWritesAllowed(secret.grant.scopes)
        const missing = writes.find((write) => !allowed.includes(write))
        if (missing !== undefined) {
          throw new TicketWriteFailed(
            'scope',
            linearScopeRefusal({ write: missing, scopes: secret.grant.scopes, projectSlug }),
          )
        }
        // The one `expose()` on this path, at the point the value becomes a header —
        // ADR-0012's rule is one per consumer, and this is the writer's one.
        return secret.grant.access.expose()
      }
      case 'present':
        throw new TicketWriteFailed(
          'refused',
          'this project authenticates to linear with a personal api key, and ogun does not ' +
            'write with one: linear attributes every write to its owner by name, so a ' +
            'comment ogun posts would appear as theirs on a board other people make ' +
            'decisions from (ADR-0014). Connect an application with ' +
            `\`ogun connect linear --project ${projectSlug}\``,
        )
      case 'absent':
        throw new TicketWriteFailed(
          'refused',
          'no linear connection is stored for this project on this machine. A connection is ' +
            'read from `~/.ogun/config.json` (ADR-0012), which lives on the machine running ' +
            'the control plane — if that is a different box from this runner, nothing on ' +
            'this one can write to linear',
        )
      case 'unconnected':
        throw new TicketWriteFailed(
          'refused',
          `an oauth application (client ${secret.clientId}) is registered for this project ` +
            'and the authorization was never completed, so there is no token to write with',
        )
      case 'empty':
        throw new TicketWriteFailed(
          'refused',
          'this project has a linear entry holding nothing — something wrote a blank over ' +
            'what was set, which is a different problem from never having set one',
        )
      case 'malformed':
        throw new TicketWriteFailed(
          'refused',
          `this project's linear entry is not a shape this build can read: ${secret.reason}`,
        )
      case 'unreadable':
        throw new TicketWriteFailed(
          'refused',
          'the local config store could not be read, so nothing on this machine can say ' +
            `whether a linear connection exists: ${secret.reason}`,
        )
      default: {
        /**
         * The point of taking the union whole, and the same `never` `linearConnection`
         * carries. A new `ProjectSecret` variant falling through to a token of `undefined`
         * would be a write attempted with no credential and reported as a Linear failure.
         */
        const exhaustive: never = secret
        throw new TicketWriteFailed(
          'refused',
          `unhandled credential state: ${JSON.stringify(exhaustive)}`,
        )
      }
    }
  }

  /**
   * One request, and every way it can fail to be a GraphQL result.
   *
   * The same branches `linear.ts`'s `send` has, for the same reasons — a rate limit arrives
   * as a 400 with a code in the body, an authentication failure arrives as a 200, and an
   * HTML error page from something in front of the API arrives as neither. They are not
   * shared with that function because it is in `@ogun/server`, which the runner does not
   * depend on and should not: that client's own header says it is "the only thing in the
   * tree that opens a socket to Linear *from the control plane*", and this is not the
   * control plane. The duplication is named rather than hidden, and it is the smaller cost
   * — the alternative is a package dependency from the runner to the server, which ADR-0001
   * spends its length keeping apart.
   */
  const send = async <T extends z.ZodTypeAny>(
    accessToken: string,
    document: string,
    schema: T,
    variables: Record<string, unknown>,
  ): Promise<z.infer<T>> => {
    let response: Response
    try {
      response = await doFetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          // `Bearer` because only an OAuth token reaches here; a personal key is refused
          // above. Linear takes a personal key raw and an OAuth token prefixed, and getting
          // it backwards is a silent 401.
          authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ query: document, variables }),
      })
    } catch (err) {
      /**
       * Scrubbed, and the reason is a history rather than a worry. Every message in this
       * function is a fixed sentence plus fields chosen by hand, so in principle nothing
       * needs scrubbing — which is exactly the reasoning that was true of `execFile`'s
       * message before `bbaa036`, of `JSON.parse`'s before `parseLocalConfig`, and of
       * `c.req.json()`'s before the secrets route. All three leaks came from a string
       * somebody else formatted, and `undici`'s errors are strings somebody else formatted
       * about a request that carried this token in a header. `linear-oauth.ts` and
       * `github-app.ts` both do this; this was the one Linear client that did not.
       */
      throw new TicketWriteFailed(
        'transport',
        scrubSecrets(`could not reach ${endpoint}: ${asMessage(err)}`, [accessToken]),
      )
    }

    const text = await response.text()
    let parsed: { data?: unknown; errors?: { message: string; extensions?: { code?: string } }[] }
    try {
      parsed = z
        .object({ data: schema.nullish(), errors: errorsSchema })
        .parse(JSON.parse(text)) as typeof parsed
    } catch (err) {
      /**
       * Scrubbed for the reason the transport branch above gives, and this one has two
       * strings somebody else formatted in it rather than one: a zod or `JSON.parse` message
       * that quotes a window of its input, and a prefix of the response body. Neither should
       * contain the token — it went out in a header — but "should" is what the three prior
       * leaks all had in common.
       */
      throw new TicketWriteFailed(
        'transport',
        scrubSecrets(
          `${response.status} from ${endpoint}, and the body was not a GraphQL response ` +
            `(${asMessage(err)}): ${text.slice(0, 200)}`,
          [accessToken],
        ),
      )
    }

    if (parsed.errors && parsed.errors.length > 0) {
      const codes = parsed.errors.map((e) => e.extensions?.code).filter(Boolean)
      const message = parsed.errors.map((e) => e.message).join('; ')
      if (codes.includes('RATELIMITED')) {
        const remaining = response.headers.get('x-ratelimit-requests-remaining')
        throw new TicketWriteFailed(
          'ratelimited',
          `linear rate limit: ${message}` +
            (remaining === null ? '' : ` (${remaining} requests left this window)`),
        )
      }
      if (codes.includes('AUTHENTICATION_ERROR') || response.status === 401) {
        throw new TicketWriteFailed(
          'auth',
          `linear rejected the oauth access token: ${message}. The scope was checked before ` +
            'this request, so this is the credential rather than the permission — reconnect',
        )
      }
      throw new TicketWriteFailed('transport', `linear returned an error: ${message}`)
    }

    if (parsed.data === undefined || parsed.data === null) {
      throw new TicketWriteFailed(
        'transport',
        `${response.status} from ${endpoint} with neither data nor errors`,
      )
    }
    return parsed.data as z.infer<T>
  }

  return {
    async locate({ projectSlug, key, needs }) {
      /**
       * Every write the caller is about to attempt is checked now, and the read itself needs
       * only `read`.
       *
       * The point is where the refusal is read: a locate only ever precedes a write, and a
       * grant that cannot make the write should say so once, naming the reconnect, rather
       * than performing a read that works and then failing a mutation. What it must not do
       * is check a write nobody asked for — see `needs` on the seam for the grant that could
       * not move a card it was entitled to move.
       */
      const accessToken = await token(projectSlug, ...needs)
      const data = await send(accessToken, LOCATE_QUERY, locateSchema, {
        team: key.team,
        number: key.number,
      })
      const nodes = data.issues.nodes
      if (nodes.length === 0) return undefined
      if (nodes.length > 1) {
        throw new TicketWriteFailed(
          'refused',
          `linear returned ${nodes.length} issues for ${key.team}-${key.number}, which is ` +
            'one more than that key can name. Nothing was written',
        )
      }
      const node = nodes[0]
      if (!node) return undefined
      return {
        id: node.id,
        identifier: node.identifier,
        teamId: node.team.id,
        teamKey: node.team.key,
        url: node.url,
        status: node.state.name,
      }
    },

    async comment({ target, body }) {
      const accessToken = await token(target.projectSlug, 'comment')
      const data = await send(accessToken, COMMENT_MUTATION, commentSchema, {
        issueId: target.id,
        body: quoted(body),
      })
      if (!data.commentCreate.success) {
        /**
         * Linear answers a refused mutation with `success: false` and a 200 as readily as
         * with an error, so the field is checked rather than assumed. Reported as
         * `transport` because there is nothing in it that says what to do differently —
         * unlike every other branch here, which names its own remedy.
         */
        throw new TicketWriteFailed(
          'transport',
          `linear did not create the comment on ${target.key} and gave no reason`,
        )
      }
    },

    async setStatus({ target, status }) {
      const accessToken = await token(target.projectSlug, 'status')
      const states = await send(accessToken, STATES_QUERY, statesSchema, { team: target.teamKey })

      /**
       * Matched case-insensitively on a trimmed name, and refused rather than guessed at.
       *
       * Case-insensitive because `Todo`, `ToDo` and `To Do` are three different strings and
       * a workspace calls its column one of them; a config file written by a person who read
       * it off the board should not fail on a capital. Not *fuzzy* beyond that: the nearest
       * state to a name nobody has is a different column, and moving a card into one on a
       * guess is the write that cannot be undone by anybody who did not see it happen.
       */
      const wanted = status.trim().toLowerCase()
      const state = states.workflowStates.nodes.find((s) => s.name.trim().toLowerCase() === wanted)
      if (!state) {
        throw new TicketWriteFailed(
          'refused',
          `team ${target.teamKey} has no status called "${status}". It has: ` +
            `${states.workflowStates.nodes.map((s) => s.name).join(', ')}. Statuses belong ` +
            'to teams and differ between them, so a name from another team is not one here',
        )
      }
      const data = await send(accessToken, STATUS_MUTATION, statusSchema, {
        id: target.id,
        stateId: state.id,
      })
      if (!data.issueUpdate.success) {
        throw new TicketWriteFailed(
          'transport',
          `linear did not move ${target.key} to "${state.name}" and gave no reason`,
        )
      }
    },

    async createSubIssue({ target, title, body }) {
      const accessToken = await token(target.projectSlug, 'sub-issue')
      const data = await send(accessToken, SUB_ISSUE_MUTATION, subIssueSchema, {
        /**
         * The *parent's* team, read off the resolved target rather than passed in. A child
         * issue in another team is a ticket on somebody else's board, filed by a machine,
         * which is the mention-storm problem wearing a different hat.
         */
        teamId: target.teamId,
        parentId: target.id,
        title: oneLine(title),
        description: quoted(body),
      })
      const issue = data.issueCreate.issue
      if (!data.issueCreate.success || !issue) {
        throw new TicketWriteFailed(
          'transport',
          `linear did not create a sub-issue under ${target.key} and gave no reason`,
        )
      }
      return { key: issue.identifier, url: issue.url }
    },
  }
}

// ── what agent prose is allowed to become ──────────────────────────────────

/**
 * How much agent prose one write may carry.
 *
 * A bound rather than no bound, because the thing on the other end is a ticket a person
 * reads. A comment the length of a transcript is a comment nobody reads, and `scope-a-ticket`
 * declining with its reason is two sentences — the cases this exists for are an agent that
 * looped and a runtime that dumped its own output into the field.
 */
const MAX_PROSE = 8_000
const MAX_TITLE = 160

/**
 * Cut a string to `max` UTF-16 units without leaving half a character behind.
 *
 * `slice` counts UTF-16 code units, so a cut that lands between the two halves of a
 * surrogate pair leaves a **lone high surrogate** — which is not a character. It survives
 * `JSON.stringify` as `\ud83d`, which is well-formed JSON and ill-formed Unicode, so what
 * happens next is the receiving server's choice: a 400, a replacement character, or the
 * value stored as written. None of those is a thing to find out about from a comment that
 * failed to post at 3am, and the input that reaches it is an agent's prose landing exactly
 * on the bound — which is the ordinary case for a runtime that dumped its output into the
 * field, not a contrived one.
 *
 * One unit dropped rather than the pair re-encoded, because the half that is left is not
 * information: there is no character it could be completed to without inventing the other
 * half.
 */
function cut(text: string, max: number): string {
  if (text.length <= max) return text
  const out = text.slice(0, max)
  const last = out.charCodeAt(out.length - 1)
  // A high surrogate at the end has lost its pair to the cut; a low one still has its pair,
  // because that pair started inside the slice.
  return last >= 0xd800 && last <= 0xdbff ? out.slice(0, -1) : out
}

/**
 * Agent prose, fenced so that Linear renders it and nothing else.
 *
 * ### The mention storm is the reason, and it is not hypothetical
 *
 * A ticket body is attacker-authored text that an agent has read, so anything the agent
 * proposes writing back is untrusted by construction. In Linear's markdown `@displayName`
 * is a **mention** and a mention is a notification: a comment carrying thirty of them is
 * thirty people's inbox, posted by a machine, out of a sentence somebody wrote into a
 * ticket on purpose. The same text can also carry an image URL, which is a fetch from
 * Linear's renderer to a host the attacker chose with the ticket's context in the path.
 *
 * Inside a fenced code block none of that is markup. It is the mechanism `bodyFor` already
 * uses for the pull request body, and the fence is sized the same way — one backtick longer
 * than the longest run in the text, so prose that contains its own fence cannot close this
 * one early and escape into markup.
 *
 * ### What was rejected
 *
 * **Escaping `@` and the image syntax.** It reads better — a declined ticket's reason as
 * ordinary prose rather than as a code block — and it is a denylist of markdown features
 * maintained against a renderer somebody else owns. Linear supports mentions of users,
 * issues, projects, documents and teams, `+++` collapsible sections, and whatever it adds
 * next; a list of things to escape is a list that is one Linear release out of date, and
 * being wrong means a notification nobody asked for. A fence is an allowlist of exactly
 * nothing, and it does not go stale.
 *
 * The cost is real and accepted: a write-back reads as a quoted block rather than as prose.
 * The alternative is prettier output that is one feature behind a renderer.
 */
export function quoted(raw: string): string {
  const cleaned = raw
    // Control characters first, for the reason `clean` in `publish.ts` gives: a runtime's
    // output reaches these fields more often than you would think, and ANSI escapes survive
    // into anything that renders them.
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '')
    /**
     * Unicode's own line terminators become newlines rather than being left alone.
     *
     * They are not control characters and the fence survives them either way — a closing
     * fence has to be at least as long as the opening one, and the length below is chosen so
     * no run in the text can be — so this is not what stops an escape. What it stops is the
     * *argument* depending on how somebody else's renderer treats U+2028: a containment
     * property that holds because of a length comparison is one anybody can check, and one
     * that also needs a claim about ProseMirror's line-breaking is not.
     */
    .replace(/[\u2028\u2029]/g, '\n')
    .trim()
  const text = cut(cleaned, MAX_PROSE)
  /**
   * The fence is measured **after** the cut, which is the order that matters.
   *
   * Measuring first and cutting after would size the fence against a string that is not the
   * one emitted, and the whole containment claim is a comparison between the fence and the
   * longest run in the string that *is*. It happens to be safe in that order too \u2014 a cut can
   * only shorten a run \u2014 but it is safe by accident, and the next person to reorder these
   * three lines for tidiness has nothing to tell them which order was load-bearing.
   */
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}\n${text}\n${fence}`
}

/**
 * A sub-issue's title: one line, no control characters, bounded.
 *
 * Not fenced, because a Linear issue title is plain text rather than markdown — there is no
 * markup in it to neutralise, and a title wrapped in backticks would be a title with
 * backticks in it on every board that shows it. What it does need is to stay one line: a
 * newline in a title is a title that renders as its first clause everywhere and as the whole
 * string nowhere.
 */
export function oneLine(raw: string): string {
  const text = cut(
    raw
      /**
       * C0, DEL and C1. The last of those is not decoration: U+009B is a single-character
       * CSI, so `\u009b31m` is an ANSI sequence with no ESC in it, and a filter that stops
       * at U+001F strips the escape and leaves the sequence.
       *
       * Replaced with a space rather than removed, because this is one line: dropping a
       * newline joins the two words either side of it, where a space keeps the title
       * readable. `\s+` then collapses the run, and it also catches U+2028, U+2029 and
       * NBSP, which JavaScript counts as whitespace.
       */
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
      /**
       * Format characters, which are invisible and are not whitespace — so `\s+` does not
       * see them and the line above does not reach them. `\p{Cf}` is the whole category:
       * the bidi overrides (U+202A–202E, U+2066–2069), the zero-width space and joiners
       * (U+200B–200F), and the word joiner.
       *
       * A title is plain text, so this is not markup containment — it is display. An
       * agent-authored title carrying an RLO renders **mirrored** on every board that shows
       * it, which is a sub-issue whose name says something other than what it reads as, on
       * a board other people make decisions from. Removed rather than spaced, because
       * unlike a newline there is nothing on either side of them to keep apart.
       */
      .replace(/\p{Cf}/gu, '')
      .replace(/\s+/g, ' ')
      .trim(),
    MAX_TITLE,
  )
  return text === '' ? 'Untitled, from a plan that carved this off' : text
}

const asMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err))
