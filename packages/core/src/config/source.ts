import { z } from 'zod'
import type { TicketFilter } from '../sources/ticket.ts'
import {
  DEFAULT_MAX_REVIEW_ROUNDS,
  type RequestFilter,
  type ReviewFilter,
} from '../sources/change-request.ts'

/**
 * A **source**: the thing that turns the outside world into jobs (§4.2's `integration`
 * trigger, §4.13).
 *
 * "Sources emit jobs; they are not workers" is one sentence in §4.13 and it decides the
 * whole shape of this block. A worker is skill + runtime + sandbox and produces a *run*; a
 * source produces *jobs* and never executes anything. So a source is not a worker with a
 * polling skill, and this is not a `workers:` entry with a different `kind`. It is a
 * trigger, and it sits beside `workers:` and `cycles:` for the same reason `schedule:`
 * does: it says when a cycle starts, not what the cycle does.
 *
 * ```yaml
 * sources:
 *   tickets:
 *     kind: linear
 *     cycle: ticket-pipeline   # the cycle each admitted ticket starts
 *     team: ENG
 *     pollMinutes: 5
 *     filter:
 *       status: [Todo]
 *       labels: [ogun]
 *       excludeLabels: [needs-design]
 *       notBlocked: true
 * ```
 *
 * Everything a source needs that is *not* in this file is deliberate. The API key is not
 * here, because a config file is committed to git and a key is not (§4.9's rule about
 * where each policy is read from, applied to a credential); it comes from the per-project
 * secret store at poll time. And the *worker* that judges each ticket is not named here
 * either — `cycle` names a graph, and the graph already says which node runs first. A
 * source declaring its own entry worker would be a second answer to a question the cycle
 * definition answers, sitting in the file somebody edits less often.
 */

/**
 * `conditions:` — which tickets this source acts on.
 *
 * The rule for the spelling: **a bare list where only one reading exists, named
 * operators where two do.** `team` and `status` are single-valued on a ticket, so a list
 * of them can only mean "any of these" and `any_of:` would be ceremony. A ticket carries
 * many labels, so `[admin, agent-ready]` is genuinely ambiguous between all and any —
 * and that ambiguity is not hypothetical, it is what the previous `labels:` key resolved
 * silently in favour of *all* while its own comment conceded the two "genuinely differ".
 *
 * ```yaml
 * conditions:
 *   team: [EXC, HEI]
 *   status: [Todo]
 *   label:
 *     all_of: [ogun]
 *     any_of: [admin, agent-ready]
 *     none_of: [needs-design]
 *   notBlocked: true
 * ```
 */
export const labelConditionSchema = z.object({
  /** Every one must be present. */
  all_of: z.array(z.string().min(1)).default([]),
  /** At least one must be present. Empty means not asked, never matches-nothing. */
  any_of: z.array(z.string().min(1)).default([]),
  /** None may be present. */
  none_of: z.array(z.string().min(1)).default([]),
})

export const conditionsSchema = z.object({
  /**
   * Team keys. Required, because it is the scope of the poll and a source without one
   * reads an entire workspace every few minutes to throw almost all of it away.
   *
   * A list now, and that moved it from being *only* a narrowing to being a condition the
   * local rule re-checks — see `TicketFilter.team` for why a list makes that necessary
   * where a single exact key did not.
   */
  team: z.array(z.string().min(1)).min(1),
  /**
   * Workflow state names, matched case-insensitively against `state.name`.
   *
   * Required, with no default, and it is the one field here that could have had one. A
   * source whose status list is absent fires on *every* ticket in the team, which is a
   * runaway wearing the clothes of a convenience — and there is no value that is right
   * for every workspace, because these are names a team invented.
   */
  status: z.array(z.string().min(1)).min(1),
  /**
   * `prefault`, not `default`. Zod hands back a `.default()` literal without running it
   * through the object schema, so `.default({})` on a block whose every field has its own
   * default yields exactly `{}` — and `label.all_of` would then be `undefined` for the
   * overwhelmingly common config that gates on status alone, which `admitsTicket` would
   * take straight into `undefined.filter`.
   */
  label: labelConditionSchema.prefault({}),
  /**
   * Whether an unresolved `blocks` relation excludes the ticket. §4.13 names this as one
   * of the deterministic criteria, and it defaults on: starting work that is explicitly
   * waiting on something else is the failure the field exists to prevent.
   */
  notBlocked: z.boolean().default(true),
})

/**
 * The shape this file used to take: a top-level `team:` string beside a `filter:` block
 * with `labels` (all) and `excludeLabels`.
 *
 * Translated rather than refused, and the reason is specific to where these live. A
 * source's definition is also stored as jsonb on the `sources` row, and `pollSources`
 * **skips a row it cannot parse** — deliberately, so one source written by a newer CLI
 * does not stop every other source on the machine. So refusing the old shape would not
 * produce an error anybody sees; it would produce a poller that silently stopped,
 * which is the exact failure this whole slice is built to be legible about.
 *
 * `usesLegacyShape` is exported beside it so `ogun project sync` can say the thing out
 * loud at the one moment a person is looking.
 */
export const usesLegacyShape = (raw: unknown): boolean =>
  typeof raw === 'object' &&
  raw !== null &&
  !('conditions' in raw) &&
  ('filter' in raw || 'team' in raw)

const liftLegacy = (raw: unknown): unknown => {
  if (!usesLegacyShape(raw)) return raw
  const source = raw as Record<string, unknown>
  const filter = (source.filter ?? {}) as Record<string, unknown>
  const { team, filter: _dropped, ...rest } = source
  return {
    ...rest,
    conditions: {
      ...(team === undefined ? {} : { team: Array.isArray(team) ? team : [team] }),
      ...(filter.status === undefined ? {} : { status: filter.status }),
      ...(filter.notBlocked === undefined ? {} : { notBlocked: filter.notBlocked }),
      label: {
        ...(filter.labels === undefined ? {} : { all_of: filter.labels }),
        ...(filter.excludeLabels === undefined ? {} : { none_of: filter.excludeLabels }),
      },
    },
  }
}

/**
 * Condition keys this build no longer reads, by source kind, with the sentence a person
 * gets when they still have one written down.
 *
 * A table rather than a chain of `if`s because it is expected to grow and shrink, and
 * because the message belongs next to the key it is about — `inertPolicies` is the same
 * shape for the same reason.
 */
const RETIRED_CONDITIONS: Record<string, Record<string, string>> = {
  github: {
    branchPrefix:
      'conditions.branchPrefix is no longer read. Whether a pull request is Ogun\'s is ' +
      'now decided by `changes.branch` — the branch Ogun recorded publishing — because a ' +
      'branch name is a convention anybody with push access can satisfy. Minted branches ' +
      'are named after the work and carry no prefix, so the key would refuse every ' +
      'branch Ogun opens. Delete the line.',
  },
}

/**
 * Retired keys still written in a source's `conditions:` block, as sentences.
 *
 * Exported beside `usesLegacyShape` and read by `ogun project sync`, which is the one
 * moment a person is looking at this file. The lift below strips these so the source
 * still parses and still polls — the alternative, refusing, produces a `sources` row
 * `pollSources` skips in silence, which is worse than a key that does nothing.
 */
export const retiredSourceKeys = (raw: unknown): string[] => {
  if (typeof raw !== 'object' || raw === null) return []
  const source = raw as Record<string, unknown>
  const retired = RETIRED_CONDITIONS[String(source.kind)]
  if (!retired) return []
  const conditions = (source.conditions ?? {}) as Record<string, unknown>
  return Object.entries(retired)
    .filter(([key]) => conditions[key] !== undefined)
    .map(([, message]) => message)
}

/**
 * Strips what `retiredSourceKeys` reports, so the rest of the source survives it.
 *
 * Zod strips unknown keys on its own, which is precisely the problem: it would drop
 * `branchPrefix` with no record that anybody had written it. Doing it here, beside the
 * table that holds the explanation, is what makes the removal sayable.
 */
const liftRetired = (raw: unknown): unknown => {
  if (typeof raw !== 'object' || raw === null) return raw
  const source = raw as Record<string, unknown>
  const retired = RETIRED_CONDITIONS[String(source.kind)]
  if (!retired || typeof source.conditions !== 'object' || source.conditions === null) {
    return raw
  }
  const conditions = { ...(source.conditions as Record<string, unknown>) }
  for (const key of Object.keys(retired)) delete conditions[key]
  return { ...source, conditions }
}

/**
 * What every source has, whatever it watches.
 *
 * The note that used to sit on `kind` said this becomes a discriminated union "the day
 * there are two, and the shape below is already the shape that survives that". This is
 * that day. What survived unchanged is everything here; what moved under the `linear`
 * arm is `conditions`, which was always Linear's vocabulary — teams, workflow states,
 * issue labels — wearing a general name.
 */
const commonShape = {
  /**
   * The cycle an admitted ticket starts. A worker's own name works too — every worker is
   * a one-node cycle (§5.1, ADR-0007), so a source pointed at a single scope evaluator is
   * the smallest useful configuration and needs no `cycles:` block at all.
   */
  cycle: z.string().min(1),
  /**
   * How often to look. Five minutes, because the thing being waited on is a person
   * dragging a card, and a person who has just done that will wait five minutes without
   * wondering whether it worked.
   *
   * Minutes rather than a cron expression, and that is the design rather than sugar. A
   * cron expression implies *occurrences*, which implies missed ones, which is what
   * `onMissed` exists for — and a poll has none. See `pollSources`: a poll asks what
   * matches *now*, so a machine that slept through six of them has not missed six
   * anythings, it has one question to ask when it wakes up. A source therefore has no
   * `onMissed:` key, and the absence is the point.
   */
  pollMinutes: z.number().int().positive().default(5),
  /**
   * The most tickets one poll may emit for.
   *
   * The runaway bound, and the one that matters on the day a source is first switched on
   * against a real backlog: a filter that matches two hundred tickets would otherwise
   * create two hundred cycle runs in one tick. `maxConcurrentModifiers` throttles what
   * *executes* and `maxOpenPullRequests` bounds what reaches the remote, but neither stops
   * the queue itself filling, and a queue nobody meant to create is hours of work to
   * unpick.
   *
   * Three, and it is self-correcting rather than lossy: the emission ledger means the
   * tickets not taken this poll are taken by the next one, five minutes later. What the
   * cap actually buys is that the first poll of a misconfigured source is three jobs and a
   * ledger row saying it trimmed, instead of a night.
   */
  maxPerPoll: z.number().int().positive().default(3),
  /**
   * How many pages of 50 to read before giving up on the rest of the list.
   *
   * The filter runs here rather than on Linear's servers (see `remoteNarrowing`), so a
   * poll reads the team and decides locally, and a large team has to stop somewhere. Four
   * pages is 200 issues per poll — comfortably a team's active queue, and comfortably
   * inside Linear's hourly request and complexity budgets at a five-minute cadence.
   * Stopping early is recorded on the poll, so a team that has outgrown this says so.
   */
  maxPages: z.number().int().positive().default(4),
  enabled: z.boolean().default(true),
}

const linearShape = z.object({
  ...commonShape,
  kind: z.literal('linear'),
  conditions: conditionsSchema,
})

/**
 * `kind: github` — open pull requests, and one of two things done with them.
 *
 * The condition block is much smaller than Linear's and that is not an omission. A ticket
 * arrives from an open tracker where anybody may have written anything, so the filter
 * carries the whole burden of deciding what is work. A pull request here is one Ogun
 * either opened or has been asked to look at: the narrowing is mostly structural, and what
 * is left is one question — has a person asked for this.
 */
const requestConditionsShape = {
  /**
   * `owner/repo`, at least one. A list rather than one for the same reason
   * `conditions.team` became one: a project with three repositories should not need
   * three sources polling, rate-limiting and reporting separately.
   */
  repos: z.array(z.string().regex(/^[^/\s]+\/[^/\s]+$/, 'expected owner/repo')).min(1),
  /**
   * The label that means "act on this". Required, with no default.
   *
   * A default would be the whole argument lost: the point of a label is that somebody
   * chose it, and a source that gates on `ogun-revise` because nobody said otherwise is
   * a source gating on a word nobody has read. The same reasoning as `conditions.status`
   * having no default.
   */
  label: z.string().min(1),
  /**
   * ### `branchPrefix:` is retired, and it is retired loudly
   *
   * It defaulted to `ogun/` and it was what decided whether a pull request was Ogun's.
   * That is now `changes.branch` — the branch Ogun recorded publishing — because a prefix
   * is a convention anybody with push access can satisfy, and a pull request on
   * `ogun/looks-real` with the label on it got force-pushed over. See `RequestProvenance`
   * in `sources/change-request.ts`.
   *
   * Once the record decided ownership the prefix had no job left, so minted branches are
   * named after the work instead, and a prefix condition would now refuse every genuine
   * branch Ogun publishes. There is nothing left for the key to mean.
   *
   * **Stripped rather than refused**, by `liftRetired` below, for the reason the legacy
   * lift gives: a stored source config this build cannot parse is *skipped* by
   * `pollSources`, so refusing the key would produce a poller that silently stopped
   * instead of an error anybody sees. `retiredSourceKeys` is exported beside it so
   * `ogun project sync` says the thing out loud at the one moment a person is looking —
   * the same arrangement `usesLegacyShape` and `inertPolicies` have, and for the same
   * reason: a key that does nothing must not look like a key that works.
   */
  /** Ogun's own pull requests are opened as drafts, so this defaults on. */
  includeDrafts: z.boolean().default(true),
}

/**
 * `mode: revise` — the original and the default. Ogun pushes commits to the pull
 * request's own branch, which is why `admitsRequest` refuses one whose branch is not in
 * `changes`.
 */
const reviseConditionsSchema = z.object({
  ...requestConditionsShape,
  mode: z.literal('revise'),
})

/**
 * `mode: review` — Ogun reads the pull request and leaves a comment on it.
 *
 * ### Why a mode and not a second `kind:`
 *
 * `kind` names *which outside system*, and this is the same system: the credential, the
 * client, the three REST collections, the paging and the `ChangeRequest` value are
 * identical, and only the rule applied to the result and the brief handed to the agent
 * differ. A `kind: github-review` would duplicate the credential resolution and the REST
 * read, and the two copies would drift about which pull requests they can even see —
 * which is the failure ADR-0013 names about pushing a filter onto a server: a source that
 * stops seeing half its queue looks exactly like a quiet week.
 *
 * It is also not a worker, for all of ADR-0013's reasons. The thing that watches GitHub
 * holds a credential on the host and emits jobs; the reviewer this points at *is* the
 * worker, with its own runtime, model, egress and circuit breaker.
 *
 * ### What the mode changes
 *
 * Three things, and they only make sense together. The rule becomes `admitsReview`, which
 * does **not** ask whether Ogun published the branch — reviewing code Ogun did not write
 * is the point of this mode, and commenting is the weakest thing an account can do to a
 * pull request. The brief becomes `reviewBrief`, because `requestBrief` tells an agent it
 * is revising a pull request it opened and every clause of that would be wrong. And the
 * job carries no `changeRequest`, so the publisher has nothing to push to even if the
 * worker produced a patch.
 */
const reviewConditionsSchema = z.object({
  ...requestConditionsShape,
  mode: z.literal('review'),
  /**
   * The most reviews Ogun will post on one pull request, ever. **The termination bound.**
   *
   * Without it, `review → revise → review → revise` has no end: the reviewer comments, the
   * revise-mode source acts on the comment, the push is genuinely new code, and "review it
   * again" is defensible every single time. See `admitsReview` for why a bound on reviews
   * is a bound on the whole cycle, and `ReviewBudget` for why a force-push cannot reset it.
   *
   * It has a default where `label` deliberately has none, and the two are not
   * inconsistent. A missing label means "nobody chose which pull requests", which has no
   * safe answer. A missing bound has one: the number that stops a runaway. The failure of
   * defaulting it is three rounds where somebody wanted five; the failure of *not*
   * defaulting it is a source somebody wrote without the key, which spins.
   *
   * Read only in this mode. Written under a `revise` source it is a key in the wrong
   * block and zod drops it like any other typo — it is not a *retired* key, so it gets no
   * entry in `RETIRED_CONDITIONS`, which exists for keys that used to work.
   */
  maxRounds: z.number().int().positive().default(DEFAULT_MAX_REVIEW_ROUNDS),
})

/**
 * The two modes, with `revise` injected when nobody wrote one.
 *
 * Preprocessed rather than `.default()` on the discriminant, for the reason the whole file
 * keeps coming back to: a stored source config this build cannot parse is **skipped** by
 * `pollSources`, silently. Every github source written before this field existed means
 * `revise`, and a union that refused them would turn each one into a poller that stopped
 * without saying so. The lift is the same shape as `liftLegacy` and runs in the same place.
 *
 * `discriminatedUnion` rather than `union` for the reason `sourceSchema` is one: the error
 * for a review source missing `repos` must name the arm it failed in, not complain about
 * both.
 */
export const requestConditionsSchema = z.preprocess(
  (raw) =>
    typeof raw === 'object' && raw !== null && !('mode' in raw) ? { ...raw, mode: 'revise' } : raw,
  z.discriminatedUnion('mode', [reviseConditionsSchema, reviewConditionsSchema]),
)

export type GithubReviseConditions = z.infer<typeof reviseConditionsSchema>
export type GithubReviewConditions = z.infer<typeof reviewConditionsSchema>

const githubShape = z.object({
  ...commonShape,
  kind: z.literal('github'),
  conditions: requestConditionsSchema,
})

/**
 * Parsed through the legacy lift, so a `filter:` block written before the rename still
 * produces a source rather than a silently skipped row.
 *
 * `discriminatedUnion` rather than `union`, because the error for a mistyped key under
 * `conditions:` should name the arm it failed in. A plain union reports every arm's
 * complaint at once, which for a github source misspelling `repos` would be four lines
 * about teams and statuses it has never heard of.
 */
export const sourceSchema = z.preprocess(
  (raw) => liftRetired(liftLegacy(raw)),
  z.discriminatedUnion('kind', [linearShape, githubShape]),
)
export type SourceConfig = z.infer<typeof sourceSchema>
export type LinearSourceConfig = Extract<SourceConfig, { kind: 'linear' }>
export type GithubSourceConfig = Extract<SourceConfig, { kind: 'github' }>

/**
 * The filter as the pure rule wants it, out of the config as the file wants it.
 *
 * A function rather than a structural coincidence: `TicketFilter` belongs to
 * `admitsTicket`, which knows nothing about zod or yaml, and the day the config grows a
 * key the rule does not read (or the reverse) this is where the mismatch shows up as a
 * type error instead of as a filter quietly ignoring a line somebody wrote.
 */
export const requestFilterOf = (source: GithubSourceConfig): RequestFilter => ({
  repos: source.conditions.repos,
  label: source.conditions.label,
  includeDrafts: source.conditions.includeDrafts,
})

/**
 * `requestFilterOf`'s sibling for review mode, and it takes **the conditions** where that
 * one takes the whole source.
 *
 * The asymmetry is deliberate rather than untidy. `requestFilterOf` reads only keys both
 * modes have, so it stays total over the union and needs no narrowing; `maxRounds` exists
 * in one arm only. A `GithubSourceConfig` parameter here would have to supply something
 * for a mode that cannot legitimately reach this function, and a default for an
 * unreachable case is a forged answer — the bound is the one number in this feature that
 * must never be invented. So the parameter is the arm, and the narrowing happens at the
 * call site where the mode has just been read.
 */
export const reviewFilterOf = (conditions: GithubReviewConditions): ReviewFilter => ({
  repos: conditions.repos,
  label: conditions.label,
  includeDrafts: conditions.includeDrafts,
  maxRounds: conditions.maxRounds,
})

export const ticketFilterOf = (source: LinearSourceConfig): TicketFilter => ({
  team: source.conditions.team,
  status: source.conditions.status,
  label: source.conditions.label,
  notBlocked: source.conditions.notBlocked,
})
