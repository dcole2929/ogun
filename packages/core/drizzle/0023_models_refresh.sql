-- "Look again", for a machine that cannot be reached.
--
-- A runner connects outward, so there is no inbound route to it and no way to tell one
-- to re-probe. The claim is the only moment the control plane gets to say anything to a
-- specific machine, so a request is left here and answered on the next claim.
--
-- Two timestamps rather than a boolean: a request is outstanding exactly while it is
-- newer than `models_at`, so the arrival of a fresh report settles it with no write of
-- its own and no window where the flag is set and the report is already in.
ALTER TABLE "runners" ADD COLUMN "models_refresh_at" timestamp with time zone;
