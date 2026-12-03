---
status: accepted
---

# The runner publishes, and reports before it does

ADR-0005 settled that the container never pushes and that the branch and draft PR happen
host-side. It did not settle *which* host process does it, when, or how the credential
gets there. Those three are this file, and they are decided together because each one
makes the next one cheap.

**The publisher is `packages/runner/src/publish.ts`** — the mirror of `patch.ts`, in the
same package, running in the same process as the job that produced the patch. Extraction
writes an mbox to the runner's own disk and the runner is the process co-located with the
repositories; a publisher anywhere else would need both of those shipped to it. The
control plane is the thing ADR-0001 wants to be able to move to a VPS, and a control plane
that has to hold every project's checkout and every runner's scratch directory cannot
move anywhere.

**It runs automatically when a job finalizes, and it reports first.** The runner sends its
report, reads back the outcome the control plane *recorded*, and only then publishes:

```
extract patch → cp.report(...) → outcome === 'dispatched'? → worktree → am → push → PR
                                                            → cp.published(branch, url)
```

Publish-then-report fails in the direction nothing recovers from. The push and the pull
request are on GitHub; if the report then fails — control plane restarting, token expired,
network gone — there is a live pull request with no `changes` row, no run outcome, and
nothing in the database that knows either exists. This order fails to a `changes` row with
a null `branch`, which is a state the schema already has a name for and the run page
already shows: work that exists and is not published. Visible, inspectable, and the state a
retry would start from anyway.

Reporting first also puts the gate in the right place. `finalizeRun` derives a
`dispatched` run whose verify gate failed down to `changes-requested`; the outcome the
runner *proposed* is exactly the claim the gate exists to overrule, so the publisher reads
the recorded one.

[amended] **The draft goes up in the middle of the round, and what waits for the report is
the handover.** The superseded phrase is *"it reports first"* read as "nothing reaches
GitHub before the report". The new order, settled by the product owner:

```
implement → tests lens  GATE → push + gh pr create --draft → review lens
                                     ↑ refused: another round, same branch
          → cp.report(...) → recorded === 'dispatched'? → gh pr ready
                           → cp.published(branch, url, headSha)
```

The reason it does not contradict the paragraphs above is that **a draft is not a claim**.
Those paragraphs protect two things, and both still hold. The ordering protects against a
pull request the database has never heard of: the `changes` row is still written by the
report, the branch is still recorded after it, and `POST /api/runs/:id/published` now
refuses a run that has not reported — so the rule is enforced by the control plane rather
than observed by the runner. And reporting first puts the gate in the right place: the
decision the gate exists to overrule is "this work is ready to read", which is
`gh pr ready`, and that is taken from `result.outcome` after the report exactly as the
publish used to be.

What moved is the artefact, and only for the path that would otherwise open a *new* pull
request — a revision publishes after the report as it always did, because its pull request
already exists and pushing to it early would tell a waiting reviewer they had been answered
by work that was about to change again.

What it costs is a window: between the push and the report, a pull request exists that no
row describes. It is bounded by the review and any retry round rather than by milliseconds.
Three things make it survivable. The pull request body names the run. A crash reports the
patch and the branch together rather than dropping both, so the row is filled in on the way
out. And a branch Ogun published but did not record would otherwise block every re-run of
that job, which is why `error` is one of the outcomes the publish route accepts.

What it buys is the whole point: the review improves the work instead of withholding it.
Before this, a patch the review lens refused became `changes-requested` and **no pull
request ever existed** — the agent's commits died in a scratch directory and the morning's
artefact was a sentence saying somebody's patch needed work, with nothing to read. Now the
refusal is a round that pushes to the same branch, and a run that never passes review ends
with a draft carrying the review's own words. `changes-requested` is still the recorded
outcome, and it now means "a draft is waiting for you" rather than "nothing happened" —
which is what the Runs page and the run page were changed to say.

**The credential reaches it through one two-method interface**, `PublishRemote`: count the
pull requests already open under the `ogun/` branch prefix, and get one branch to the
remote with a draft pull request on it. Everything else — every gate, the scratch worktree,
`git am`, the branch name, the PR body — is ordinary local work that needs no secret. There
is one implementation, `githubCli`, shelling out to the host's `git` and `gh`.

[amended, twice over] **It is a six-method interface, and the counting method no longer
counts.** The superseded phrase is *"one two-method interface: count the pull requests
already open under the `ogun/` branch prefix"*; the count went to four and then to six, and
the first method changed shape. `countOpenPullRequests({ repo, branchPrefix })` is now
`openPullRequestBranches({ repo })` — unfiltered head branches, with whose they are decided
against `changes.branch` rather than against a name (see the PR cap bullet below) — and
`headOf` was added beside it because branch names stopped being unique. Both changes point
the same way: a method on this seam should report what the remote *says* and have no opinion
about ownership, since ownership is a database question and this is the half of the system
that cannot ask one. The method count changed in the direction this record predicted it
would. `comment` says something on a pull request;
`revise` puts commits onto one that already exists. Saying something on a pull request
is a third write to the same remote with the same credential, so it belongs on the seam for
exactly the reason the next-to-last bullet below rejects an ambient `gh`: a caller reaching
for `gh pr comment` where it stood would scatter the credential's shape and make the
installation-token implementation a rewrite rather than a file. The one new input that
reaches a command line — a pull request number — is proved to be a positive safe integer
before it becomes argv, which is `branchFor`'s argument about branch names applied to it:
`gh pr comment -5` is an option and not a pull request, and `--` is not something `gh`
promises to honour in front of a positional.

~~**Nothing calls `comment` yet, and that is a decision rather than an unfinished edge.**
`publishPatch` does not use it, and a test asserts that it does not — on the publishing
path and on the refusing path both, because the tempting wiring is the refusal ("tell them
why there is no pull request") and a refused modifier run has no pull request of ours to
comment on. A declined run never reaches the publisher at all. The one job kind that
arrives with an existing pull request is a `change-request` — a pull request somebody asked
Ogun to revise — and its number does not reach the runner: `claimedJobSchema` has no field
for it and `requestBrief` renders it into attacker-authored prose inside the agent's prompt,
which will never be parsed back out. Wiring it is a change to the job wire and a decision
about the artefact, not a change to `publish.ts`.~~

[superseded] **`comment` has one caller: a revision.** The paragraph above is struck
rather than edited, because it was right about everything except how long it would last,
and the change it named is the change that happened — `claimedJobSchema` grew
`changeRequest: { repo, number, branch, headSha }`, carrying the number as far as the
runner without going near `requestBrief`'s prose. The structured field exists precisely so
that nothing has to be parsed back out of a prompt an outsider wrote.

Its two other claims still stand and are still the reason there is exactly one caller: a
refused modifier run has no pull request of ours to comment on, and a declined run never
reaches the publisher. Posting on somebody's pull request remains a side effect a caller
decides to want.

[amended] **`comment` has two callers: a revision, and the review that approved an
ordinary publish.** The superseded phrase is *"the reason there is exactly one caller"*.
What that sentence was actually stating is a condition rather than a count — a caller
comments when it has a pull request of Ogun's in front of it and something about it a
reader cannot otherwise see — and the condition is met twice now. The verify gate's agent
lens reads the diff and can refuse it (§4.10); when it does not, the patch is published and
the review that let it through used to reach `runs.detail` and nowhere else. That is the
same argument this project already accepted for a decline's reason: a judgement nobody can
see may as well not have happened, and the pull request is where the person it was written
for is standing.

Three properties of the second caller are worth recording, because each is a way it could
have been got wrong. It runs **after** `publish` returns, since there is nothing to comment
on until GitHub has made the pull request — the mirror of the revision path, where the
comment is a claim about a push and so follows it. A **failure cannot fail the publish**:
the branch is pushed and the pull request is open by then, so a comment that does not
arrive becomes `Publication.warning`, exactly as a label that cannot be removed does, and
the review is still readable on the run timeline. And it says **nothing at all** for a
worker that declared no `review` expectation or whose reviewer reached no verdict
(`GateResult.ran === false`) — a line reading "no review was configured" on every pull
request is noise that teaches people to stop reading, and a reviewer that never answered
must not be reported as having approved anything.

The pull request *number* the seam needs is derived from the url `publish` returns rather
than added to that method's result. The number is a pure function of a value the seam
already promises, so parsing it in the publisher keeps it testable with no credential and
spares every future implementation one more thing to remember; widening `comment` to accept
a url instead was rejected, because that would dissolve the positive-integer guard that
keeps `gh pr comment -5` from being read as an option.

What the record did not anticipate is that the artefact decision would move the *other*
methods too. A revision does not open a pull request — the one being revised is the
answer — so `publishPatch` splits at the end: `revise` moves the branch, then `comment`
says what changed. In that order, because a comment is a claim about the branch, and the
one situation this guards against (somebody pushing mid-run) is exactly when a person is
reading the thread. The push uses `--force-with-lease=<branch>:<headSha>`, so the refusal
is git's and is atomic; the pipeline's earlier check is a courtesy that saves an agent
twenty minutes and is not load-bearing.

**A second implementation is expected, and the condition is named: a runner that is not
the machine you are sitting at.** `gh`'s credential is a person's, it is long-lived, and it
reaches every repository that person can. That is a fair trade while the runner is your own
laptop and the blast radius is your own account; it is the wrong posture the day a runner
is a box in a cupboard, for the same reason ADR-0005 gives about unattended 3am runs. The
replacement is a short-lived, repo-scoped GitHub App installation token. A third — a
credential-injecting proxy, so the runner holds nothing at all — is ADR-0005's argument
about the container applied one level out, and has no condition yet.

## Considered Options

- **Publish from the control plane.** Rejected — the patch is on the runner's disk and the
  checkout is on the runner's machine, so this moves both across the boundary ADR-0001
  drew, and does it for the one component that is meant to become remote. It also puts a
  GitHub credential on the process that already holds the database and every runner's
  enrolment token.
- **A separate `ogun publish` command a person runs.** Rejected as the *default*, not as an
  idea. A factory whose output waits for someone to remember a command is a factory that
  produces a scratch directory of unpublished patches. The gates are the review here; the
  pull request is a draft precisely so that "a human looks at it" happens after it exists,
  where GitHub is already good at it.
- **Publish first, then report.** Rejected — see above. Every failure mode is an orphan
  pull request the database has never heard of.
- **Fold `branch` and `pr_url` into the run report.** Rejected — they do not exist yet when
  the report is sent, and sending an empty branch is indistinguishable from a report
  written before the publisher existed.
- **Ambient `gh` at every call site.** Rejected — that is what `claude-sandbox` does and
  what ADR-0005 refused for the container; refusing it there and scattering it here would
  leave the credential's shape undiscoverable and make the installation-token version a
  rewrite instead of a file.
- **A full provider abstraction — GitHub, GitLab, Gitea behind an interface.** Rejected —
  two methods with one implementation is a seam; the same two methods with a factory, a
  registry and a config key is a framework for a second provider nobody has asked for. The
  seam is where the credential is, not where a hypothetical forge is. [amended: three
  methods now, per the amendment above. The count is not what this argument rests on — a
  method is admitted because it needs the credential, which is why `comment` is here and
  why nothing else has arrived.]
- **Rebase onto the current default branch before opening the PR.** Rejected — a pull
  request from a slightly stale base is what every human contributor opens, and resolving
  conflicts unattended at 3am against a tree nobody reviewed is not a thing this should be
  able to do.

## Consequences

- **A `changes` row is still not a work queue.** The publisher selects on the run's
  terminal outcome being `dispatched` and on `tests_passed === true`, because a row exists
  for a gate-failed run, for a run whose patch was too large to extract, and for a run that
  changed nothing.
- **`tests_passed` null and false are refused differently.** Null means nobody said —
  recorded before the gate existed, or the patch was unextractable — and refusing on the
  absence of evidence is not the same act as refusing on evidence (principle 6). Both
  refuse; the reasons are different sentences and the tests assert that they are.
- **The PR cap is `policies.maxOpenPullRequests`, default 3** (ten, since the draft moved
  in front of the review — see the amendment at the end of this bullet), counted live against open
  pull requests whose head branch starts with `ogun/` (ADR-0004). By branch prefix and not
  by author, because the three credential implementations authenticate as three different
  identities and a cap counted by author would silently start counting nothing. `0` is
  valid and useful: it stops publishing without stopping modifiers.

  [amended] **Counted against the branches Ogun recorded publishing, not against a branch
  prefix.** The superseded phrase is *"whose head branch starts with `ogun/`… By branch
  prefix and not by author"*. What that reasoning got right was the rejection: author is
  the fact that *moves*, and a cap counted by author would start counting nothing the
  first time the credential implementation changed. What it got wrong was treating the
  prefix as the only alternative. `git push origin HEAD:ogun/wip` costs a colleague
  nothing, and then the cap counts their branch and refuses to publish Ogun's work on
  account of somebody else's — and the revision source had the same hole pointing the
  other way, where a labelled pull request on `ogun/looks-real` got force-pushed over.

  [amended] **The default is ten.** The superseded phrase is *"default 3"*. Three was
  chosen while a pull request only existed once the whole gate had accepted the patch, so
  it counted finished proposals waiting on a person. The same number now also counts every
  patch a review is still arguing with, including the one this run is about to add — and
  holding it at three would refuse to publish work for the length of somebody else's
  review, which is the throttle jamming shut rather than being loose. Ten, because the
  number a person cares about has not changed: a morning with ten drafts on it is still a
  morning worth noticing, and the mid-review ones clear themselves within the night.
  `policies.maxOpenPullRequests` in a project's own config still wins, and `0` still stops
  publishing without stopping modifiers.

  The third option is the record. `changes.branch` is written by this publisher after a
  push succeeds and by nothing else, so it is a fact about what Ogun *did*: no credential
  change moves it and no stranger can forge it. The read stays live, as this record
  requires — the question is now "of the pull requests open right now, how many are on a
  branch this project recorded?", which is a join across a boundary neither side can cross
  alone. The runner lists the open head branches with the credential and posts them to
  `POST /api/runs/:id/branches`; the control plane does the join and returns the subset.

  Two asymmetries fall out of it, and they are deliberate opposites. A branch with **no
  record** is not counted, because the cap is a throttle rather than a boundary and
  refusing to publish work that passed every gate on account of a missing row is worse
  than being briefly loose; the revision filter makes the opposite call, because what it
  would be wrong about is force-pushing over a stranger. A control plane that **could not
  be asked** establishes no cap at all, and nothing is published on a guessed cap — the
  same answer this record already gives for a config blob it could not read. An absent
  record is evidence; an unreachable database is not.
- **The policies are read from the blob at the pinned base**, like `tests.command` already
  is. The workspace is a tree the modifier can write, and a cap a patch can raise is not a
  cap. An unreadable config refuses rather than falling back to the defaults.
- **Branch names are built, never passed through.** `ogun/<worker>/<run>`, out of an
  allowlist, re-checked against a shape before use. Nothing here goes near a shell, so the
  quoting attack is already dead; argument injection is not — a ref beginning with `-` is
  an option to git, and `--upload-pack=<command>` on a push is arbitrary code.

  [amended] **The name is the ticket key and the first commit's subject, slugified: no
  prefix, no run id.** The superseded shape is `ogun/<worker>/<run>`. Once the cap and the
  revision filter read the record (see the amendment above), the prefix had no job left —
  it was never evidence, and a marker that is not evidence is noise in a branch list.
  `hei-35-share-a-document-by-email` tells a reader what the branch is for and what to
  search for; `ogun/implement/3f2a9c1d` told them which of two modifiers ran, which is on
  the pull request, and a run id, which is in the database.

  The ticket leads because it is the thing somebody searches for, and it arrives as
  `claimedJobSchema.ticket` — the emission ledger's `externalKey`, selected at the claim.
  A run with no ticket (a schedule, a manual trigger) is just the blurb; one with neither
  readable falls back to the worker's name, which is what every branch used to be.

  **Built, never passed through, still holds — and it is doing more work now.** This
  record's own next clause said a branch derived from something an agent wrote was "one
  feature away". This is that feature. The subject is agent-authored and the ticket came
  from a tracker through a database column, so neither is project config a person
  committed; they are joined and put through one allowlist, so there is a single place a
  hostile string can become a ref. The shape got *stricter* rather than looser — one path
  component, no `/` at all, since the separators went with the prefix. The end-to-end test
  commits `--upload-pack=touch <canary>` as a subject and asserts the canary is absent.

  Two things leaned on the prefix and each needed its own answer. **"Never push to the
  default branch"** was true by construction, because a ref under `ogun/` is not `main`;
  it is now a comparison of the minted name against the project's default branch — which
  is how `publishPatch` already wrote it, for the one case the construction missed, and is
  strictly more correct than the shape it replaces. **Uniqueness** was the run id's job,
  and re-running a failed job now mints a name that exists. `publish` pushes without
  `--force`, so the publisher asks the remote whether the branch is there and the control
  plane whether *this job* published it and at which commit (`changes.head_sha`, through
  `GET /api/runs/:id/prior-publish`). Ours and untouched is updated in place under
  `--force-with-lease`, reusing `revise`; everything else refuses and names the branch.
  Rejected: a lease against whatever the remote currently reads, which is atomic but
  proves nothing — it accepts a push that happened before the publisher looked, which is
  exactly the human commit worth not destroying. Rejected too: minting `name-2`, which
  answers a question nobody asked and leaves two pull requests for one job.
- **The same git hardening as extraction.** `git am` runs hooks and refreshes the index,
  and a worktree shares `.git/config` and `core.hooksPath` with the repository it came
  from. `GIT_ENV`'s blanking of the host's global config is deliberately *not* applied to
  the push, because that is where `gh auth setup-git` writes the credential helper.
- **Commit messages are not sanitised, and cannot be.** The PR body puts them inside a
  code fence sized to their content, so `Closes #12` and `@mentions` in agent prose do not
  close tickets or notify people from the body. GitHub also scans commit messages
  themselves on merge, and rewriting those would destroy the artefact. **That gap is
  real and reportable**; this ADR does not settle it.

  [amended] It is now closed on the only side it can be. Nothing rewrites a commit
  message — that part stands — but the verify gate's `commit-message` lens (§4.10) refuses
  the patch outright when one carries a closing keyword, so the pull request is never
  opened. Refusing rather than warning, because a warning records the harm without
  preventing it and the harm lands weeks later on somebody who never saw the run; and not
  retryable, because the only repair is rewriting history, which extraction refuses for
  the reasons above. `@mentions` are deliberately still not checked: a handle and a scoped
  package name (`@ogun/core`, which this repository's own commit messages are full of) are
  indistinguishable without asking GitHub, the stakes are a notification rather than a
  closed ticket, and a lens that refused real patches over that would be worse than the
  thing it prevents.
- **Push and pull-request creation are one interface method but two operations**, so
  there is a window in which the branch is on the remote and the pull request is not. The
  run says so on its timeline and the `changes` row stays null, which reads correctly —
  unpublished — but the branch is left behind. Deleting it on failure was rejected: the
  push is the expensive, fragile half, and throwing it away to tidy up would mean a
  transient `gh` failure discards work that had already arrived. Re-running the worker
  produces a new run id and therefore a new branch rather than colliding with it.
- **A runner with no local checkout of a project cannot publish for it.** It could clone
  from the remote and push from that, but the first thing that path would do for the first
  time is push to somebody's default remote, and nothing exercises it. The patch survives
  and the run says so on its timeline; `ogun project add` on that machine fixes it. Not
  settled, just not built.
- **Nothing prunes `scratch/patches/` still.** The publisher is the step that knows a patch
  has been consumed, but the patch is also an `artifacts` row served from the run detail
  page, so deleting it there would break the review surface. Open, and the same gap
  transcripts have.
- **`directPush: true` has no implementation.** Nothing in the publisher can write to a
  branch it did not construct, and the `ogun/` prefix means it never constructs the default
  branch. The policy is checked anyway, against the one case the prefix does not cover — a
  project whose default branch is itself under `ogun/` — so that a direct-push path, if one
  is ever built, finds the gate already in the right shape.
