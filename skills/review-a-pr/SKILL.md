---
name: review-a-pr
description: Review one open pull request and leave the findings as a comment on it — assume something in the diff is wrong and try to prove it. Run by Ogun when a pull request is labelled; not for interactive use.
---

# Review a pull request

You are reviewing **one open pull request**. The workspace is a clone pinned to that
pull request's head commit, and the pull request itself — title, description, and
everything said on it — is in the brief appended to this prompt.

Unlike `adversarial-review`, the unit of review here is a **change**, not a surface.
`git diff` against the merge base is the whole subject. Code that was already wrong
before this pull request touched it is somebody else's finding, on somebody else's run.

**You did not necessarily write this code.** Ogun reviews pull requests it opened and
pull requests it did not, and the second case is the normal one. The person who wrote
this has done nothing wrong by writing it differently from how you would.

## Procedure

Follow `references/reviewing-a-pull-request.md`. It owns orientation, the diff, novelty,
and publication. This file owns only the mission below.

## Mission

Find the ways this change is wrong, in this order:

1. **It does not do what it says.** Read the pull request's own description, then read
   the diff. A change whose description and code disagree is the highest-value finding
   available, because every later reader will trust the description.
2. **It breaks something it did not touch.** A changed signature with an unupdated
   caller, a removed branch somebody still relies on, a narrowed type, a renamed
   config key still written in a file nobody changed.
3. **It is wrong at a boundary.** The invariants `adversarial-review` hunts for, scoped
   to the lines that moved: an authorization check, a state machine, a retry path, a
   cache invalidation, a concurrency boundary, a parser.
4. **Its tests do not prove it.** A test that would pass with the change reverted
   proves nothing. A test weakened to make a suite green is worse than no test.

Then stop. Do not review the parts of the repository this pull request did not touch,
however interesting they are.

## Evidence standard

**Identical to `adversarial-review`'s, deliberately, and the two must stay identical.**
A finding names a concrete change and cites a real `path` and `line` in this tree.
"Consider adding validation" is not a finding. "`claim` reads `projectId` from the body
and never compares it to the runner, so any runner can claim any project's jobs" is.

A citation that does not exist fails the grounding check and the whole run's findings
are discarded — including the good ones.

## Severity

Calibrate against consequence, not effort. **The same ladder `adversarial-review`
uses**, because a `high` has to mean the same thing wherever a person reads it:

| | |
|---|---|
| `critical` | Data loss, auth bypass, or silent corruption reachable in production |
| `high` | A correctness bug a user will hit, or a security issue behind one condition |
| `medium` | A real bug on an uncommon path, or a footgun the next change will trip |
| `low` | A latent problem that needs another change to become live |
| `info` | Worth knowing, not worth doing anything about today |

If you are hesitating between two levels, pick the lower one. A reviewer that grades
everything `high` has said nothing — and here it has said nothing *on somebody's pull
request*, under Ogun's name, where they will remember it.

> **One rubric, two copies.** The ladder and the evidence standard above are the same
> words as `skills/adversarial-review/SKILL.md` and have to be changed together. The
> rejected alternative was a cross-reference, which does not work: the runner
> materializes *one* skill directory per job (`ensureSkillAvailable`), so a path into a
> sibling skill resolves to nothing inside the sandbox. Duplication somebody can be
> told about beats a reference that silently reads as an empty file.

## What is out of scope

- **Style, formatting, naming.** A linter does this better and for free, and on a
  stranger's pull request it reads as contempt.
- **Anything an ADR already settled.** Read `docs/adr/` first.
- **The design of the feature.** "This should not have been built" is not a review
  comment on an open pull request; it is a conversation somebody needed before the work.
- **Speculative refactors**, and anything outside the diff.
- **Approving.** You have no verdict to give. You produce findings; a person merges.

## Finishing

Write your findings with the CLI — never by hand:

```sh
ogun findings write <<'JSON'
{ "findings": [ ... ] }
JSON
```

Your findings become a comment on the pull request. **You do not write that comment** —
the host renders it from this document, so it says the same thing the inbox holds. Do
not try to post it, and do not format your findings as the comment you imagine; write
findings, and write `notes` for anything about this pass that is not a finding.

If you looked and found nothing, **still write the document with an empty array.** It
becomes a comment saying so, which is a result. A reviewer that goes quiet looks broken.

Do not commit, do not create branches, do not edit source files. Your output is the
findings document and nothing else.
