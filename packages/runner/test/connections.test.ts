import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { sealSecret, type Grant, type ProjectSecret } from '@ogun/core'
import { connectionReader, linearConnection } from '../src/sandbox/connections.ts'

/**
 * Turning what the host stores into what the gateway may put on a wire.
 *
 * The naive implementation is `if (secret.state === 'present') return secret.secret.expose()`
 * — one line, and it works. What it gets wrong is the whole of this file:
 *
 *  - it hands a sandbox a **personal API key**, which is everything its owner can do in
 *    that workspace forever, and which Linear attributes every write to by name;
 *  - it collapses six distinct reasons for "no credential" into one, so an operator whose
 *    control plane runs on another machine is told to reconnect an application;
 *  - it captures the token once, so a renewal never reaches a job that is already running.
 */

const grant = (over: Partial<Grant> = {}): Grant => ({
  // The application the grant came from, by name — `clientId` before the store was split
  // into shared applications and per-project grants.
  app: 'linear:acme',
  // `grantType` became required while this file was being written: a grant renews by
  // branching on it rather than on whether a refresh token happens to be present, so a
  // fixture without one describes a grant nothing could renew. `authorization_code` here
  // because this fixture carries a refresh token, which only that grant issues.
  grantType: 'authorization_code',
  access: sealSecret('lin_oauth_real_token'),
  refresh: sealSecret('lin_refresh_real'),
  expiresAt: Date.UTC(2030, 0, 1),
  obtainedAt: Date.UTC(2029, 11, 31),
  scopes: ['read'],
  actor: 'app',
  ...over,
})

const NOW = Date.UTC(2029, 11, 31, 12)

// ── the personal key is refused, and that is a decision ────────────────────

/**
 * A personal API key is a perfectly good credential *for the host* — it is what §4.13's
 * poll authenticates with when a project has not connected an application — and it is not
 * one for a sandbox. The asymmetry is the point, so it is asserted rather than left to the
 * comment: a `present` secret must never produce an injectable credential.
 */
test('a personal api key is never injectable into a sandbox', () => {
  const lookup = linearConnection({ state: 'present', secret: sealSecret('lin_api_personal') }, NOW)
  assert.equal(lookup.ok, false)
  assert.equal(lookup.ok === false && lookup.reason.includes('lin_api_personal'), false)
  // The refusal names the fix, because "not supported" sends nobody anywhere.
  assert.match(lookup.ok === false ? lookup.reason : '', /connect an application/i)
})

test('an oauth grant is injectable, and carries the Bearer-shaped token', () => {
  const lookup = linearConnection({ state: 'granted', grant: grant(), apiKeyIgnored: false }, NOW)
  assert.equal(lookup.ok, true)
  assert.deepEqual(lookup.ok && lookup.credential, {
    app: 'linear',
    accessToken: 'lin_oauth_real_token',
    scopes: ['read'],
  })
})

/**
 * An expired token is refused rather than injected.
 *
 * Injecting one produces a `401 AUTHENTICATION_ERROR` from Linear, which reads as "this
 * connection was revoked" — so an operator reconnects an application that is fine while the
 * actual cause is that nothing has polled since the token lapsed.
 */
test('an expired access token is refused, and says what renews it', () => {
  const lookup = linearConnection(
    { state: 'granted', grant: grant({ expiresAt: NOW - 1 }), apiKeyIgnored: false },
    NOW,
  )
  assert.equal(lookup.ok, false)
  assert.match(lookup.ok === false ? lookup.reason : '', /expired/)
})

/**
 * `expiring` is *not* refused. The token is valid right now, the control plane renews on
 * demand before its next poll, and the reader re-reads often enough to pick the new one up
 * mid-job. Refusing on a horizon here would refuse work for a credential about to be fine.
 */
test('a token with minutes left is still used', () => {
  const lookup = linearConnection(
    { state: 'granted', grant: grant({ expiresAt: NOW + 60_000 }), apiKeyIgnored: false },
    NOW,
  )
  assert.equal(lookup.ok, true)
})

/**
 * Six reasons, six sentences.
 *
 * `readProjectSecret` grew seven states precisely so these would not collapse into "no
 * linear key" (principle 6), and a lookup that flattened them would throw that away at the
 * last step. Each of these sends an operator somewhere different.
 */
test('every refusal reason is distinct, because every remedy is', () => {
  const states: ProjectSecret[] = [
    { state: 'present', secret: sealSecret('k') },
    { state: 'unconnected', clientId: 'client-abc' },
    { state: 'absent' },
    { state: 'empty' },
    { state: 'malformed', reason: 'grant is not an object' },
    { state: 'unreadable', reason: 'unexpected token }' },
  ]
  const reasons = states.map((s) => {
    const lookup = linearConnection(s, NOW)
    assert.equal(lookup.ok, false)
    return lookup.ok === false ? lookup.reason : ''
  })
  assert.equal(new Set(reasons).size, reasons.length)
  // `absent` names the thing that surprises people: the store is on the control plane's
  // machine, and a runner on a different box has nothing to read.
  assert.match(reasons[2] ?? '', /machine/)
})

// ── the reader ─────────────────────────────────────────────────────────────

const granted: ProjectSecret = { state: 'granted', grant: grant(), apiKeyIgnored: false }

/**
 * The first read is awaited in `provision()`.
 *
 * Without it, the agent's first Linear call — which a skill makes immediately — races a
 * cold cache and collects a 502 for a credential that was on disk all along. That is a
 * flake that hides on a laptop and appears under load, which is the worst shape of bug this
 * repository keeps finding.
 */
test('the first credential is there before the reader is handed over', async () => {
  const reader = await connectionReader('ogun', ['linear'], { read: async () => granted })
  assert.equal(reader.read().linear?.accessToken, 'lin_oauth_real_token')
})

test('a session granted nothing reads nothing, and never opens the store', async () => {
  let reads = 0
  const reader = await connectionReader('ogun', [], {
    read: async () => {
      reads++
      return granted
    },
  })
  assert.deepEqual(reader.read(), {})
  assert.equal(reads, 0)
})

/**
 * Inside the TTL the store is not re-read, and past it the value refreshes.
 *
 * The memo exists because `read()` is on a per-request path and `readProjectSecret` parses
 * a whole config file with zod; five seconds exists because a window longer than a retry
 * backoff defeats the point of re-reading at all.
 */
test('the store is re-read past the ttl, so a renewal reaches a running job', async () => {
  let now = 1_000_000
  let token = 'first'
  const reader = await connectionReader('ogun', ['linear'], {
    ttlMs: 5_000,
    now: () => now,
    read: async () => ({
      state: 'granted',
      grant: grant({ access: sealSecret(token) }),
      apiKeyIgnored: false,
    }),
  })

  assert.equal(reader.read().linear?.accessToken, 'first')
  token = 'renewed'

  // Inside the window: the old value, and no read.
  now += 1_000
  assert.equal(reader.read().linear?.accessToken, 'first')

  // Past it: the read is started, and the *next* caller sees the new value. The refresh is
  // deliberately not awaited — `read()` is called from a request handler on the gateway's
  // event loop, and blocking it on a file read is a cost with no matching benefit.
  now += 5_000
  reader.read()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(reader.read().linear?.accessToken, 'renewed')
})

/**
 * A read that told us *nothing* keeps the last good credential. `unreadable` is the only
 * one: an `EACCES` or an `EIO` is a fact about this moment, and dropping a working
 * credential over an I/O blip would end a job's connection for a reason nothing records —
 * reported as "linear is unreachable", which is the misnaming this whole path is careful
 * about.
 *
 * **This used to be asserted of `absent`, on the grounds that a control plane rewriting
 * `config.json` leaves a window with no file.** It does not: `writeConfigFile` writes a
 * temporary and `rename`s it, and `rename(2)` is atomic, so a concurrent read sees the old
 * bytes or the new ones and never nothing. What `absent` actually means is a grant that is
 * gone — `ogun disconnect linear` while a job is running — which is the case below.
 */
test('a read that told us nothing keeps the last good credential', async () => {
  let now = 1_000_000
  let answer: ProjectSecret = granted
  const reasons: string[] = []
  const reader = await connectionReader('ogun', ['linear'], {
    ttlMs: 5_000,
    now: () => now,
    read: async () => answer,
    onUnavailable: (_app, reason) => reasons.push(reason),
  })

  answer = { state: 'unreadable', reason: 'EIO' }
  now += 6_000
  reader.read()
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(reader.read().linear?.accessToken, 'lin_oauth_real_token')
  assert.equal(reasons.length, 1)
})

/**
 * A disconnect mid-job stops the credential at the next read rather than at the end of the
 * run.
 *
 * `disconnectProject` revokes the token at Linear first, so what was retained before this
 * was usually already dead — and "usually" is not the property a credential boundary is
 * supposed to have. The revoke is documented as best-effort precisely because Linear may be
 * unreachable, which is the case where the retained token still worked.
 */
test('a grant that was disconnected stops being injected', async () => {
  let now = 1_000_000
  let answer: ProjectSecret = granted
  const reader = await connectionReader('ogun', ['linear'], {
    ttlMs: 5_000,
    now: () => now,
    read: async () => answer,
    onUnavailable: () => undefined,
  })
  assert.equal(reader.read().linear?.accessToken, 'lin_oauth_real_token')

  answer = { state: 'absent' }
  now += 6_000
  reader.read()
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(reader.read().linear, undefined)
})

/**
 * ...but an *expired* grant is not transient, and holding the last good token would mean
 * the gateway spends the rest of the job collecting 401s from Linear for a credential it
 * already knows is dead.
 */
test('an expired grant drops the credential it replaced', async () => {
  let now = 1_000_000
  let answer: ProjectSecret = granted
  const reader = await connectionReader('ogun', ['linear'], {
    ttlMs: 5_000,
    now: () => now,
    read: async () => answer,
    onUnavailable: () => undefined,
  })

  answer = { state: 'granted', grant: grant({ expiresAt: now }), apiKeyIgnored: false }
  now += 6_000
  reader.read()
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(reader.read().linear, undefined)
})

// ── a write-capable grant is the boundary, not a wider permission ──────────

/**
 * The containment property write-back is built on, asserted at the one place it is enforced.
 *
 * A session granted `linear` can issue arbitrary GraphQL against the whole workspace — the
 * gateway's own header says so, and `connectionRequestRefusal` explicitly declines to tell a
 * query from a mutation. So the only thing standing between a prompt-injected agent and
 * every ticket in the workspace is whether the token it is handed can write. Ogun writes
 * host-side instead (`src/ticket.ts`), and this is what makes that the *only* way it writes.
 */
test('a grant that can write is not injectable into a sandbox', () => {
  for (const scopes of [
    ['read', 'comments:create'],
    ['read', 'issues:create'],
    ['read', 'comments:create', 'issues:create'],
    // Never requested by anything here, and a hand-edit or a consent screen where somebody
    // ticked the broad box really does produce it. It covers everything, so it is refused.
    ['read', 'write'],
    /**
     * The three ways a denylist of known write scopes would have let a grant through, and
     * the reason the gate is an allowlist instead. Every one of these is a grant that can
     * write and that `linearWritesAllowed` reports nothing for.
     */
    // A write scope Linear has and this build's table does not.
    ['read', 'timeSchedule:write'],
    ['read', 'admin'],
    // Case. `config.json` gets hand-edited (§4.5) and a person types `Write`.
    ['read', 'Write'],
    // One element holding two scopes, which `parseGrant` keeps without re-splitting.
    ['read write'],
    // Nothing recorded at all: the token response carried no `scope`, so what this token
    // can do is unknown — and unknown is refused at a boundary.
    [],
  ]) {
    const lookup = linearConnection(
      { state: 'granted', grant: grant({ scopes }), apiKeyIgnored: false },
      NOW,
    )
    assert.equal(lookup.ok, false, `${scopes.join(',')} was injected`)
    const reason = lookup.ok === false ? lookup.reason : ''
    /**
     * The refusal has to read as a sentence about what happened, not as a scope mismatch.
     * The operator asked for a worker to be able to read Linear and is being told it cannot,
     * so the message has to say what the grant is, that an agent in a container is therefore
     * not given it, and — because the thing they will otherwise conclude is that write-back
     * is broken — that the writes happen on the runner instead.
     */
    assert.match(reason, /not given it/)
    assert.match(reason, /after the container exits/)
    assert.match(reason, /Write-back still works/)
    // And no part of the token is in it.
    assert.equal(reason.includes('lin_oauth_real_token'), false)
  }
})

/**
 * `read` alone is still injectable, which is the other half of the claim: this refuses a
 * capability rather than the connection.
 */
test('a read-only grant is unaffected by the write refusal', () => {
  const lookup = linearConnection(
    { state: 'granted', grant: grant({ scopes: ['read'] }), apiKeyIgnored: false },
    NOW,
  )
  assert.equal(lookup.ok, true)
})

/**
 * A grant that *becomes* write-capable mid-job stops flowing immediately.
 *
 * `connectionReader` keeps the last good credential across a read that told it nothing. It
 * must not keep one across this: an operator running `ogun connect linear` to widen a grant
 * from `read` — which is the upgrade path for every project connected before write-back —
 * while a thirty-minute job is in flight would otherwise leave that job carrying an
 * injectable token for the rest of its run. The boundary would hold everywhere except the
 * window somebody actually changed something in, which is the window it matters in.
 */
test('a grant that gains write scopes drops the credential it replaced', async () => {
  let now = 1_000_000
  let answer: ProjectSecret = granted
  const reader = await connectionReader('ogun', ['linear'], {
    ttlMs: 5_000,
    now: () => now,
    read: async () => answer,
    onUnavailable: () => undefined,
  })
  assert.equal(reader.read().linear?.accessToken, 'lin_oauth_real_token')

  answer = {
    state: 'granted',
    grant: grant({ scopes: ['read', 'comments:create'] }),
    apiKeyIgnored: false,
  }
  now += 6_000
  reader.read()
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(reader.read().linear, undefined)
})

/**
 * A five-second TTL over a thirty-minute job is 360 reads. An unconnected project would
 * print 360 identical lines into the runner's log, and a log nobody reads reports nothing.
 */
test('a repeated failure is reported once, not once per read', async () => {
  let now = 1_000_000
  const reasons: string[] = []
  const reader = await connectionReader('ogun', ['linear'], {
    ttlMs: 5_000,
    now: () => now,
    read: async () => ({ state: 'absent' }),
    onUnavailable: (_app, reason) => reasons.push(reason),
  })

  for (let i = 0; i < 5; i++) {
    now += 6_000
    reader.read()
    await new Promise((resolve) => setImmediate(resolve))
  }
  assert.equal(reasons.length, 1)
})

/**
 * A rejected refresh must not become an unhandled rejection: this runs on the runner's
 * event loop, and an unhandled rejection out of the credential path takes the process down
 * — and every other job on the machine with it.
 */
test('a store that throws does not take the runner down', async () => {
  let now = 1_000_000
  let fail = false
  const reader = await connectionReader('ogun', ['linear'], {
    ttlMs: 5_000,
    now: () => now,
    read: async () => {
      if (fail) throw new Error('EACCES')
      return granted
    },
    onUnavailable: () => undefined,
  })

  fail = true
  now += 6_000
  reader.read()
  await new Promise((resolve) => setImmediate(resolve))
  // The last good value survives, and nothing threw.
  assert.equal(reader.read().linear?.accessToken, 'lin_oauth_real_token')
})
