import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import { createDb, type Db } from './client.ts'

/**
 * What the database has applied, what this checkout still has to give it, and what it has
 * that this checkout has never heard of.
 *
 * This exists because `ogun db migrate` printed "schema is up to date" unconditionally,
 * including on the run that applied a migration. It cost an afternoon: the database was
 * missing the `change_request` column, every source poll was failing on a raw
 * `Failed query: select … change_request …`, the operator ran the migration, was told
 * there had been nothing to do — and so went looking for the fault somewhere else, while
 * the column quietly came into existence. A command that says the same sentence whatever
 * happened is worse than one that says nothing, because it is read as evidence.
 *
 * Measured rather than assumed, for the same reason. `applyMigrations` reads this before
 * and after handing control to drizzle and reports the difference, so what it prints is
 * what the database did rather than what the code meant to ask for.
 */
export type MigrationState = {
  /** How many rows `drizzle.__drizzle_migrations` holds. Zero on a database never migrated. */
  applied: number
  /**
   * The migrations this checkout has and the database has not, in the order they would be
   * applied — by journal tag, which is the name on the file somebody is looking for.
   */
  pending: string[]
  /**
   * How many applied migrations this checkout cannot account for, which is a database
   * *ahead* of the code rather than behind it.
   *
   * Reported rather than folded into `pending`, because the two have opposite fixes: one
   * is `ogun db migrate`, the other is a checkout that has been rolled back under a
   * database that moved on, and no migration will reconcile it. The test harness learned
   * this the expensive way — see `isAhead` there, where a branch behind its database read
   * as a broken branch for an afternoon.
   */
  ahead: number
}

type JournalEntry = { tag: string; when: number }

/** Where this build's migrations live. One answer, so no caller can point at a stale set. */
export const migrationsFolder = (): string =>
  join(dirname(fileURLToPath(import.meta.url)), '../../drizzle')

/**
 * The journal, in the order drizzle applies it.
 *
 * Sorted on `when` rather than trusted to be in file order, because `when` is what
 * decides application: drizzle keeps the greatest `created_at` it has seen and runs
 * everything stamped later than that. Reading the list in a different order from the one
 * the migrator uses is how a report comes to name a migration that is never going to run.
 */
export async function migrationJournal(
  folder = migrationsFolder(),
): Promise<JournalEntry[]> {
  const body = await readFile(join(folder, 'meta/_journal.json'), 'utf8')
  const journal = JSON.parse(body) as { entries?: Array<{ tag?: string; when?: number }> }
  return (journal.entries ?? [])
    .flatMap((e) => (e.tag && typeof e.when === 'number' ? [{ tag: e.tag, when: e.when }] : []))
    .sort((a, b) => a.when - b.when)
}

/**
 * The pure half: which of these migrations a database at this watermark still needs.
 *
 * `latest` is the greatest `created_at` in `drizzle.__drizzle_migrations`, and the rule is
 * drizzle's own — `lastDbMigration.created_at < migration.folderMillis`, nothing to do
 * with hashes or names. Reimplementing it with a different rule would be worse than not
 * reporting at all: a list that names a migration drizzle will skip (one generated with an
 * earlier timestamp than something already applied, which happens when two branches
 * generate migrations in parallel) sends somebody to run a command that cannot help, and
 * leaves them with no reason to doubt the schema.
 */
export function pendingMigrations(
  journal: JournalEntry[],
  latest: number | null,
): string[] {
  return journal.filter((e) => latest === null || e.when > latest).map((e) => e.tag)
}

/** What the database says about itself. A database with no `drizzle` schema has applied none. */
async function watermark(db: Db): Promise<{ applied: number; latest: number | null }> {
  try {
    const rows = (await db.execute(sql`
      select count(*)::int as applied, max(created_at)::bigint as latest
      from drizzle.__drizzle_migrations
    `)) as unknown as Array<{ applied: number | string; latest: number | string | null }>
    const row = rows[0]
    if (!row) return { applied: 0, latest: null }
    // `count` and `max(bigint)` arrive as strings from postgres-js often enough that
    // trusting the type here would compare a string to a number and call every migration
    // pending — which is the same class of confidently-wrong report this module exists to
    // stop.
    return {
      applied: Number(row.applied),
      latest: row.latest === null ? null : Number(row.latest),
    }
  } catch {
    // No `drizzle` schema yet. Not an error: it is what a database that has never been
    // migrated looks like, and `migrate` creates it.
    return { applied: 0, latest: null }
  }
}

export async function migrationState(db: Db, folder = migrationsFolder()): Promise<MigrationState> {
  const journal = await migrationJournal(folder)
  const { applied, latest } = await watermark(db)
  const pending = pendingMigrations(journal, latest)
  return {
    applied,
    pending,
    // What the database has applied, less what this checkout can account for. Clamped
    // because a hand-edited migrations table is not worth a negative number.
    ahead: Math.max(0, applied - (journal.length - pending.length)),
  }
}

export type MigrationRun = {
  /** The migrations this run actually applied, by name. Empty when there was nothing to do. */
  applied: string[]
  /** How many were already applied before this run. */
  already: number
  /**
   * Anything still pending afterwards, which should always be empty. Reported rather than
   * asserted, so a caller can say "and these are still outstanding" instead of printing a
   * success that the next query will contradict.
   */
  pending: string[]
  ahead: number
}

/**
 * Apply what is outstanding, and report what happened.
 *
 * The state is read on both sides of `migrate` so the names printed are the names the
 * database stopped being without — a difference of measurements rather than a prediction.
 * The whole bug this replaces was a prediction: a fixed sentence, printed whatever
 * drizzle had just done.
 */
export async function applyMigrations(url?: string): Promise<MigrationRun> {
  const folder = migrationsFolder()
  const { db, close } = createDb(url)
  try {
    const before = await migrationState(db, folder)
    await migrate(db, { migrationsFolder: folder })
    const after = await migrationState(db, folder)
    return {
      applied: before.pending.filter((tag) => !after.pending.includes(tag)),
      already: before.applied,
      pending: after.pending,
      ahead: after.ahead,
    }
  } finally {
    await close()
  }
}
