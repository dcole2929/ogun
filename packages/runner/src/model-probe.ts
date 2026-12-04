import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { MODEL_CATALOGUE, type RuntimeModels } from '@ogun/core'

const run = promisify(execFile)

/**
 * What models *this machine's* harnesses will actually accept, asked of the harnesses.
 *
 * ### Why this is a runner's answer and not the control plane's
 *
 * `runners.credentials` exists because the control plane used to read
 * `~/.claude/.credentials.json` on its own host and call the answer the runner's — right
 * on one box, wrong the moment there are two. A model catalogue is the same kind of fact
 * and was making the same mistake: a build-time list shipped by the server, describing
 * accounts and CLI versions it cannot see.
 *
 * Two runners can legitimately disagree. One has codex 0.148 and a ChatGPT account that
 * offers `ultra` on two models; another has 0.140 and a different plan. A list resolved
 * where the jobs do not run is a list that is right by luck.
 *
 * ### The two runtimes are not symmetrical, and pretending otherwise would be the bug
 *
 * **codex can be asked.** `codex debug models` renders its raw catalogue as JSON, with a
 * `supported_reasoning_levels` array per model — which is the effort matrix, from the
 * only authority on it. Nothing here hardcodes which models take `ultra`.
 *
 * **claude cannot.** There is no model-listing subcommand in claude-code 2.1.332:
 * `models`, `debug models` and `--list-models` are all unknown. So its entry is the
 * build's static list, and it is marked `probed: false` so that every surface can say
 * "this is what Ogun knows" rather than "this is what the machine reports". The honest
 * failure of an unprobed list is a model missing from a dropdown; the dishonest one would
 * be a list presented as measured when it was compiled.
 *
 * A probe that throws — binary absent, version too old for the subcommand, JSON that does
 * not parse — reports the static list for that runtime rather than nothing. A runner that
 * cannot describe itself must not thereby offer an empty catalogue, because an empty
 * catalogue reads as "no models" and is indistinguishable, at the far end, from a machine
 * with nothing installed.
 */
export async function probeModels(): Promise<RuntimeModels> {
  return { claude: claudeModels(), codex: await codexModels() }
}

/** The build's list, unprobed, because claude has no way to be asked. */
function claudeModels(): RuntimeModels['claude'] {
  return {
    probed: false,
    reason: 'claude has no model-listing command; this is the list this build was written with',
    models: (MODEL_CATALOGUE.claude ?? []).map((id) => ({
      id,
      // Claude's five, read off `--help` of 2.1.332. Not per-model: `--effort` is one
      // flag with one vocabulary, unlike codex where the levels differ by model.
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    })),
  }
}

/**
 * Codex's own catalogue, which carries the per-model effort matrix.
 *
 * `visibility: 'hide'` is reported rather than filtered. Codex hides four of its five
 * from its own picker, and a model that runs when it is named is one a worker should be
 * able to name — the flag is for a note beside it, not a reason to withhold it.
 */
async function codexModels(): Promise<RuntimeModels['codex']> {
  const fallback = {
    probed: false as const,
    models: (MODEL_CATALOGUE.codex ?? []).map((id) => ({
      id,
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    })),
  }
  try {
    // 20s and a cap on output: this runs on every claim, and a harness that hangs must
    // not hold up a heartbeat that also carries credential freshness.
    const { stdout } = await run('codex', ['debug', 'models'], {
      timeout: 20_000,
      maxBuffer: 8 * 1024 * 1024,
    })
    const raw = JSON.parse(stdout) as {
      models?: Array<{
        slug?: string
        visibility?: string
        default_reasoning_level?: string
        supported_reasoning_levels?: Array<{ effort?: string }>
      }>
    }
    const models = (raw.models ?? [])
      .filter((m): m is { slug: string } & typeof m => typeof m.slug === 'string')
      .map((m) => ({
        id: m.slug,
        efforts: (m.supported_reasoning_levels ?? [])
          .map((e) => e.effort)
          .filter((e): e is string => typeof e === 'string'),
        ...(m.visibility === 'hide' ? { hidden: true } : {}),
        ...(m.default_reasoning_level ? { defaultEffort: m.default_reasoning_level } : {}),
      }))
      .filter((m) => m.efforts.length > 0)
    // An empty answer is treated as a failed probe, not as "this account has no models":
    // the two are indistinguishable here and only one of them is ever true.
    return models.length === 0 ? { ...fallback, reason: 'codex reported no models' } : { probed: true, models }
  } catch (err) {
    return {
      ...fallback,
      reason: `codex could not be asked: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`,
    }
  }
}

/**
 * How long a probe is believed before the harness is asked again.
 *
 * Ten minutes, against a claim that happens every three seconds. The thing being
 * measured changes when somebody upgrades a CLI or switches an account — rare, and
 * neither is urgent to notice — while `codex debug models` spawns a process and returns
 * a couple of hundred kilobytes. Probing per claim would cost two hundred process
 * spawns per model that ever changes.
 *
 * It is not the credential window and should not be folded into it. A token expiring is
 * a thing with a deadline that admission refuses jobs over; a catalogue going stale
 * means a dropdown is briefly out of date. Different consequences, different clocks.
 */
export const MODEL_PROBE_TTL_MS = 10 * 60_000

let cached: { at: number; value: RuntimeModels } | undefined
let inFlight: Promise<RuntimeModels> | undefined

/**
 * The probe, memoised, and safe to call on every claim.
 *
 * Returns the last answer while a refresh is running rather than awaiting it, so the
 * heartbeat is never held up by a harness that is slow or hanging — the claim also
 * carries credential freshness, and a models probe must not be able to delay that.
 *
 * The very first call does await, because there is nothing to serve yet; it is once per
 * process start, and a runner with no answer at all would otherwise report an empty
 * catalogue, which reads as "no models" rather than "not asked yet".
 */
export async function currentModels(now = Date.now()): Promise<RuntimeModels> {
  if (cached && now - cached.at < MODEL_PROBE_TTL_MS) return cached.value
  if (cached) {
    // Stale but present: kick off a refresh and answer with what we have.
    if (!inFlight) {
      inFlight = probeModels()
        .then((value) => {
          cached = { at: Date.now(), value }
          return value
        })
        .finally(() => {
          inFlight = undefined
        })
    }
    return cached.value
  }
  inFlight ??= probeModels().finally(() => {
    inFlight = undefined
  })
  const value = await inFlight
  cached = { at: now, value }
  return value
}

/** Drops the cache so the next call re-probes. For tests and for an explicit refresh. */
export function forgetModelProbe(): void {
  cached = undefined
  inFlight = undefined
}
