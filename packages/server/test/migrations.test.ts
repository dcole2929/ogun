import { strict as assert } from 'node:assert'
import { readdir } from 'node:fs/promises'
import { after, before, describe, test } from 'node:test'
import { sql } from 'drizzle-orm'
import {
  migrationJournal,
  migrationState,
  migrationsFolder,
  pendingMigrations,
} from '@ogun/core/migrations'
import { startHarness } from './harness.ts'

/**
 * Whether the schema is current, as a question that can be answered rather than a sentence
 * printed regardless.
 *
 * `ogun db migrate` used to end with `console.log('schema is up to date')` on every
 * successful run — including the run that applied a migration. The afternoon that cost:
 * the database was missing the `change_request` column added by
 * `0019_change_request_target`, every source poll was failing on a raw
 * `Failed query: select … change_request …`, and the command reported there had been
 * nothing to do. The schema was therefore eliminated as a suspect, on the strength of a
 * string literal, while the column came quietly into existence.
 *
 * Tested against a real postgres rather than a fake, because what is being checked is a
 * reading of `drizzle.__drizzle_migrations` — the table drizzle keeps and whose semantics
 * are the whole mechanism. A stub would assert that this code agrees with itself.
 */
describe('what the database says about its own schema', () => {
  let h: Awaited<ReturnType<typeof startHarness>>

  before(async () => {
    h = await startHarness()
  })

  after(async () => {
    await h.stop()
  })

  /**
   * The harness migrates the database it creates, so the honest answer here is "nothing
   * pending" — and `applied` has to equal the journal, or the count is measuring something
   * other than migrations.
   */
  test('a migrated database reports every migration applied and none pending', async () => {
    const journal = await migrationJournal()
    const state = await migrationState(h.db)
    assert.deepEqual(state.pending, [])
    assert.equal(state.applied, journal.length)
    assert.equal(state.ahead, 0)
  })

  /**
   * The case that was invisible, reproduced the only way it can be without a time machine:
   * drizzle decides what to apply from the *greatest* `created_at` it has recorded, so
   * dropping the last row puts the database one migration behind by its own reckoning.
   *
   * The assertion is the name. A count answers "is something outstanding"; the name
   * answers "is it the one that adds the column my query is failing on", which is the
   * question an operator staring at `Failed query: select … change_request …` actually
   * has.
   */
  test('a database one migration behind names the migration, not just a number', async () => {
    const journal = await migrationJournal()
    const newest = journal.at(-1)!
    await h.db.execute(sql`
      delete from drizzle.__drizzle_migrations
      where created_at = ${newest.when}
    `)
    try {
      const state = await migrationState(h.db)
      assert.deepEqual(state.pending, [newest.tag])
      assert.equal(state.applied, journal.length - 1)
    } finally {
      // Put it back: the harness database outlives this file, and a watermark left short
      // would have every later suite re-running a migration against columns that exist.
      await h.db.execute(sql`
        insert into drizzle.__drizzle_migrations ("hash", "created_at")
        values (${`restored-${newest.tag}`}, ${newest.when})
      `)
    }
  })

  /**
   * A database with no `drizzle` schema at all is "has applied none", not an error. It is
   * what `ogun db up` leaves behind, and treating the missing table as a failure would
   * make the first `ogun db migrate` on a new machine report a problem instead of doing
   * its job.
   */
  test('a database that has never been migrated is behind, not broken', async () => {
    const journal = await migrationJournal()
    assert.deepEqual(pendingMigrations(journal, null), journal.map((e) => e.tag))
  })

  /**
   * The rule is drizzle's own — apply everything stamped later than the greatest
   * `created_at` on record — and this is the consequence that is worth writing down,
   * because it is the one a report could get confidently wrong: a migration generated on
   * a branch while another was merged ahead of it carries an earlier timestamp and will
   * never be applied. Naming it as pending would send somebody to run a command that
   * cannot help and leave them with no reason to doubt the schema.
   */
  test('a migration stamped before the watermark is not reported as pending', async () => {
    const journal = await migrationJournal()
    const latest = journal.at(-1)!.when
    assert.deepEqual(pendingMigrations(journal, latest), [])
    assert.deepEqual(
      pendingMigrations([...journal, { tag: '0018_late_arrival', when: latest - 1 }], latest),
      [],
      'drizzle will skip it, so the report must not promise it',
    )
  })

  /**
   * And the journal is read in the order it is applied, with a file behind every entry.
   * A tag with no `.sql` file is a report that names a migration nobody can run, and
   * drizzle itself throws on it — later, from inside the migrate.
   */
  test('every journal entry has a file, and the order read is the order applied', async () => {
    const journal = await migrationJournal()
    const files = new Set(
      (await readdir(migrationsFolder())).filter((f) => f.endsWith('.sql')),
    )
    for (const entry of journal) {
      assert.ok(files.has(`${entry.tag}.sql`), `${entry.tag}.sql is missing`)
    }
    const stamps = journal.map((e) => e.when)
    assert.deepEqual(stamps, [...stamps].sort((a, b) => a - b))
  })
})
