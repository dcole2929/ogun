import { applyMigrations } from './migrations.ts'

/**
 * `pnpm --filter @ogun/core db:migrate`, which is what `drizzle-kit generate` users reach
 * for. `ogun db migrate` is the same thing with a reachability check in front of it.
 *
 * It used to end with `console.log('migrations applied')` whether any had been, which is
 * the same lie `ogun db migrate` told in nicer words — see `applyMigrations`.
 */
const run = await applyMigrations()
console.log(
  run.applied.length === 0
    ? `schema is up to date — ${run.already} migration(s) applied, none pending`
    : `applied ${run.applied.length} migration(s): ${run.applied.join(', ')}`,
)
if (run.pending.length > 0) {
  console.error(`still pending after migrating: ${run.pending.join(', ')}`)
  process.exit(1)
}
