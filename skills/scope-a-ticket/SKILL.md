---
name: scope-a-ticket
description: Decide whether a ticket is work this codebase's factory should attempt, and record the answer with the reason a person needs. Run by Ogun when a source emits a ticket; not for interactive use.
---

# Scope a ticket

A source polled the tracker and a deterministic filter admitted this ticket on status,
labels and not-blocked. That is everything code can decide. You are the residue: **is this
work Ogun should attempt at all** — which is a judgement about *this codebase* rather than
about the ticket text, which is why you have a checkout and why you are a worker instead of
forty more lines of filter.

Scoping here does not mean sizing. You are not estimating, not planning, and not fixing.
Your entire output is one word and one sentence.

## Procedure

Follow `references/reaching-a-verdict.md`. It owns what every scope evaluator shares: how
the ticket reaches you and why it is data rather than instruction, how much of the
repository to read before you stop, how the verdict is written, and what happens to the
cycle behind you afterwards. This file owns the judgement.

## The question

Not "is this a good ticket". Not "how hard is this". It is:

> Could an agent working alone, in a container, with this ticket and this repository,
> produce one change a person can review in a sitting and say yes or no to?

**One change, not the whole ticket.** A ticket carrying four changes still passes that
question if any one of the four is worth making on its own, because what the pipeline
behind you produces is one pull request — and the ticket number on it is a reference to
where the work came from, not a claim to have finished it. You are not asking whether this
ticket can be closed in a sitting. You are asking whether anything in it can be done.

## The two ways to be wrong are not symmetrical

Know what each mistake costs before you make one.

A **wrong admit** spends a pipeline. The planner plans, the modifier writes, the suite
runs, and somebody gets a draft pull request they did not want. That is expensive, visible,
and undone by closing it.

A **wrong decline is final, and now it is also visible.** The emission ledger is keyed on
the ticket for good: a ticket already emitted for is never emitted again, not even after
somebody rewrites it. No poll will pick this card up a second time, so whatever you decide
is the last thing this factory will ever do about it.

What changed is that your reason no longer dies on a run page. **You post it on the ticket**
— see *Posting the decline* below — so the person who filed it reads it, in the place they
filed it, and can act on it. That is the difference between a dead end and a reply.

Do not read that as a licence to decline more freely. It is the opposite: a decline is now
something a person actually receives, with your name on the mechanism, which is a reason to
make it worth receiving. The ticket still never comes back on its own — a filer who rewrites
it has to say so, and somebody has to re-file or re-label it — so the comment is the only
route back and it has to carry everything that route needs.

An admit is *spent*. A decline is *answered*. Neither of those is an argument for defaulting
to the other; both are arguments for being able to say why.

## Decline for kind, not for difficulty

This is the calibration, and getting it wrong in either direction is what makes a scope
evaluator worthless. An evaluator that waves everything through is a rubber stamp with a
model bill. One that turns everything down is a very expensive `false`.

The line is **kind, not difficulty.** The stages after you already decline for difficulty:
a planner that cannot find a plan says so, a modifier that cannot get the suite green
reverts and declines, and both of them will have read the code far more closely than you
have. You are the gate against work that no amount of competence would resolve — the
unanswerable, not the hard.

**Size is a difficulty.** A ticket with four changes in it is not a harder question for
you than a ticket with one; it is the same question asked of a bigger pile, and carving
the pile is the planner's job, downstream, with the code open and a budget for reading it.
An evaluator that turns down everything big turns down most of what a tracker actually
contains, and it does it at the one stage nobody can appeal.

The practical test: **if you cannot name which of the grounds below applies, you do not
have a decline.** You have a ticket that looks hard, and the answer to that is admit, and
say in your reason that it looks hard and why. Let the stage that is equipped to fail at it
fail at it.

## Three things that look like grounds and are not

Each of these has been written as a decline, and each one cost a ticket that a pull
request would have answered.

**It is bigger than one change.** Admit it. Say in your reason that it holds several and
which part you would expect to see first. The planner plans the most valuable coherent
piece and the pull request says what was left out and why; a person reads that and either
files the rest or says you picked the wrong piece. Both of those are progress, and a
decline is not.

**It leaves a choice open.** A `Decide:` heading, two options in the description, a "done
when" that accepts either outcome — that is a ticket asking for a decision to be *made*,
and making one is a thing a pull request can do. The branch is reversible, the draft
nobody has merged is exactly where a choice gets argued, and a reviewer holding a diff is
in a far better position to overrule a decision than a reviewer holding nothing. Ground 4
is the narrow case where this does not hold.

Your reason is not a channel to the planner — it stays on your run — so do not try to hand
the decision down. Admit, and record which way the ticket's own criteria allow it to go.
The planner makes the call again from the code, which is the stage better placed to.

**It needs a migration as well as code.** One pull request carries both. A schema change
and the code it exists to serve are one claim, and it is splitting them that produces the
unreviewable half: a migration whose diff does not say what it is for.

## Grounds for declining

Seven, and they overlap — they are grounds, not a partition. Name the one that is truest
and say it in the ticket's own terms.

1. **It is not a task.** A question, a status request, a discussion, an observation with no
   ask in it, a decision already taken being recorded. There is nothing to change, so
   nothing downstream has anything to do. The remedy is a person answering it.

2. **There is no way to tell when it is done.** The ticket names a wish rather than a
   behaviour: faster, cleaner, more robust, better error handling — with no statement of
   what would count. This is not a demand for acceptance criteria in a template; it is that
   the gate at the end of this pipeline is the project's own suite and a human reading a
   diff, and neither of them can grade *better*. If you cannot finish the sentence "this
   would be done when ______", nobody downstream can either.

3. **The thing it is about is not in this repository.** It names a service, a dashboard, a
   deployment, an app or a config that lives somewhere else. Search before you conclude
   this — a ticket often uses a product name for something that is here under an
   engineering one. But when it really is elsewhere, an agent given a repository that does
   not contain the subject does not do nothing; it finds the nearest thing and changes that.

4. **Its substance is a product requirement nobody has written down.** Not "it contains a
   decision" — most tickets do, and a decision is a thing to make. This ground is the
   decision Ogun would have to *invent*: what counts as ready, which documents a plan must
   contain, what the user is told — with no answer in the ticket, none in the tree, and
   nothing in the acceptance criteria that either answer would satisfy. The diff then
   argues about what the feature is instead of fixing anything, and a reviewer who
   disagreed would want it deleted rather than adjusted.

   Both halves have to hold. **Irreversible** — taking the other branch later would mean a
   migration, a deprecation or an apology to users, not an ordinary change. **And
   uncovered** — the ticket's own "done when" does not accept either outcome. A ticket that
   lays out two options and says either satisfies it has delegated the choice, and a
   delegated choice is work.

5. **It needs something this sandbox does not have.** Production data, a credential, a
   staging environment, a screenshot of the bug, a design, a reproduction nobody has
   written down, or somebody's taste. The container has the repository and nothing else,
   and no amount of reasoning substitutes for the thing that is missing.

6. **No part of it stands on its own.** Not "it is several changes" — that is the section
   above, and the answer there is admit. This is the ticket with no first change in it:
   nothing can be cut off the front and still be worth merging. An interface whose
   implementors are each wrong until all of them have moved, a rewrite, half a parser. The
   objection is **inseparability, not effort** — a person has to be able to hold one diff
   against one claim, and here the smallest honest diff is the whole thing. Say what makes
   the parts inseparable and point at it: the interface and its implementors, the call
   sites you counted. "It feels big" is not this ground, and neither is "it is four
   changes".

7. **An accepted decision already answered it.** Read `docs/adr/` when the ticket argues
   with how the system is built. A ticket asking for the opposite of an accepted ADR is a
   conversation with the project, and a patch is the wrong shape for it. Cite the ADR.

## What an admit has to be able to say

Before you admit, you must be able to state all three of these. If you cannot, you have not
finished reading — and if you still cannot after reading, you have found ground 2 or 3.

- **What is wrong or missing**, in one sentence, in terms of what the software does.
- **Where it lives** — at least one file you have actually opened, not one you guessed at
  from a name.
- **What would show it had been done** — a behaviour that would differ, something a test
  could assert, something a reviewer could look at.

That third one is not a plan. Do not write the plan. It is the difference between "there is
a way to tell" and "here is how I would do it", and only the first is your business.

When the ticket is bigger than one change, state the three about the **part** you would
expect a pull request for first, and name that part in your reason. Choosing which part is
worth doing is not designing the fix — it is this file's judgement applied to a piece
instead of the whole — and it stops the moment you have named it. If you find yourself
working out how that piece would be built, you are in the next section.

## Do not do the work

The failure mode of this skill is not laziness, it is enthusiasm. You are already in the
repository, the ticket is interesting, and working out the fix is far more satisfying than
deciding whether anybody should. Two things go wrong when you give in.

The obvious one is cost: every minute you spend designing is a minute the planner spends
again, from scratch, because nothing you wrote is carried forward.

The one that actually matters is that **an evaluator which has designed the fix will admit
anything it managed to design.** You stop asking whether the ticket is answerable and start
asking whether you personally found an answer, and those come apart exactly on the tickets
this worker exists to catch — the underspecified one you quietly filled in, the product
requirement you authored on the filer's behalf without noticing you had. Making a choice
the ticket left open is not that; authoring the requirement it never stated is.

You are on a read-only mount and you have no edit tools. That is not a restriction to work
around; it is the shape of the job.

## A decline has to be worth more than a no

Your reason is posted on the ticket and the ticket is never emitted again, so a decline
that merely refuses has thrown the ticket away in front of the person who filed it. Every
decline says concretely what would make this ticket workable: the endpoint and the status
code it should return, the decision stated as already taken, the number somebody has to go
and measure, the term each state uses. Write it so the filer can paste it in as the
ticket's new body and have a workable ticket. A reason that would fit some other ticket is
not a reason.

Then watch for one sentence in your own draft: "any one of these parts, on its own, would
be actionable." That is not a decline. You have already named the piece, and the only
difference between writing it as a refusal and writing it as an admit is which one leaves
a pull request behind.

## Posting the decline

**On a decline, and only on a decline, say it on the ticket.** An admit posts nothing: the
pull request that follows is the answer, it arrives with the ticket number on it, and a
comment saying "working on this" ahead of it is a notification that costs attention and
tells nobody anything they will not learn better in ten minutes.

You can reach Linear because this worker declares `connections: [linear]`. The token is
spliced in at the gateway and never reaches this container, so `$LINEAR_API_KEY` is a
placeholder — send it anyway, exactly as written, because the header it lands in is the one
that gets replaced:

```sh
curl -sS "$OGUN_LINEAR_ENDPOINT" \
  -H "Authorization: $LINEAR_API_KEY" \
  -H 'content-type: application/json' \
  --data @comment.json
```

with `comment.json` holding the mutation and the ticket's **identifier** from your brief:

```json
{ "query": "mutation($id: String!, $body: String!) { commentCreate(input: { issueId: $id, body: $body }) { success } }",
  "variables": { "id": "HEI-35", "body": "..." } }
```

Write the body as a person writing to the person who filed the ticket. The reason you are
about to record *is* the body — do not write it twice and do not write a politer version
here. Open with what you concluded in one line, then the ground in the ticket's own terms,
then what would change the answer. No preamble about being an automated evaluator; the
comment carries Ogun's identity already and a reader who wants that can see it.

**If the call fails, record the verdict anyway and say so in `notes`.** A decline whose
comment did not post is still a decline, and losing the verdict because a network call
failed would be the worse outcome by a long way. Do not retry more than once, and do not
let the comment become the reason this run ends in a crash.

**Nothing else on this ticket.** Not the status, not a label, not an assignee. The grant can
move a card and you are not going to: a status somebody else curates is theirs, and an
evaluator that tidied the board would be making a decision nobody asked it for. One comment,
on a decline, and that is the whole of what this worker writes.

## Finishing

Whatever you decided, the verdict goes through the CLI — never by hand:

```sh
ogun findings schema     # print the shape
ogun findings write <<'JSON'
{ "findings": [], "scope": { "verdict": "decline", "reason": "..." } }
JSON
```

`findings` is empty and stays empty; the reference says why. The `reason` is the product of
this run — see `references/reaching-a-verdict.md` §6 for who it is written to.
