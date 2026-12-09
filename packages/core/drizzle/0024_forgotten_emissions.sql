-- A way out of the emission ledger, so a "no" can become a retry.
--
-- `source_emissions` is at-most-once by design: one row per (project, ticket), the insert
-- is the claim, and a poll that sees a ticket with a row skips it. That property is what
-- stops a five-minute poll re-dispatching every open ticket forever, and nothing here
-- weakens it. What it had no answer for is the ticket that was spent on nothing — the
-- scope job admission refused, the harness that crashed before any judgement, the
-- evaluator that declined under a skill since rewritten. Those were spent for good: nine
-- of thirty-three emissions on the machine this was written against never received a
-- judgement at all, and no command could put one of them back.
--
-- Stamped rather than deleted. A delete releases the claim and also severs the only link
-- between a cycle run and the ticket it was about (`routes/runs.ts` and `routes/jobs.ts`
-- both read it by `cycle_run_id`), so the runs that already happened would lose their
-- subject and "what did this cost last time" would stop being answerable. The judgement
-- is what a person withdraws, not the evidence.
--
-- Which means the unique index has to become partial: at most one *live* claim per ticket.
-- A total index would make a reconsidered ticket's second emission collide with its own
-- history, and `emit`'s `onConflictDoNothing` would read that collision as "already dealt
-- with" and skip it — the exact silence this change exists to end. `runners_live_name_idx`
-- is the same shape for the same reason, one table over.
ALTER TABLE "source_emissions" ADD COLUMN "forgotten_at" timestamp with time zone;--> statement-breakpoint
DROP INDEX "source_emissions_project_external_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "source_emissions_project_external_idx" ON "source_emissions" USING btree ("project_id","external_id")
  WHERE "source_emissions"."forgotten_at" is null;
