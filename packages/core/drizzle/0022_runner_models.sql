-- A machine is the only thing that can answer for its own disk.
--
-- `runners.credentials` exists because the control plane used to read
-- `~/.claude/.credentials.json` on its own host and call the answer the runner's — right
-- on one box, wrong the moment there are two. The model catalogue was making the same
-- mistake from the other end: a list compiled into the server, describing CLI versions
-- and accounts it cannot see.
--
-- Nullable, and null means "never reported" rather than "no models". A runner built
-- before this column sends nothing and must keep being handed work.
ALTER TABLE "runners" ADD COLUMN "models" jsonb;
--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "models_at" timestamp with time zone;
