import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { bold, cyan, dim, fail, green, red, yellow } from '../output.ts'

const repoRoot = resolve(fileURLToPath(new URL('../../../..', import.meta.url)))

/**
 * `ogun db` — the database, without needing to know it is postgres in a compose file.
 *
 * These were `pnpm db:up` and `pnpm db:migrate`, which leaks the fact that Ogun happens
 * to be a pnpm workspace into the instructions for running it. Someone setting this up on
 * a second machine should need `ogun` and nothing else.
 */
export const DEFAULT_DATABASE_URL = 'postgres://ogun:ogun@localhost:5433/ogun'

export function databaseUrl(): string {
  return process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL
}

const compose = (args: string[]): Promise<number> =>
  new Promise((res) => {
    const child = spawn('docker', ['compose', ...args], { stdio: 'inherit', cwd: repoRoot })
    child.on('close', (code) => res(code ?? 1))
    child.on('error', () => res(127))
  })

/** True once postgres answers, rather than once the container exists. */
export async function isReady(url = databaseUrl()): Promise<boolean> {
  const { createDb } = await import('@ogun/core/db')
  try {
    const { sql, close } = createDb(url)
    await sql`select 1`
    await close()
    return true
  } catch {
    return false
  }
}

/** Compose reports the container as started well before postgres accepts connections. */
export async function waitForDatabase(timeoutMs = 30_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isReady()) return true
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}

export async function dbUp(): Promise<void> {
  const code = await compose(['up', '-d'])
  if (code === 127) fail('docker is not installed, or not on PATH')
  if (code !== 0) fail(`docker compose exited ${code}`)

  process.stdout.write(dim('  waiting for postgres…'))
  const ready = await waitForDatabase()
  process.stdout.write('\r')
  if (!ready) fail('postgres did not accept connections within 30s')
  console.log(green(`postgres is up — ${databaseUrl()}`))
}

export async function dbDown(args: string[]): Promise<void> {
  // `--volumes` is destructive and never implied: it discards every run, finding, and
  // coverage record, which is the entire history of what the factory has done.
  const wipe = args.includes('--volumes')
  const code = await compose(wipe ? ['down', '--volumes'] : ['down'])
  if (code !== 0) fail(`docker compose exited ${code}`)
  console.log(green(wipe ? 'postgres stopped and its data deleted' : 'postgres stopped'))
}

/**
 * `ogun db migrate` — and it now says what it did.
 *
 * It printed `schema is up to date` on every successful run, including the one that
 * applied a migration. That is not a cosmetic difference: the afternoon it cost, the
 * database was missing the `change_request` column, every source poll was failing on a
 * raw `Failed query: select … change_request …` with fifteen UUID parameters attached, and
 * this command said there was nothing to do — so the schema was eliminated as a suspect
 * on the strength of a sentence that was printed regardless. The column existed
 * afterwards.
 *
 * The names rather than a count, because the count answers "did something happen" and the
 * name answers "was it the thing I am looking at" — which is the question somebody
 * staring at a failing query actually has.
 */
export async function dbMigrate(): Promise<void> {
  if (!(await isReady())) {
    fail(`cannot reach ${databaseUrl()} — run \`ogun db up\` first`)
  }
  const { applyMigrations } = await import('@ogun/core/migrations')
  const run = await applyMigrations(databaseUrl())

  if (run.applied.length === 0) {
    console.log(green(`schema is up to date`) + dim(` — ${run.already} migration(s), none pending`))
  } else {
    console.log(green(`applied ${run.applied.length} migration(s)`))
    for (const name of run.applied) console.log(`  ${cyan(name)}`)
  }

  /**
   * A database holding migrations this checkout does not contain, which no migration can
   * fix — it is a checkout rolled back under a database that moved on. Said here because
   * the next thing that happens is a query against a column the code does not know about,
   * reported as a bug in the code.
   */
  if (run.ahead > 0) {
    console.log(
      yellow(
        `  this database has ${run.ahead} migration(s) this checkout does not — it is ahead` +
          '\n  of the code, which no migration reconciles; check out the branch it came from',
      ),
    )
  }
  // Nothing should be pending after a successful migrate, so saying so loudly beats
  // printing a success the next query contradicts.
  if (run.pending.length > 0) {
    fail(`still pending after migrating: ${run.pending.join(', ')}`)
  }
}

export async function dbStatus(): Promise<void> {
  const url = databaseUrl()
  const up = await isReady(url)
  console.log(`  ${up ? green('ok  ') : red('down')}  ${dim(url)}`)
  if (!up) {
    console.log(dim(`\n  ${cyan('ogun db up')} to start it`))
    return
  }

  const { createDb } = await import('@ogun/core/db')
  const { migrationState } = await import('@ogun/core/migrations')
  const { db, sql, close } = createDb(url)
  try {
    const tables = await sql`
      select count(*)::int as n from information_schema.tables
      where table_schema = 'public'`
    console.log(`  ${bold(String(tables[0]?.n ?? 0))} tables`)

    /**
     * The schema's own version, which is the question this command was asked and did not
     * answer: it reported whether the migrations *table* existed, so a database nineteen
     * migrations behind looked identical to a current one. That is the state every source
     * poll fails in, with a raw SQL error naming a column, and this is the line that would
     * have named it as a schema problem in one word.
     */
    const state = await migrationState(db)
    if (state.pending.length > 0) {
      console.log(
        yellow(`  ${state.pending.length} migration(s) pending — ${cyan('ogun db migrate')}`),
      )
      for (const name of state.pending) console.log(yellow(`    ${name}`))
    } else if (state.applied === 0) {
      console.log(dim(`  no migrations recorded — ${cyan('ogun db migrate')}`))
    } else {
      console.log(dim(`  ${state.applied} migration(s) applied, none pending`))
    }
    if (state.ahead > 0) {
      console.log(
        yellow(`  ${state.ahead} applied migration(s) are not in this checkout — it is behind`),
      )
    }
  } finally {
    await close()
  }
}
