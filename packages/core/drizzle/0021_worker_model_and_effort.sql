-- `model_role` held a role name — `worker` or `reviewer` — which a router turned into a
-- model. The roles are gone: a worker names its model, and `reviewer` meant something
-- else one field away in `permissions`. The column holds a model id now, so it is named
-- for one.
--
-- Rename rather than add-and-backfill: every row's value is still the string the config
-- said, and `project sync` rewrites it from the file on the next pass regardless. A row
-- left reading `worker` or `reviewer` resolves through `resolveModel`, which treats an
-- unknown string as a model id and sends it — so the rename is followed by a sync in the
-- same release, and the two configs in the field are rewritten in this change.
ALTER TABLE "workers" RENAME COLUMN "model_role" TO "model";
--> statement-breakpoint
ALTER TABLE "workers" ALTER COLUMN "model" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "workers" ALTER COLUMN "model" DROP DEFAULT;
--> statement-breakpoint
-- Nullable with no default, deliberately: absent means "send no effort flag", which is
-- not the same as `medium`. A default here would make every existing worker claim an
-- effort nobody chose.
ALTER TABLE "workers" ADD COLUMN "effort" text;
--> statement-breakpoint
-- Three states, not two: yes, no, and nobody has said. Nullable with no default so that
-- "nobody has said" stays distinguishable — it means "derive it from whether this job
-- runs in the project's image", which is what every worker did before this column and
-- what every existing row must keep doing.
ALTER TABLE "workers" ADD COLUMN "services" boolean;
