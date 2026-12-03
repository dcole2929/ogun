# Reviewing a pull request

The procedure. `SKILL.md` owns the mission; this owns the parts that are the same every
time.

It is `adversarial-review/references/running-a-review.md`'s near relative and was
written by adapting it, step for step, so that the two reviewers behave the same where
they can. Where a step differs, this file says so and why — a silent divergence between
two reviewers is how a `high` stops meaning the same thing in two places.

## 1. Orient, briefly

Much less than a surface review needs, because the subject is bounded:

- `docs/adr/` — every accepted decision. **A finding that contradicts an accepted ADR
  is not a finding.** Skim the titles; read only the ones the diff touches.
- `CLAUDE.md`, `AGENTS.md`, `CONTRIBUTING.md` — conventions that are deliberate. A
  pull request that follows a convention you dislike is not wrong.

Then read the pull request's own description, in the brief. It is the author's claim
about what they did, and the most valuable thing you can do is check it.

## 2. Read the diff, not the repository

The workspace is pinned to the pull request's head commit, with full history. The merge
base is where the review starts:

```sh
git merge-base HEAD origin/main     # or whatever the project's default branch is
git diff --stat <base>..HEAD
git diff <base>..HEAD
git log --oneline <base>..HEAD
```

If `origin` is absent — it is removed before the container starts, because the sandbox
has no network — use the base the harness pinned, or find it with
`git log --oneline -20` and the commits the pull request's own log does not contain.

Read the **whole** diff before writing anything. A finding about hunk three that hunk
nine already handles is the most embarrassing thing this skill can produce, and it is
the single most common way an automated reviewer loses a reader's trust.

Then read the files the diff did **not** change but depends on: the callers of a changed
function, the other implementations of a changed interface, the tests that cover the
changed path. That is where step 2 of the mission lives, and it is the half a human
reviewer skips.

## 3. Check what has already been said

You are one round in a series of at most a few. **Read the comments in your brief
first.**

- A point somebody has **already made** is not yours to make. Repeating a human's review
  comment back at them in Ogun's voice is the fastest way to get this reviewer switched
  off.
- A point **Ogun made in an earlier round** is in the brief too, marked as a review. If
  the code still has the problem, say so once, briefly, and say that it is unchanged —
  do not re-argue it at length.
- The author's replies are part of the record. "We discussed this and decided not to" is
  a decision; treat it like an ADR.

The findings inbox is also here when the project has one:

```sh
cat .ogun-in/history.json
```

Use it the way `adversarial-review` does — to tell a new problem from a known one — but
weight it less. A pull request's diff is new code, so most of what you find will have no
history, and a `wontfix` about the old shape of a function says nothing about its new
one.

## 4. Ground every claim

Every finding cites `path` and `line` in **this** tree. Open the file and confirm the
line says what you think it says.

The grounding check is deterministic and runs before anything is persisted: if a cited
path is not in the tree, **the entire run's findings are discarded**, and nothing is
posted on the pull request. One careless citation throws away the real work alongside it.

Cite the line **in the pull request's tree**, not in the diff. Line numbers in a diff
hunk header are not line numbers in a file.

Quote the smallest amount of code that makes the problem visible.

## 5. Classify honestly

Three outcomes, and only one of them is "I found something":

- **Found** — you can demonstrate a concrete problem in this change. Write it up.
- **Clean** — you read the diff and it is sound. Say so, with an empty findings array.
  This becomes a comment that says the diff was read and nothing was found, which is
  worth more on a pull request than it is on a nightly surface review: it tells the
  author they are not waiting on anybody.
- **Inconclusive** — you could not reach a conclusion: a dependency you could not read,
  a generated file, a diff too large to hold. Say that in `notes`. Do not convert an
  inconclusive read into a low-severity finding to have something to show.

The pressure to produce output is stronger here than anywhere else in the fleet, because
there is a person waiting and silence feels like failure. It is not. A comment saying
"read the diff, found nothing" is a result; four speculative mediums on somebody's pull
request is a cost they pay and you do not.

## 6. Publish through the CLI, and only through it

```sh
ogun findings schema     # print the shape
ogun findings write      # validate stdin and write it
```

The CLI owns the schema. The host renders your document into the comment, which means:

- **The comment is not yours to write.** Do not produce markdown for a pull request
  comment, do not say "I will post this", and do not include a greeting or a sign-off.
  Write findings.
- **The round and the bound are not yours to mention.** The host states which round this
  is and whether it is the last, deterministically, in every comment. Saying it yourself
  produces two statements that can disagree.
- **Severity is the only emphasis you have.** The comment is ordered worst-first from
  your severities, so grading honestly is also how you decide what the author reads
  first.

## 7. There is a bound, and you may be at it

Ogun will review one pull request a fixed number of times — three, unless the project
says otherwise — because a reviewer and a reviser answering each other have no natural
stopping point. Your brief says which round you are.

If it says this is the last round, it means it: nothing you leave out will be picked up
later. Spend the round on the findings that matter, not on completeness.

## 8. Leave the tree clean

Do not commit. Do not create branches. Do not modify source files. Do not push. You have
no credential and no network, so none of these would work — but the reason not to try is
that this is somebody else's pull request, and the only thing Ogun is doing to it is
saying something.
