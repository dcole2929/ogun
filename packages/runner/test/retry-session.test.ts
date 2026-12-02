import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { access, stat, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import {
  buildRunArgs,
  createContainerSandbox,
  GUEST_WORKSPACE,
  runtimeStateMount,
  verificationOptions,
  type ContainerOptions,
} from '../src/sandbox/container.ts'

/**
 * The mount that makes a modifier's second round possible (§5.2), and the two ways it has
 * already been got wrong.
 *
 * `retry-loop.test.ts` drives the loop against a scripted sandbox, so it proves that the
 * runner *decides* to retry and re-delivers the rejection — and it proved exactly that
 * while every retry Ogun had ever attempted died in the container. Three of three ended
 * `claude exited 1: Claude configuration file not found at /home/dev/.claude/.claude.json`,
 * because `exec` is a `docker run` per invocation and the agent's state died with the
 * first container. The loop was never the problem and a test of the loop could not see it.
 *
 * So this file tests the other half, where the failures actually were: that the host
 * directory the runtime's config home is mounted from is decided once, created by the
 * runner, and the same on both rounds. All of it off `buildRunArgs` and
 * `runtimeStateMount`, which are pure — the alternative is a test that needs a docker
 * daemon and an image, which is how the docker-argument model stops being tested at all.
 */

const agentOpts = (over: Partial<ContainerOptions> = {}): ContainerOptions =>
  ({
    name: 'ogun-0123456789ab',
    hostWorkspace: '/tmp/ws',
    guestWorkspace: GUEST_WORKSPACE,
    permissions: 'modifier',
    runtime: 'claude',
    timeoutMs: 30 * 60_000,
    image: 'ogun/base:latest',
    ...over,
  }) as ContainerOptions

const mountFor = (args: string[], guestPath: string): string | undefined =>
  args
    .map((a, i) => (args[i - 1] === '--volume' ? a : undefined))
    .find((m) => m?.endsWith(`:${guestPath}`))

/**
 * The mount itself, named as the two runtimes' own config homes.
 *
 * Written out in the source rather than read from the image, so it is worth asserting
 * that what is written out is what the image sets: `ogun/base` exports
 * `CLAUDE_CONFIG_DIR=/home/dev/.claude` and `CODEX_HOME=/home/dev/.codex`, and a runtime
 * writing its session to a path nothing persists fails silently and identically to having
 * no mount at all.
 */
test("an agent container mounts a host directory at the runtime's config home", () => {
  assert.equal(
    mountFor(buildRunArgs(agentOpts(), 'ogun/base:latest'), '/home/dev/.claude'),
    `${join(tmpdir(), 'ogun-sessions', 'ogun-0123456789ab')}:/home/dev/.claude`,
  )
  assert.equal(
    mountFor(buildRunArgs(agentOpts({ runtime: 'codex' }), 'ogun/base:latest'), '/home/dev/.codex'),
    `${join(tmpdir(), 'ogun-sessions', 'ogun-0123456789ab')}:/home/dev/.codex`,
  )
})

/**
 * The property the retry rests on, stated as an equality.
 *
 * Round two is a second `docker run` of the same sandbox, so both rounds build their args
 * from the same options — and the directory has to be derived from something stable across
 * them. A path that picked up the round, the moment, or anything per-exec would leave
 * `--resume` asking a container that has never heard of the session, which is the failure
 * this mount exists to end and which no assertion about the loop would catch.
 */
test('both rounds of one job mount the same directory', () => {
  const [one, two] = [agentOpts(), agentOpts()].map((o) => buildRunArgs(o, 'ogun/base:latest'))
  assert.equal(
    mountFor(one!, '/home/dev/.claude'),
    mountFor(two!, '/home/dev/.claude'),
    'the second round would resume into a session the first round did not write',
  )
})

/**
 * And the other direction, which is what keeps this from being the thing
 * `credentialMounts` refuses to do.
 *
 * That function will not mount the host's own `~/.claude` and says why: 36MB on a working
 * machine, 22MB of it transcripts of every session in every repository, routinely carrying
 * secrets from other projects. A per-job directory is the answer to that, and it is only
 * the answer while the name is per-job.
 */
test('two jobs do not share one directory', () => {
  assert.notEqual(
    mountFor(buildRunArgs(agentOpts({ name: 'ogun-aaaaaaaaaaaa' }), 'ogun/base:latest'), '/home/dev/.claude'),
    mountFor(buildRunArgs(agentOpts({ name: 'ogun-bbbbbbbbbbbb' }), 'ogun/base:latest'), '/home/dev/.claude'),
  )
})

/**
 * Every egress policy, because this is where it broke the second time.
 *
 * `provision()` used to create the directory below its own `if (!allow) return` — the
 * early exit for a worker with no allowlist, which is both `egress: open` and
 * `egress: none`. `buildRunArgs` mounted it regardless, so docker was left to invent the
 * source, and docker invents it as an empty **root-owned** directory that a container
 * running as uid 1000 cannot write (verified in a container, both ways).
 *
 * On `open` that was silent and total: `open` is the one path that mounts a *real*
 * credential, the entrypoint seeds it with `cp … || true`, and the copy into a root-owned
 * directory fails and is swallowed — so the agent ran unauthenticated and reported
 * "Not logged in · Please run /login" about a token that was on the host all along.
 *
 * The assertion is on the decision rather than on the filesystem, because the decision is
 * what the two halves have to agree on: `provision()` creates whatever this returns.
 */
const policies: Array<ContainerOptions['egress']> = [undefined, 'open', 'none', ['example.com']]
for (const egress of policies) {
  test(`a container with egress ${JSON.stringify(egress)} still gets a state directory`, () => {
    const opts = agentOpts(egress === undefined ? {} : { egress })
    assert.ok(
      runtimeStateMount(opts),
      'an agent with no state directory cannot resume, and cannot be seeded a credential',
    )
    assert.ok(mountFor(buildRunArgs(opts, 'ogun/base:latest'), '/home/dev/.claude'))
  })
}

/**
 * And the verification container gets none, which is the leak half of the same mismatch.
 *
 * It runs under `…-verify`, which is not the name `provision()` created a directory for,
 * so every container job left behind one empty root-owned directory under
 * `/tmp/ogun-sessions` that `dispose()` never removed — and handed the project's test
 * suite an unwritable `~/.claude`. Mounting the agent's own directory here instead would
 * be worse, not better: it would put one agent's transcripts where a project's suite can
 * read and rewrite them.
 */
/**
 * The decision above, carried out: `provision()` really creates the directory, before any
 * `docker run`, for the policies that skip the gateway.
 *
 * This is the one test here that needs a daemon, and it is the only one that can fail for
 * the right reason. Everything above asserts what is *mounted*, and what was mounted was
 * never wrong — `buildRunArgs` asked for this directory under every policy from the day
 * the mount landed. What was wrong was that nothing created it, and the symptom is a
 * property of docker rather than of our arguments: a bind mount whose source is missing is
 * created by the daemon as an empty root-owned directory, which a container running as uid
 * 1000 cannot write. Asserting our own `mkdir` call instead would be asserting the fix
 * rather than the behaviour.
 *
 * Skipped rather than failed without docker, so the rest of the suite stays runnable on a
 * machine with none.
 */
const dockerHasBase = await (async () => {
  try {
    await promisify(execFile)('docker', ['image', 'inspect', 'ogun/base:latest'], {
      timeout: 20_000,
    })
    return true
  } catch {
    return false
  }
})()

for (const egress of ['open', 'none'] as const) {
  test(
    `provision creates the state directory for an \`egress: ${egress}\` worker`,
    { skip: dockerHasBase ? false : 'docker with ogun/base:latest is not available' },
    async () => {
      const opts = agentOpts({ name: `ogun-test-${egress}-state`, egress })
      const hostPath = runtimeStateMount(opts)!.hostPath
      const sandbox = createContainerSandbox(opts)

      await sandbox.provision()
      /**
       * Present, and ours. Docker would have created it too — as root, which is the whole
       * failure: on `egress: open` the entrypoint's `cp … || true` of the real credential
       * into it fails and is swallowed, and the agent runs unauthenticated.
       */
      await access(hostPath, constants.W_OK)
      assert.equal(
        (await stat(hostPath)).uid,
        process.getuid?.(),
        'docker invented this directory as root and the container cannot write it',
      )
      // The container user is uid 1000 and so is the runner; a real write is the property,
      // not the mode bits.
      await writeFile(join(hostPath, '.claude.json'), '{}')

      await sandbox.dispose()
      await assert.rejects(
        access(hostPath, constants.F_OK),
        'one job\'s transcripts outliving the job is the accumulating tree `credentialMounts` refuses',
      )
    },
  )
}

test('the verification container gets no runtime state directory', () => {
  const verify = verificationOptions(agentOpts())
  assert.equal(verify.name, 'ogun-0123456789ab-verify')
  assert.equal(runtimeStateMount(verify), undefined)
  const args = buildRunArgs(verify, 'ogun/base:latest')
  assert.ok(
    !args.some((a) => a.includes('ogun-sessions')),
    'a test suite has no session, and this name has no directory',
  )
})
