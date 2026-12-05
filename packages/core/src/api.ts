import { z } from 'zod'
import { CONNECTED_APPS } from './connections.ts'
import type { CredentialOutlook } from './credentials.ts'
import { BOOTSTRAP_KINDS } from './config/project.ts'
import { egressSchema } from './config/egress.ts'
import { runEventSchema } from './events.ts'
import { dismissalCheckSchema, findingEvidenceSchema } from './evidence.ts'
import { findingsDocumentSchema } from './findings.ts'
import { RUN_OUTCOMES } from './outcomes.ts'
import { COVERAGE_OUTCOMES } from './outcomes.ts'

/**
 * The runner/server wire contract (§3). The runner never opens a database connection —
 * everything crosses this boundary, so moving the control plane to a VPS is a URL
 * change rather than a rewrite. Validated on both ends.
 */

/**
 * One runtime's models as a machine reports them.
 *
 * `.catch()` on the runtime entries rather than a hard parse: a runner on a newer build
 * that adds a field must not have its whole claim refused, because the claim is also the
 * heartbeat and also carries credential freshness. A malformed models report degrades to
 * "did not tell us"; it does not take the heartbeat down with it.
 */
const probedModelSchema = z.object({
  id: z.string().min(1),
  efforts: z.array(z.string()),
  hidden: z.boolean().optional(),
  defaultEffort: z.string().optional(),
})

const probedRuntimeSchema = z.object({
  probed: z.boolean(),
  models: z.array(probedModelSchema),
  reason: z.string().optional(),
})

export const runtimeModelsSchema = z.object({
  claude: probedRuntimeSchema,
  codex: probedRuntimeSchema,
})

export const runnerHeartbeatSchema = z.object({
  runnerName: z.string().min(1),
  labels: z.array(z.string()),
  maxConcurrency: z.number().int().positive(),
})

/**
 * When one credential on a runner host stops working, on the wire.
 *
 * The shape is `CredentialExpiry` from `./credentials.ts`, declared again here because
 * that module deliberately imports nothing — the gateway loads it and must not pay for a
 * zod runtime. The two are kept in step by `credentialOutlookSchema` being typed as
 * producing a `CredentialOutlook`, so a variant added there and forgotten here fails to
 * compile rather than silently arriving as garbage.
 *
 * Note what is *not* on the wire: an access token, an API key, a refresh token, an
 * account id. A runner reports when its credential dies, never what it is (ADR-0010).
 */
const credentialExpirySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('absent') }),
  z.object({ kind: z.literal('never') }),
  z.object({ kind: z.literal('unrecorded') }),
  z.object({ kind: z.literal('at'), expiresAt: z.number() }),
])

export const credentialOutlookSchema: z.ZodType<CredentialOutlook> = z.object({
  anthropic: credentialExpirySchema,
  openai: credentialExpirySchema,
})

export const claimRequestSchema = z.object({
  /** The name this machine registered under. Its real id lives on the control plane. */
  runnerName: z.string().min(1),
  /** Capability labels this runner advertises; a job's `requires` must be a subset. */
  labels: z.array(z.string()),
  /** How many slots the runner has free right now. */
  capacity: z.number().int().positive().default(1),
  /**
   * What this machine's model-provider credentials look like right now, as the gateway on
   * this same machine sees them.
   *
   * A capability fact about a host, exactly like `labels` — so it rides the path `labels`
   * already rides rather than a channel of its own. That is the whole freshness design:
   * the claim *is* the heartbeat, it happens every `pollIntervalMs` (three seconds by
   * default), and a report that arrives with it can never be more than one poll old. A
   * dedicated endpoint would have needed its own timer, its own retry, and its own failure
   * mode — runner claiming, reporter silent — which is a state that has to be detected and
   * decided about, for a fact that was already travelling this way.
   *
   * **Optional, and its absence is not "no credentials".** A runner built before this
   * field existed sends nothing, and the control plane must read that as "this machine has
   * not told us", never as "this machine cannot authenticate" — the absence-of-evidence
   * trap the preflight was careful about from the start. `credentialVerdict` admits on
   * silence; see its doc comment for why that direction and not the other.
   */
  credentials: credentialOutlookSchema.optional(),
  /**
   * What this machine's harnesses say they can run, probed on this machine.
   *
   * Rides the claim for the reason `credentials` does: it is a capability fact about a
   * host, the claim is already the heartbeat, and a report arriving with it can never be
   * more than one poll old.
   *
   * Absent is "this runner has not told us", never "this machine has no models" — the
   * same absence-of-evidence rule credentials follows. The control plane falls back to
   * the build's static catalogue, which is what it used before any of this existed.
   */
  models: runtimeModelsSchema.optional(),
})

/** Everything the runner needs to execute without a second round trip. */
export const claimedJobSchema = z.object({
  jobId: z.string(),
  runId: z.string(),
  cycleRunId: z.string(),
  projectSlug: z.string(),
  projectDefaultBranch: z.string(),
  /** Where to clone from when this runner has no local checkout. */
  remoteUrl: z.string().optional(),
  workerId: z.string(),
  workerName: z.string(),
  workerVersion: z.string(),
  nodeKey: z.string(),
  prompt: z.string(),
  runtime: z.string(),
  model: z.string().optional(),
  /**
   * How hard to ask the model to think, when the worker said. Absent means "say nothing"
   * and let the harness decide — not the same as `medium`.
   */
  effort: z.string().optional(),
  /**
   * Whether this job's container starts the project's stack. Absent means derive it from
   * whether the job runs in the project's image, which is what every worker did before
   * the field existed.
   */
  services: z.boolean().optional(),
  permissions: z.string(),
  sandbox: z.string(),
  /**
   * Which hosts this job's sandbox may reach (§4.6). Absent means the default allowlist
   * for its runtime, which is what every job claimed by a runner older than this field
   * gets — the wire stays backward compatible in both directions.
   *
   * Validated with the real schema rather than a loose `z.string()` like its neighbours,
   * because those degrade safely and this does not: an unparseable `permissions` string
   * lands as a profile nothing matches, whereas an unparseable egress value would have to
   * be interpreted, and every interpretation of a malformed allowlist is a guess about
   * what a container may reach.
   */
  egress: egressSchema.optional(),
  /**
   * Which connected applications this job's sandbox may call (§4.13). Absent means none,
   * which is what every worker gets unless it wrote the field — and what every job claimed
   * by a runner older than this field gets, in the one direction that is safe to be wrong
   * about.
   *
   * Validated with the closed set rather than `z.array(z.string())`, for the reason
   * `egress` gives one field up: a name this build does not recognise has no safe
   * interpretation. `linear-staging` would either be dropped (a worker that silently loses
   * its connection) or honoured as an unknown app (a host table lookup that returns
   * nothing, one refactor away from returning something). A closed set refuses the claim
   * and says which names exist.
   */
  connections: z.array(z.enum(CONNECTED_APPS)).min(1).optional(),
  /**
   * That this worker exists to make the project runnable rather than to change it
   * (§4.3, ADR-0016). Absent on every ordinary worker, and on every job claimed by a
   * runner older than this field — which is the same value and the safe direction, since
   * absent means "hold this to the ordinary modifier gate".
   *
   * A closed set rather than `z.string()`, for the reason `connections` gives two fields
   * up: this one decides which gate a patch is judged by, so a name this build does not
   * recognise has no safe interpretation. Refusing the claim is the only honest answer.
   */
  bootstrap: z.enum(BOOTSTRAP_KINDS).optional(),
  /**
   * What this run answers to, as a person writes it: `HEI-35`, or `owner/repo#42`.
   *
   * For the branch name, and nothing else. Absent on a scheduled run and on a manual
   * trigger, because neither came from a ticket — and a branch for one of those falls
   * back to naming the worker, which is what every branch did before.
   *
   * The ledger's `externalKey`, not its `externalId`: the id is a Linear UUID, and a
   * branch named after a UUID is the problem this field exists to fix.
   *
   * **Not trusted.** It is whatever the tracker returned as an identifier, carried through
   * a poll and a database column, and it reaches `git push` as part of a ref — so it goes
   * through the same allowlist as everything else `branchFor` builds from.
   */
  ticket: z.string().optional(),
  /**
   * The pull request this job is a revision of (§4.13, ADR-0009).
   *
   * Absent on every ordinary job, which is the safe direction and what a runner older
   * than this field sees: without it a run publishes a new branch and opens a new pull
   * request, which is what every run did before revisions existed.
   *
   * Present, it changes three things at once, and they only make sense together: the
   * workspace is pinned to `headSha` instead of the project's default branch, the patch
   * is pushed to `branch` instead of a freshly minted one, and the result is said on the
   * pull request rather than opened as a second one.
   *
   * `headSha` is the commit the review was written against, not "the branch tip now".
   * Those differ when somebody pushes between the poll and the claim, and the difference
   * has to be detectable: revising a commit the reviewer never saw, and then
   * fast-forwarding over whatever they pushed, is how an agent silently reverts a human's
   * work. The publish refuses rather than guesses.
   */
  changeRequest: z
    .object({
      /** `owner/name`, as the source polled it. */
      repo: z.string(),
      number: z.number().int().positive(),
      /** The pull request's head branch — what the patch is pushed to. */
      branch: z.string(),
      /** The commit the review was written against. */
      headSha: z.string(),
      /**
       * The label that admitted this request, removed from the pull request once the
       * revision lands (§4.13).
       *
       * Carried rather than looked up, because the publisher is on the runner and the
       * label is in the source's block of a config.yaml on the control plane. It is also
       * the honest shape: the label this job must clear is the one that *admitted this
       * job*, not whatever the source happens to be gated on by the time it finishes.
       *
       * Optional, so a job claimed from a build that did not send it still publishes —
       * it simply leaves the label alone, which is what every revision did before.
       */
      label: z.string().optional(),
      /**
       * What was asked for, structured — the same comments the brief renders as prose.
       *
       * ### Why both, when the brief already carries them
       *
       * The brief is for the agent to *read*. This is for it to work with: a file it can
       * grep for a path, sort by file, or feed to a script, rather than a block of text
       * in a prompt it has to re-parse by eye.
       *
       * ### Why they travel on the job rather than being fetched
       *
       * The runner could ask GitHub, and that was the other design — a read-only token
       * spliced into the sandbox so the agent reads the pull request live. It was built
       * and abandoned for a reason worth recording: `api.github.com` is already on the
       * *standing* allowlist, so making it a connection host would have routed every
       * worker's existing unauthenticated GitHub read down the connection path and
       * refused the ones that had not declared it. A capability every worker has today,
       * taken away to give a credential to one.
       *
       * The control plane already holds these comments — it polled them to decide this
       * job existed. Sending them is a field on a payload that was already travelling,
       * and `.ogun-in/upstream.json` is the precedent: this is how a stage hands the next
       * one its input in this system.
       *
       * Optional, so a job from a build that did not send it still runs on the brief
       * alone, which is what every revision did before.
       */
      comments: z
        .array(
          z.object({
            id: z.string(),
            author: z.string(),
            body: z.string(),
            createdAt: z.string(),
            kind: z.enum(['review', 'issue', 'inline']),
            state: z.string().optional(),
            path: z.string().optional(),
            line: z.number().optional(),
            startLine: z.number().optional(),
            side: z.string().optional(),
            hunk: z.string().optional(),
            outdated: z.boolean().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
  /**
   * The pull request this job is a **review** of, and `changeRequest`'s deliberate
   * opposite number.
   *
   * Two fields rather than a `changeRequest` with a mode, because the two carry different
   * permissions and a shared field would carry them behind the same name. `changeRequest`
   * present means "push to this branch"; this means "say something on this pull request".
   * The pull request under review is routinely **not Ogun's**, so a reviewer's job
   * reaching the publisher as a `changeRequest` would be a force-push over a stranger's
   * branch on the strength of a field nobody looked at twice.
   *
   * The field name is therefore the permission: `publishPatch` reads `changeRequest` and
   * nothing else, and `publishReview` reads this and nothing else. A reviewer also runs
   * on a read-only mount and produces no patch, so the publish path is unreachable for a
   * second, independent reason — but the field split is the one that survives somebody
   * configuring a reviewer with the wrong permission profile.
   *
   * Absent on every ordinary job and on every job claimed by a runner older than this
   * field, which is the safe direction: without it nothing is posted anywhere.
   */
  review: z
    .object({
      /** `owner/name`, as the source polled it. */
      repo: z.string(),
      number: z.number().int().positive(),
      /** The pull request's head branch, for the sentence a person reads. */
      branch: z.string(),
      /**
       * The commit this round was keyed to, and what the workspace is pinned at.
       *
       * The exact tree, not "the branch tip now". A review names a commit — the comment
       * says which one — and reviewing a tree nobody keyed this round to would mean the
       * round the bound counted and the code actually read are different things. If the
       * commit is gone because somebody force-pushed, the run refuses and the next poll
       * keys a fresh round on the new head.
       */
      headSha: z.string(),
      /**
       * Which round this is, and the bound it was judged against — both decided by
       * `admitsReview` on the control plane and carried rather than recomputed.
       *
       * The runner needs them because the comment it posts names them, and because the
       * last round's comment has to say it is the last (`reviewComment`). Recomputing
       * them here would mean a count the runner cannot make: the ledger is in a database
       * this process never opens, and by claim time this job's own row is part of the
       * count.
       */
      round: z.number().int().positive(),
      maxRounds: z.number().int().positive(),
    })
    .optional(),
  timeoutMs: z.number().int().positive(),
  skillRef: z.string(),
  verify: z.unknown().optional(),
  attempt: z.number().int().nonnegative(),
})
export type ClaimedJob = z.infer<typeof claimedJobSchema>

export const claimResponseSchema = z.object({
  jobs: z.array(claimedJobSchema),
  /**
   * Ask this runner to probe its harnesses again before its next claim.
   *
   * On the *response* because a runner is not addressable: it connects outward, there is
   * no inbound route to it, and this is the only moment the control plane gets to say
   * anything to a specific machine. A dedicated endpoint would need the runner to be
   * reachable, which is the one thing it is not.
   *
   * Optional, so an older control plane that never sends it reads as "no" rather than as
   * a malformed response — the same rule the claim's own optional fields follow.
   */
  reprobeModels: z.boolean().optional(),
})

export const eventBatchSchema = z.object({
  runId: z.string(),
  events: z.array(runEventSchema).min(1),
})

/** Sent once the runner knows what it actually resolved — sha, session, model. */
export const runStartedSchema = z.object({
  runId: z.string(),
  repoSha: z.string().optional(),
  sessionId: z.string().optional(),
  runtime: z.string().optional(),
  model: z.string().optional(),
  skillVersion: z.string().optional(),
})

export const gateResultSchema = z.object({
  name: z.string(),
  method: z.enum(['tool', 'agent']),
  passed: z.boolean(),
  detail: z.string().optional(),
  /**
   * Whether this lens reached a verdict at all — the split `VerifyOutcome.tests` and
   * `VerifyOutcome.review` already make, said on the gate itself so that the control plane
   * can read it (principle 6).
   *
   * It exists because `passed: false` carries two unrelated facts. "I read the diff and
   * refuse it" is a verdict about the work; "I never produced a verdict" is a fact about
   * the lens, and `finalizeRun` has to tell them apart to decide whether a run is
   * `changes-requested` or `unproved`. Those facts travel inside the runner on
   * `review.ran`, and that structure stops at the wire: `runReportSchema` carries a flat
   * list of gates, so without this the distinction is thrown away at exactly the boundary
   * where the outcome is decided.
   *
   * On the gate rather than as a `review:` block beside `change:`, deliberately. The
   * alternative is a per-lens field in the report plus a control plane that knows which
   * gate happens to be the review one — the arrangement `change.testsRun` is documented as
   * avoiding, because "reading a lens by name here would make the control plane
   * responsible for knowing which gate happens to be the test one, and a renamed lens
   * would silently start writing nulls". A gate that says so itself needs no such
   * knowledge, and the day the tests lens wants the same distinction it sets the same
   * field rather than adding a second one.
   *
   * **Absent means a lens that did not say, and is read as having reached a verdict.**
   * Every lens before this field existed reached one, every runner older than it reports
   * none, and the two readings are not symmetric: taking silence for "inconclusive" would
   * quietly turn every ordinary refusal into an `unproved` run that counts against
   * nothing. So only an explicit `false` moves an outcome, which is the direction that
   * keeps refusing.
   */
  ran: z.boolean().optional(),
})
export type GateResult = z.infer<typeof gateResultSchema>

/**
 * What a modifier run did to the tree (§4.4).
 *
 * Reported for every modifier run that got as far as looking, including the ones that
 * changed nothing — `filesChanged: 0` with no `patchRef` is the record of "it ran and
 * decided nothing needed doing", which is a different fact from no record at all
 * (principle 6).
 *
 * `patchRef` is a host path, not the patch: blobs live on disk with a pointer in
 * postgres. `branch` and `prUrl` are deliberately absent — the runner cannot know either,
 * because both are produced host-side after the container has exited (ADR-0005), and a
 * runner that proposed a branch name would be guessing at the publisher's collision
 * handling.
 */
export const runChangeSchema = z.object({
  baseSha: z.string(),
  filesChanged: z.number().int().nonnegative(),
  patchRef: z.string().optional(),
  /**
   * Whether the project's suite actually executed against this tree, and whether it was
   * green. Two fields rather than one tri-state boolean because they answer different
   * questions and only one of them is about the code: `testsRun: false` says nothing was
   * proved, `testsPassed: false` says something was disproved.
   *
   * Absent — not false — when there is no test outcome to report at all: a run recorded
   * before this gate existed, or one whose patch could not be extracted. `null` in the
   * column means "nobody said", and a publisher reading it as "the tests did not pass"
   * would be right by accident rather than by evidence (principle 6).
   */
  testsRun: z.boolean().optional(),
  testsPassed: z.boolean().optional(),
})
export type RunChange = z.infer<typeof runChangeSchema>

/**
 * The single write that ends a run. Outcome, findings, and coverage land in one
 * transaction — partial findings from a crashed run are worse than none (§5.1).
 */
export const runReportSchema = z.object({
  runId: z.string(),
  outcome: z.enum(RUN_OUTCOMES),
  detail: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  usage: z
    .object({
      inputTokens: z.number().int().nonnegative().optional(),
      outputTokens: z.number().int().nonnegative().optional(),
      costCents: z.number().int().nonnegative().optional(),
    })
    .optional(),
  /**
   * How many times the agent was delivered to before this run ended (§5.2's rounds).
   *
   * One for everything that is not a modifier, because retry is a modifier concept. For a
   * modifier it is the whole of the retry loop's ledger: `gates` carries only the last
   * round's verdict — it has to, or a run that was retried and then passed would derive
   * down to `changes-requested` — so without this a run that succeeded first time and a
   * run that succeeded on its second attempt are the same row (principle 6). The rejected
   * round's own reason, and the reason there was or was not another one, are on the
   * timeline where they happened.
   *
   * Optional rather than defaulted to 1, so `null` in the column keeps meaning "a runner
   * that predates the retry loop said nothing" rather than claiming a count nobody
   * reported.
   */
  rounds: z.number().int().positive().optional(),
  gates: z.array(gateResultSchema).default([]),
  /** Absent when the gate failed or the run errored before producing output. */
  findings: findingsDocumentSchema.optional(),
  /**
   * What the runner read off the disk about the findings above, and about the dismissals
   * already standing against this project (§4.11).
   *
   * Two arrays rather than fields inside `findings`, because `findings` is the agent's
   * document and these are not the agent's to write. The runner computes both from the
   * workspace after the container has exited; nothing inside the sandbox contributes to
   * either, and the control plane refuses to take a basis or a basis check from anywhere
   * else. A dismissal an agent could re-anchor is a dismissal an agent could use to
   * silence a finding about its own work.
   *
   * Optional rather than defaulted, because a runner that predates re-adjudication sends
   * neither and that is a fact worth keeping shaped like one. Absent and empty mean the
   * same thing to `finalizeRun` and it is not a pass: a dismissal with no check against it
   * stands on nobody having looked, and every suppression it produces says so.
   */
  evidence: z.array(findingEvidenceSchema).optional(),
  dismissalChecks: z.array(dismissalCheckSchema).optional(),
  /** Only a modifier reports one. Absent for a reviewer, which produces no diff. */
  change: runChangeSchema.optional(),
  coverage: z.object({
    outcome: z.enum(COVERAGE_OUTCOMES),
    reason: z.string().optional(),
  }),
  artifacts: z
    .array(z.object({ kind: z.string(), ref: z.string(), bytes: z.number().optional() }))
    .default([]),
})
export type RunReport = z.infer<typeof runReportSchema>

/**
 * The second write about a modifier run, and the only one the runner makes after its
 * report: the branch that now exists on the remote and the draft pull request opened for
 * it (ADR-0005).
 *
 * Separate from `runReportSchema` rather than folded into it, because the two facts are
 * established at different times and one of them can fail on its own. The report is what
 * the run did; publishing is what the host managed to do with it afterwards, and a report
 * that carried an empty `branch` would be indistinguishable from a report sent before the
 * publisher existed. Filling the columns in a second call means a run whose publish was
 * refused, or whose push failed, keeps a `changes` row with a null `branch` — which reads
 * as "this work exists and is not published", and is exactly the state a retry starts from.
 */
export const runPublishedSchema = z.object({
  runId: z.string(),
  /**
   * Fully qualified is not wanted here; this is the short name, and it is now named after
   * the work — `share-a-document-by-email`, where it used to be `ogun/fixer/3f2a`.
   */
  branch: z.string().min(1),
  /**
   * The commit the publisher put on that branch.
   *
   * Optional, so a runner older than this field still publishes — it simply records no
   * head, and `changes.head_sha` says why that matters: without it, a later re-run of the
   * same job cannot prove the branch is still where Ogun left it and refuses to push
   * rather than force over somebody's work. The safe direction for a missing value.
   */
  headSha: z.string().min(7).optional(),
  prUrl: z.string().min(1),
})
export type RunPublished = z.infer<typeof runPublishedSchema>

/**
 * What a job already published to one branch — the second control-plane fact the
 * publisher needs, and the one that makes a re-run safe.
 *
 * Branch names stopped being unique when the run id came off them, so a re-run of a job
 * mints a name that already exists on the remote. Pushing to it means `--force`, and the
 * only thing that licenses a force-push is proof the ref is exactly where Ogun left it:
 * this job's own `changes` row, with the head it recorded.
 *
 * **Job-scoped, where `branchLookupSchema` is project-scoped**, and the scope is the
 * safety property. "Some run of this project published this branch" is the cap's
 * question; it must not license an overwrite, because two different workers can pick the
 * same name from the same commit subject. The route derives the job from the run id, so a
 * runner cannot widen its own scope.
 */
export const priorPublishResponseSchema = z.object({
  /** Absent when this job has published nothing to that branch. */
  publish: z
    .object({
      branch: z.string(),
      /** Null for a row written before `changes.head_sha` existed. */
      headSha: z.string().nullable(),
      prUrl: z.string().nullable(),
    })
    .optional(),
})

/**
 * "Of these branches, which ones did this project record publishing?" — the runner's way
 * of reaching a control-plane fact it cannot compute (ADR-0004, ADR-0009).
 *
 * The open pull request cap used to be answered entirely on the runner: list what is open
 * on the remote, keep the ones whose head branch starts with `ogun/`, count them. The
 * prefix is a convention, so that count included a human's `ogun/wip` and a cap that
 * counts somebody else's branch is a cap that stops Ogun for somebody else's work. The
 * branch Ogun published is in `changes.branch` — on the control plane, which holds the
 * database, while the credential that can list open pull requests is on the runner.
 *
 * So the question is split rather than either half moved. The runner reads GitHub live
 * (the cap must stay live — merging one has to make room immediately) and sends the head
 * branches here; the control plane does the join and sends back the subset it recorded.
 * Rejected: shipping the project's recorded branches down on the claim, which grows with
 * every night the factory runs and would mirror a growing list to answer a question about
 * at most a hundred names.
 *
 * Scoped to a **run** rather than to a project, like `/published` beside it, so the
 * project is derived from the run the runner already holds instead of named by the
 * runner. A runner cannot ask about a project it was not given work for.
 *
 * POST for a read, which is the one awkward part. A hundred branch names do not belong in
 * a query string — several carry `/`, and GitHub's own ref rules allow more — and a body
 * is the shape that does not need escaping twice. Nothing is written.
 */
export const branchLookupSchema = z.object({
  runId: z.string(),
  /**
   * Head branches of the pull requests open right now, as GitHub spells them.
   *
   * Bounded at 200 because the caller reads at most `gh pr list --limit 100`, and an
   * unbounded list is an unbounded `IN` clause that a runner can ask for. Twice the
   * expected ceiling, so the limit is a guard rather than a thing to tune.
   */
  branches: z.array(z.string().min(1)).max(200),
})
export type BranchLookup = z.infer<typeof branchLookupSchema>

/**
 * The answer: the subset of what was asked about that this project recorded.
 *
 * A subset rather than a count, for the reason `recordedBranches` returns a set — and so
 * that a caller which wants to say *which* branches it is counting can. Parsed with a
 * schema on the runner for the reason `claimResponseSchema` is: a control plane that
 * answered something else must not be read as agreeing.
 */
export const branchLookupResponseSchema = z.object({
  recorded: z.array(z.string()),
})

export const triggerRunSchema = z.object({
  projectSlug: z.string().min(1),
  worker: z.string().min(1),
  prompt: z.string().optional(),
})
