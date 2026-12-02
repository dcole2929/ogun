import { strict as assert } from 'node:assert'
import { after, before, beforeEach, test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LINEAR_SCOPES,
  LINEAR_SCOPE_FOR_WRITE,
  LINEAR_WRITES,
  LINEAR_WRITE_SCOPES,
  linearGrantIsReadOnly,
  linearScopeRefusal,
  linearWritesAllowed,
} from '../src/integrations/linear-oauth.ts'
import {
  connectWithAppToken,
  linkApplication,
  scopesToRequest,
} from '../src/integrations/linear-connect.ts'
import { readProjectSecret } from '../src/config/secrets.ts'
import { appTokenResponse, identityResponse, teamsResponse } from './linear-oauth-fixtures.ts'

/**
 * What a grant is allowed to do, and the two directions that go wrong silently.
 *
 * Widening is the easy half: somebody types `--write` and a different `scope` parameter goes
 * out. The hard halves are the ones nothing reports:
 *
 *  - **Narrowing.** A renewal preserves scopes and a reconnect used not to, so a project
 *    connected with writes and reconnected for an unrelated reason came back read-only — and
 *    the first evidence was a write-back refused at 3am.
 *  - **Believing the request.** A scope is granted at authorization time by somebody reading
 *    a consent screen, and they may approve less than was asked for. A surface that reported
 *    what was *requested* would tell an operator they can move a card when they cannot.
 */

const TOKEN_URL = 'https://token.test/oauth/token'
const GRAPHQL_URL = 'https://graphql.test/graphql'
const SECRET = 'lin_secret_QQQQQQQQQQQQQQQQQQQQQQQQ'

let dir = ''
let store = ''

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ogun-scopes-'))
})
after(async () => {
  await rm(dir, { recursive: true, force: true })
})
beforeEach(async () => {
  store = join(dir, `config-${Math.random().toString(36).slice(2)}.json`)
})

/** A `fetch` that records the `scope` each token request asked for. */
const wire = (grantedScope = 'read') => {
  const asked: string[] = []
  const fn = (async (url: unknown, init: RequestInit = {}) => {
    const href = String(url)
    if (href === TOKEN_URL) {
      asked.push(String(new URLSearchParams(String(init.body)).get('scope')))
      return new Response(appTokenResponse({ scope: grantedScope }), { status: 200 })
    }
    const query = String((JSON.parse(String(init.body)) as { query: string }).query)
    return new Response(query.includes('teams') ? teamsResponse() : identityResponse(), {
      status: 200,
    })
  }) as unknown as typeof globalThis.fetch
  return { fn, asked }
}

const deps = (fetch: typeof globalThis.fetch) => ({
  fetch,
  tokenUrl: TOKEN_URL,
  graphqlEndpoint: GRAPHQL_URL,
  path: store,
})

const credentials = { clientId: 'client-1', clientSecret: SECRET, redirectUri: '' }

// ── the table, read off Linear's documentation ─────────────────────────────

/**
 * The counter-intuitive one, and the reason the table is written down rather than derived
 * from the names: **`issues:create` is the scope that updates an issue.** Linear's own
 * description is "Allows creating and updating issues", there is no `issues:update` and no
 * `issues:write`, so moving a card's status needs the scope named after creating one.
 *
 * A reader who guessed from the name would conclude a status move needs the broad `write`
 * scope, and would ask a workspace admin for everything that person can do in order to
 * change one column.
 */
test('moving a status needs issues:create, because linear has no update scope', () => {
  assert.equal(LINEAR_SCOPE_FOR_WRITE.status, 'issues:create')
  assert.equal(LINEAR_SCOPE_FOR_WRITE['sub-issue'], 'issues:create')
  assert.equal(LINEAR_SCOPE_FOR_WRITE.comment, 'comments:create')
})

/**
 * `write` is never requested. Linear's own advice is "If your application only needs to
 * create comments, use a more targeted scope", and the whole of what Ogun writes is a
 * comment, a status and a child issue — which the two targeted scopes cover.
 */
test('the write set is read plus two targeted scopes, and never `write`', () => {
  assert.deepEqual([...LINEAR_WRITE_SCOPES], ['read', 'comments:create', 'issues:create'])
  assert.equal(LINEAR_WRITE_SCOPES.includes('write'), false)
  // `read` is sent explicitly even though Linear says it "will always be present": a
  // request that leans on a default changes meaning when the default does.
  assert.equal(LINEAR_WRITE_SCOPES[0], 'read')
  // And the requested set covers every write there is, because it is derived from the table
  // rather than written out beside it.
  for (const write of LINEAR_WRITES) {
    assert.ok(LINEAR_WRITE_SCOPES.includes(LINEAR_SCOPE_FOR_WRITE[write]))
  }
})

test('the default is still read, and it permits no writes', () => {
  assert.deepEqual([...LINEAR_SCOPES], ['read'])
  assert.deepEqual(linearWritesAllowed(LINEAR_SCOPES), [])
})

test('what a grant may do is read off the scopes it holds, one write at a time', () => {
  assert.deepEqual(linearWritesAllowed(['read', 'comments:create']), ['comment'])
  assert.deepEqual(linearWritesAllowed(['read', 'issues:create']), ['status', 'sub-issue'])
  assert.deepEqual(linearWritesAllowed([...LINEAR_WRITE_SCOPES]), [...LINEAR_WRITES])
  assert.deepEqual(linearWritesAllowed([]), [])
})

/**
 * `write` is honoured although nothing asks for it. A grant minted by hand, by an older
 * build, or through a consent screen where somebody ticked the broad box really does carry
 * it — and refusing to use a credential that works would send an operator to reconnect
 * something that is fine.
 */
test('a grant that carries the broad write scope can do everything', () => {
  assert.deepEqual(linearWritesAllowed(['read', 'write']), [...LINEAR_WRITES])
})

/**
 * `linearGrantIsReadOnly` and `linearWritesAllowed` look like the same question asked twice
 * and they are not — they have opposite polarity, and getting them the same way round is the
 * bug the pair exists to prevent.
 *
 * `linearWritesAllowed` asks *what may Ogun do*, so an unrecognised scope must mean "not
 * that" or Ogun attempts a mutation it was never granted. `linearGrantIsReadOnly` decides
 * whether a prompt-injected agent may be handed the token, so an unrecognised scope must
 * mean "refuse" — Linear's set contains `timeSchedule:write` and `admin`, and a table of
 * three write scopes is a table one Linear release out of date.
 */
test('read-only is an allowlist, so an unknown scope is not read-only', () => {
  assert.equal(linearGrantIsReadOnly(['read']), true)
  assert.equal(linearGrantIsReadOnly(['READ', ' read ']), true)

  for (const scopes of [
    // Write scopes Linear has and `LINEAR_SCOPE_FOR_WRITE` does not. `linearWritesAllowed`
    // reports nothing for either, which is correct for its question and fatal for this one.
    ['read', 'timeSchedule:write'],
    ['read', 'admin'],
    // Case, which `config.json` gets by hand (§4.5).
    ['read', 'Write'],
    // One element holding two scopes: `parseGrant` keeps what is in the file without
    // re-splitting it, so a hand-edited `["read write"]` is a grant that can write.
    ['read write'],
    // Nothing recorded: the token response carried no `scope`, so what this token can do is
    // unknown — and unknown is refused at a boundary, where principle 6's "admit what you
    // cannot judge" has the opposite consequence from the availability case it is about.
    [],
    [''],
  ]) {
    assert.equal(linearGrantIsReadOnly(scopes), false, `${JSON.stringify(scopes)} passed`)
  }

  // The normalisation is shared, so the capability question sees a split element too.
  assert.deepEqual(linearWritesAllowed(['read write']), [...LINEAR_WRITES])
  assert.deepEqual(linearWritesAllowed(['read,comments:create']), ['comment'])
})

/**
 * The refusal an operator reads at 3am. There is no retry and no renewal that recovers a
 * missing scope, so the sentence has to carry the one command that does.
 */
test('the scope refusal names the reconnect and the scope that was missing', () => {
  const said = linearScopeRefusal({ write: 'status', scopes: ['read'], projectSlug: 'ogun' })
  assert.match(said, /issues:create/)
  assert.match(said, /ogun connect linear --write --project ogun/)
  assert.match(said, /authorization time/)
})

// ── widening ───────────────────────────────────────────────────────────────

test('a connect asks for read unless writes were asked for', async () => {
  const plain = wire()
  await connectWithAppToken('ogun', 'linear', credentials, deps(plain.fn))
  assert.deepEqual(plain.asked, ['read'])

  const widened = wire('read comments:create issues:create')
  const connection = await connectWithAppToken('other', 'linear', credentials, {
    ...deps(widened.fn),
    scopes: LINEAR_WRITE_SCOPES,
  })
  // Comma-separated on the way out and space-separated on the way back, which is Linear's
  // asymmetry rather than a mistake here.
  assert.deepEqual(widened.asked, ['read,comments:create,issues:create'])
  assert.deepEqual(connection.writes, ['comment', 'status', 'sub-issue'])

  const read = await readProjectSecret('other', 'linear', store)
  assert.equal(read.state, 'granted')
  if (read.state !== 'granted') return
  assert.deepEqual(read.grant.scopes, ['read', 'comments:create', 'issues:create'])
})

/**
 * The case a surface must not get wrong: writes were asked for and a narrower set came back.
 *
 * Linear reports what it granted, and `writes` is derived from that — so a command whose
 * whole purpose was a capability it did not obtain says so, rather than exiting zero.
 */
test('a grant narrower than the request reports what it actually got', async () => {
  const { fn } = wire('read comments:create')
  const connection = await connectWithAppToken('ogun', 'linear', credentials, {
    ...deps(fn),
    scopes: LINEAR_WRITE_SCOPES,
  })
  assert.deepEqual(connection.writes, ['comment'])
  assert.deepEqual(connection.scopes, ['read', 'comments:create'])
})

// ── narrowing, which must not happen by accident ───────────────────────────

/**
 * The silent narrowing, asserted end to end: connect with writes, then reconnect the way
 * every other reason to reconnect does — no flags — and the grant must come back with the
 * scopes it had.
 *
 * Before this, the second call asked for `read` and the project lost write-back with nothing
 * saying so.
 */
test('a reconnect with no flags keeps the scopes the project already had', async () => {
  const first = wire('read comments:create issues:create')
  await connectWithAppToken('ogun', 'linear', credentials, {
    ...deps(first.fn),
    scopes: LINEAR_WRITE_SCOPES,
  })

  const again = wire('read comments:create issues:create')
  const reconnected = await connectWithAppToken('ogun', 'linear', credentials, deps(again.fn))
  assert.deepEqual(again.asked, ['read,comments:create,issues:create'])
  assert.deepEqual(reconnected.writes, ['comment', 'status', 'sub-issue'])
})

/** And the same through `--link`, which is the other door onto the same application. */
test('a link reconnect keeps them too', async () => {
  const first = wire('read comments:create issues:create')
  await connectWithAppToken('ogun', 'linear', credentials, {
    ...deps(first.fn),
    scopes: LINEAR_WRITE_SCOPES,
  })

  const again = wire('read comments:create issues:create')
  const relinked = await linkApplication('ogun', 'linear', 'linear:acme', deps(again.fn))
  assert.deepEqual(again.asked, ['read,comments:create,issues:create'])
  assert.deepEqual(relinked.writes, ['comment', 'status', 'sub-issue'])
})

/**
 * A *second* project pointed at the same application gets `read`, because it has no grant to
 * carry anything forward from. Carrying the first project's scopes across would be one
 * project's capability leaking into another's on the strength of a shared client secret.
 */
test('a second project linking to the application starts read-only', async () => {
  const first = wire('read comments:create issues:create')
  await connectWithAppToken('ogun', 'linear', credentials, {
    ...deps(first.fn),
    scopes: LINEAR_WRITE_SCOPES,
  })

  const other = wire()
  const linked = await linkApplication('other', 'linear', 'linear:acme', deps(other.fn))
  assert.deepEqual(other.asked, ['read'])
  assert.deepEqual(linked.writes, [])
})

test('what to request is the asked set, else the stored one, else nothing', async () => {
  // Nothing stored, nothing asked: `undefined`, which lets the caller send its own default
  // rather than a literal empty `scope` on a parameter Linear requires.
  assert.equal(await scopesToRequest('ogun', 'linear', undefined, store), undefined)

  const { fn } = wire('read comments:create')
  await connectWithAppToken('ogun', 'linear', credentials, {
    ...deps(fn),
    scopes: LINEAR_WRITE_SCOPES,
  })
  assert.deepEqual(await scopesToRequest('ogun', 'linear', undefined, store), [
    'read',
    'comments:create',
  ])
  // An explicit ask always wins — this is how narrowing stays possible, deliberately.
  assert.deepEqual(await scopesToRequest('ogun', 'linear', ['read'], store), ['read'])
})

/**
 * An application registered before Linear's Dec 2023 change reports no scopes at all. An
 * empty array is an absence of evidence rather than a grant of nothing, so it is not carried
 * forward — and the connection reports what was *asked for* instead of the default, because
 * there is nothing else to report and the default would be wrong.
 */
test('a workspace that reports no scopes records what was asked for', async () => {
  const { fn } = wire('')
  const connection = await connectWithAppToken('ogun', 'linear', credentials, {
    ...deps(fn),
    scopes: LINEAR_WRITE_SCOPES,
  })
  assert.deepEqual(connection.scopes, ['read', 'comments:create', 'issues:create'])
  assert.deepEqual(connection.writes, ['comment', 'status', 'sub-issue'])

  const read = await readProjectSecret('ogun', 'linear', store)
  assert.equal(read.state, 'granted')
  if (read.state !== 'granted') return
  // The store and the reported connection agree, which they did not before: the connection
  // used to fall back to `LINEAR_SCOPES` while the grant stored the empty set.
  assert.deepEqual(read.grant.scopes, connection.scopes)
})
