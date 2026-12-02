import { heldProjectImages, projectImageLabel } from '@ogun/core'

/**
 * What this machine says it can do, every time it asks for work.
 *
 * The configured half is static — `ogun runner init` detects `claude`, `codex`, `docker`
 * once and stores them, and `--labels gpu` adds what cannot be detected. The other half
 * is the project images this box actually holds, and that half cannot be static: images
 * are built per project, at `ogun project add` time (§4.6), long after the machine
 * joined. A label set frozen at join would mean `ogun image build` silently not taking
 * effect until somebody re-ran `ogun runner init`, which is a second step nothing tells
 * you about — the same shape of invisible failure this label exists to remove.
 *
 * So it rides the claim, exactly as the credential outlook does and for the same reason:
 * the claim is already the heartbeat, it happens every `pollIntervalMs`, and a fact that
 * travels with it can never be more than one poll stale. A channel of its own would have
 * needed its own timer and its own failure mode — claiming but not reporting.
 */
export type LabelReporter = () => Promise<string[]>

/**
 * How long a reading of the local images is reused.
 *
 * The poll is three seconds by default and spawning `docker image ls` that often, forever,
 * to answer a question whose answer changes when a human runs a build, is a cost with no
 * reader. Thirty seconds is the other end of the trade: an operator who has just built an
 * image waits at most one half-minute before jobs for it are offered here, which is well
 * inside the time it takes to go and look at why nothing is running.
 *
 * The memo cannot cause a job to run against a missing image. `provision()` still checks
 * the image is present before starting a container, so the worst a stale reading does is
 * claim a job whose image was deleted in the last thirty seconds — the race that check
 * now exists for.
 */
const IMAGE_MEMO_MS = 30_000

/**
 * The labels to send with a claim: what the config says, plus a `project-image:<slug>` for
 * every project image on this disk.
 *
 * A reader and a clock are parameters so this is testable without a docker daemon, and
 * because the two things worth asserting about it — the union and the memo — are both
 * about *when* the reading happens rather than what docker says.
 */
export function labelReporter(input: {
  configured: string[]
  /**
   * The projects this machine has a local checkout of, which is only consulted under
   * `OGUN_IMAGE_OVERRIDE`. See below.
   */
  localProjects?: string[]
  held?: () => Promise<string[]>
  now?: () => number
  ttlMs?: number
}): LabelReporter {
  const held = input.held ?? heldProjectImages
  const now = input.now ?? Date.now
  const ttlMs = input.ttlMs ?? IMAGE_MEMO_MS

  let cached: string[] = []
  let readAt = -Infinity

  return async () => {
    if (now() - readAt >= ttlMs) {
      cached = await held()
      readAt = now()
    }
    /**
     * `OGUN_IMAGE_OVERRIDE` replaces the image *every* job on this machine runs in
     * (`pipeline.ts`), so on an overridden runner a project's own image is not what
     * decides whether its modifier can run — and holding its jobs back for a tag nothing
     * will open would break a documented escape hatch (docs/cli.md).
     *
     * Covered by enumerating the local checkouts, because a label set has to be a list of
     * names and the control plane's project list is not something this process holds. The
     * limitation is real and small: a project this runner clones from its remote and has
     * no local path for is not covered, and an operator using the override is a developer
     * working on a checkout they have.
     */
    const overridden = process.env.OGUN_IMAGE_OVERRIDE ? (input.localProjects ?? []) : []
    const images = [...new Set([...cached, ...overridden])].map(projectImageLabel)
    return [...new Set([...input.configured, ...images])]
  }
}

/**
 * The line the runner prints at startup for a project it has a checkout of and no image
 * for, or an empty array when there is nothing to say.
 *
 * Here rather than only in `ogun runner doctor`, because the runner is what somebody
 * starts and watches. A job needing an image this box has not built is now simply never
 * offered, and "never offered" looks exactly like "nothing is scheduled" from the outside
 * — the same silence the `cannot run jobs needing:` line above it exists to break.
 *
 * Only the projects with a local path can be listed: that map is all this process knows
 * about which projects exist. A project cloned from its remote is missing from this
 * warning and is still reported by `ogun project sync` and the Runs page, which read the
 * control plane's list rather than this disk.
 */
export function unbuiltProjectImages(input: {
  localProjects: string[]
  held: string[]
}): string[] {
  const have = new Set(input.held)
  return input.localProjects.filter((slug) => !have.has(slug)).sort()
}
