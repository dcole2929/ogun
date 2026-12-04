import { parse as parseYaml } from 'yaml'
import { z } from 'zod'
import { cycleConfigSchema } from './cycle.ts'
import { sourceSchema } from './source.ts'
import { egressSchema } from './egress.ts'
import { envSchema, type EnvConfig } from './env.ts'
import { servicesSchema, type ServicesConfig } from './services.ts'
import { EFFORT_LEVELS, effortsFor } from './models.ts'
import { CONNECTED_APPS } from '../connections.ts'
import { needsProjectImage, projectImageLabel } from '../image.ts'
/**
 * `MODEL_ROLES` used to be declared here. It lives in `models.ts` now, beside the table
 * that turns a role into a model id and the environment variables that change it — the
 * whole of which was previously invisible inside the runner. Re-exported from
 * `config/index.ts` like everything else in this directory, so `import { MODEL_ROLES }
 * from '@ogun/core'` is unchanged.
 */

export const RUNTIMES = ['claude', 'codex'] as const
export type Runtime = (typeof RUNTIMES)[number]

/** What the agent may do *inside* the sandbox. Publishing is not on this list — it is
 *  a host-side pipeline step, not an agent capability (§4.6). */
export const PERMISSION_PROFILES = ['observer', 'reviewer', 'modifier'] as const
export type PermissionProfile = (typeof PERMISSION_PROFILES)[number]

export const SANDBOX_KINDS = ['container', 'worktree'] as const
export type SandboxKind = (typeof SANDBOX_KINDS)[number]

/**
 * The skill a bootstrap worker is required to bind, by name.
 *
 * Named here rather than only in `skills/` because `workerSchema` refuses a
 * `bootstrap:` worker that binds anything else, and a string a schema enforces belongs
 * next to the schema that enforces it.
 */
export const CONTAINERISE_SKILL = 'containerise-a-project'

/**
 * The two files that decide whether a project can be worked on at all, written down once.
 *
 * There were three copies of the second string before this: the runner's refusal messages,
 * the `self-gating` lens's list of paths that must be announced, and the gate that reads a
 * containerisation patch's proposed test command. Three copies of a path is three chances
 * for one of them to keep pointing at the old name — and the failure is silent in the
 * direction that matters, because a `self-gating` lens looking for a path nothing writes
 * any more simply never fires.
 *
 * Workspace-relative and posix-separated, because that is how they are compared: against
 * `git diff --name-only` output and against `git show <sha>:<path>`, neither of which
 * knows what a backslash is.
 */
export const PROJECT_CONFIG_PATH = '.ogun/config.yaml'
export const PROJECT_DOCKERFILE_PATH = '.ogun/Dockerfile'

/**
 * The one exemption from `modifierReadiness`, spelled as a closed set so that it can only
 * ever be the exemptions somebody argued about (§4.3).
 *
 * ### The paradox this exists to break
 *
 * A modifier is refused unless its project has a `.ogun/Dockerfile` and a
 * `tests.command`, because its patch is only publishable once the project's own suite has
 * been run against it — and a suite cannot run in `ogun/base`, which carries the agent
 * CLIs and none of the project's toolchain. So the file that makes a repository workable
 * by Ogun is the one file Ogun cannot be asked to write. Somebody writes it by hand, for
 * every repository, and it demands knowing what the base image does, that the docker
 * socket is never mounted, and that the container runs `--network none` — none of which a
 * project's owner has any reason to know.
 *
 * `bootstrap: project-image` names the way out. Such a worker runs in `ogun/base` — which
 * is what `imageFor` already gives anything that is not a modifier — and is graded by the
 * `project-image` lens instead of the tests lens: the host builds the `.ogun/Dockerfile`
 * the patch proposes and runs the patch's own `tests.command` **inside the image it just
 * built**. That gate is strictly stronger than the ordinary one, because it proves the
 * image and the suite together rather than assuming the image.
 *
 * ### Why this cannot be spelled on an ordinary worker
 *
 * Two independent reasons, and the second is the one that matters.
 *
 * The `.check()` below refuses the field on anything that is not a `modifier`, in a
 * `container`, bound to `containerise-a-project`. So writing it on a worker that fixes
 * findings does not produce a worker that skips its test gate; it produces a config that
 * does not parse, naming the three fields.
 *
 * And even if it parsed, it would buy nothing. The `project-image` lens **refuses any
 * patch that is not a containerisation**: no `.ogun/Dockerfile` in the diff, or one line
 * changed outside `.ogun/`, and the gate fails. There is no path through here that
 * publishes application code without a suite having passed over it. The exemption is from
 * *which* gate applies, never from being gated — which is why it can be narrow rather
 * than merely discouraged.
 *
 * A closed set rather than a boolean because a second bootstrap kind is a thing somebody
 * will want (a `.ogun/config.yaml` for a project that has none, say), and `bootstrap:
 * true` would have to be reinterpreted the day it arrives. An unknown value fails to
 * parse rather than being ignored, on the same grounds `connections:` gives: a name this
 * build does not recognise has no safe interpretation.
 */
export const BOOTSTRAP_KINDS = ['project-image'] as const
export type BootstrapKind = (typeof BOOTSTRAP_KINDS)[number]

/**
 * How long a worker may run before it is given up on, when it does not say.
 *
 * Named rather than inlined because admission reads it too: a credential preflight has to
 * know how long the job it is about to admit could still be running, and a second literal
 * `30 * 60_000` somewhere else would drift from this one the first time either moved.
 */
export const DEFAULT_WORKER_TIMEOUT_MS = 30 * 60_000

export const lensSchema = z.object({
  name: z.string().min(1),
  method: z.enum(['tool', 'agent']),
  /** tool lenses only */
  command: z.string().optional(),
  /** agent lenses only */
  prompt: z.string().optional(),
  model: z.string().optional(),
})
export type Lens = z.infer<typeof lensSchema>

/**
 * Who grades this worker's patch, when the `review` agent lens runs.
 *
 * ### Why this is a block and not a string
 *
 * The lens used to be handed `resolveModel(job.runtime, 'reviewer')` and nothing else, so
 * a worker had exactly one reviewer: whatever its *own* runtime's `reviewer` role
 * resolved to. That is a sensible default and a bad only-option. The thing people
 * actually ask for is a second opinion from a different house — claude writes, an OpenAI
 * model reads — and "a different model" and "a different harness" are not the same
 * request, so there are two keys.
 *
 * ### `model` works. `runtime` is refused, with the reasons.
 *
 * `model:` is honoured end to end today: the lens already takes a model id, the sandbox
 * already has the credential path for its own runtime, and the gateway already splices
 * the right vendor's token by hostname.
 *
 * `runtime:` is refused by `workerSchema` below when it differs from the worker's own,
 * because four things would silently be wrong rather than one loudly:
 *
 *  1. `containerCommand` prefixes every non-raw exec with the *sandbox's* runtime binary,
 *     so a codex reviewer's argv would be handed to `claude`;
 *  2. `credentialStubs(opts.runtime)` places one runtime's credential-shaped file, so the
 *     other CLI starts up unauthenticated;
 *  3. `resolveEgressAllow(policy, runtime)` builds a per-runtime allowlist on purpose —
 *     "a claude worker carries no OpenAI rule and vice versa" — so the second harness has
 *     no route to its own API;
 *  4. `workerRequirements` would have to make the job need *both* binaries on the runner,
 *     and admission would have to preflight *both* credentials, or the job is dispatched
 *     to a machine that cannot run half of it.
 *
 * None of those produces a readable failure. Refused here, named, is the better one.
 */
export const reviewerSchema = z.object({
  /**
   * The harness the reviewer runs on. Only the worker's own, today — see above. Spelled
   * anyway, rather than left out, because the field is what the refusal can point at: a
   * person who wants cross-house review finds a sentence naming the four seams instead of
   * a key that does not exist.
   */
  runtime: z.enum(RUNTIMES).optional(),
  /**
   * A role name or a concrete model id, same vocabulary as `worker.model`.
   *
   * Absent means the `reviewer` role for the worker's runtime — deliberately **not** the
   * worker's own model. A patch graded by the model that wrote it is the cheap half of a
   * second opinion and the wrong half (§4.7), and that must never become the accidental
   * default. Setting it to the worker's model by hand is a person's call, and the runner
   * notes on the timeline when the two coincide so it is a decision rather than a
   * surprise.
   */
  model: z.string().min(1).optional(),
})
export type ReviewerConfig = z.infer<typeof reviewerSchema>

export const verifySchema = z.object({
  expectations: z.array(lensSchema).default([]),
  /** Drop specific defaults by name rather than replacing the whole set. */
  skipDefaultLenses: z.array(z.string()).default([]),
  /** `none` for non-code work where the standing rubric is meaningless. */
  lensProfile: z.enum(['default', 'none']).default('default'),
  /** Who reads the diff when the `review` lens runs. See `reviewerSchema`. */
  reviewer: reviewerSchema.optional(),
})
export type VerifyConfig = z.infer<typeof verifySchema>

export const workerSchema = z.object({
  skill: z.string().min(1),
  runtime: z.enum(RUNTIMES).default('claude'),
  /**
   * Which model this worker runs on: a role from `MODEL_ROLES`, or a concrete model id.
   *
   * Both are first-class now and the second one is new. `worker` and `reviewer` are in
   * every config in the field and keep meaning what §4.7 says they mean — cheap model on
   * the work, strong model on judgment — but they are a way of saying it rather than the
   * only way, and `model: claude-opus-5` is now a thing a worker may plainly state.
   *
   * Still a `string` rather than an enum, and that is the decision: Ogun has no catalogue
   * of models and must not grow one. A closed list here is wrong the week after it is
   * written, and wrong in the direction that refuses the model somebody is paying for.
   * What was replaced is the *heuristic* — `resolveModel` used to treat "contains a
   * hyphen" as the test for a literal id, so `model: opus` resolved to no model at all
   * and the run silently used the harness's own default under a name somebody chose.
   *
   * The empty string is kept and means what it means for the env overrides: send no `-m`,
   * let the harness pick. That is the portable answer when a pin turns out to be wrong on
   * a new machine, and it is the one spelling that cannot be confused with a model id.
   */
  model: z.string().optional(),
  /**
   * How hard this worker's model is asked to think.
   *
   * A closed set, unlike `model:` — `claude --effort` takes exactly these five words and
   * refuses anything else, so a typo here is a run that dies at the harness rather than a
   * value worth passing through. Codex spells it `-c model_reasoning_effort=<level>`;
   * both translations live in the runner's presets.
   *
   * Omitted means Ogun sends no effort flag at all, which is not the same as `medium`: it
   * leaves the harness and the account's own default in charge, and that is the right
   * answer for a worker nobody has tuned.
   */
  effort: z.enum(EFFORT_LEVELS).optional(),
  /**
   * Whether this worker's container starts the project's own stack (`services.start`).
   *
   * **Omitted means derive it**, which is the behaviour every existing worker has and
   * keeps: a job that works in the project's image gets the stack, and one reading a
   * ticket in `ogun/base` does not. Stating `true` or `false` overrides that.
   *
   * It is a field rather than a derivation alone because the two questions came apart.
   * "Does this worker edit the repository" and "does this worker need the app running"
   * were the same answer for every worker that existed when the derivation was written,
   * and they are not the same question: a modifier changing a README needs no database,
   * and a read-only worker that has to query one needs the stack it is not getting.
   * Deriving it was right while nothing could tell the two apart; a worker that can say
   * is better than a worker that is guessed at.
   *
   * There was a `services: false` in a config in the field for weeks doing nothing at
   * all, because the key did not exist here and the parse dropped it — the right thing
   * happened anyway, for an unrelated reason, which is the worst way for a setting to
   * appear to work. This is that key, and it now means what it looked like it meant.
   */
  services: z.boolean().optional(),
  permissions: z.enum(PERMISSION_PROFILES).default('reviewer'),
  sandbox: z.enum(SANDBOX_KINDS).default('container'),
  /** Overrides the skill's own default_prompt. Usually absent. */
  prompt: z.string().optional(),
  schedule: z.string().optional(),
  /** IANA name. Defaults to the control plane's own timezone, since "3am" in a config
   *  file means three in the morning where you are. */
  timezone: z.string().optional(),
  onMissed: z.enum(['skip', 'runOnce']).default('skip'),
  enabled: z.boolean().default(true),
  /**
   * Extra capability labels a runner must advertise before it may claim this worker's
   * jobs — for things Ogun cannot detect by looking for a binary: `gpu`, `vpn`,
   * `staging-db`. See `workerRequirements`, which is what actually reads this.
   *
   * *Added to* what the worker's own shape implies, never a replacement for it. The
   * previous wording here — "derived when omitted" — reads as though declaring the field
   * takes the derivation over, and that reading has a silent failure: a `container`
   * worker declaring `requires: [gpu]` would stop requiring `docker`, and its jobs would
   * be offered to a machine that cannot run them. Nothing about writing "this also needs
   * a GPU" says "and it no longer needs Docker".
   */
  requires: z.array(z.string()).optional(),
  timeoutMs: z.number().int().positive().default(DEFAULT_WORKER_TIMEOUT_MS),
  /**
   * Which hosts this worker's sandbox may reach (§4.6). Absent means the default
   * allowlist for its runtime — see `egressSchema`, which is also why absent is not
   * spelled `.default(...)` here: "the worker said nothing" and "the worker asked for
   * exactly the defaults" are the same policy, but only the first can be told apart from
   * `egress: []` when this config is round-tripped back into yaml by the UI.
   */
  egress: egressSchema.optional(),
  /**
   * Which connected applications this worker's skill may call at runtime, from inside the
   * sandbox — `connections: [linear]` and nothing else today (§4.13, ADR-0010).
   *
   * **Absent is the default and absent means none**, which is the field's entire reason
   * for existing. Putting `api.linear.app` on the *gateway's* standing allowlist would have
   * been three lines and would have given every worker on the machine a credentialed path
   * to the project's issue tracker — including `adversarial-review`, which is pointed at
   * untrusted repository content on purpose and whose whole threat model is that the
   * content is trying to make it do something. A reviewer reading code has no business
   * calling Linear, and the way it has no business is that nobody wrote this line for it.
   *
   * Declaring it grants three things at once, which is why it is one field rather than a
   * host in `egress:` plus a credential somewhere:
   *
   *  1. the application's hosts join *this session's* allowlist, not the gateway's;
   *  2. the gateway will splice this project's real credential into requests to them;
   *  3. the container is told the connection exists, and given a placeholder.
   *
   * The credential spliced in is the project's whole grant, and that grant can write:
   * `comments:create` and `issues:create` (ADR-0014). So a worker with this field can
   * comment on any ticket and move any card in any team the grant reaches — which is the
   * point for a `scope-a-ticket` that owes the filer a reason, and is why the field stays
   * one line per worker rather than a standing allowlist. There is no per-team or
   * per-ticket scope on a Linear access token, so what bounds this is which workers
   * declare it.
   *
   * What it does **not** grant is any part of ticket selection. `admitsTicket` runs
   * host-side and returns a brand a sandbox cannot mint, so a skill with this field can
   * read and answer a ticket it was already given and cannot choose which tickets Ogun
   * works on. See `src/connections.ts`.
   */
  connections: z.array(z.enum(CONNECTED_APPS)).min(1).optional(),
  /**
   * That this worker exists to make the project runnable, rather than to change it
   * (§4.3, ADR-0016). Absent on every ordinary worker, which is nearly all of them.
   *
   * See `BOOTSTRAP_KINDS` for what it grants and why an ordinary worker cannot wear it.
   * The `.check()` below is half of that answer; the `project-image` lens is the other
   * half and is the one that would still hold if this schema were bypassed entirely.
   */
  bootstrap: z.enum(BOOTSTRAP_KINDS).optional(),
  verify: verifySchema.optional(),
})
  /**
   * `services: true` on a worker whose container has no stack in it, refused here.
   *
   * `services.start` is baked into the *project's* image, and only a modifier runs there
   * — everything else runs in `ogun/base`, which contains no project and therefore no
   * script to run. So an opt-in from a reviewer or observer is not a preference this
   * build has yet to honour; it is a request that cannot be met, and the honest moment
   * to say so is while somebody is editing the file.
   *
   * `services: false` is accepted from anybody, because turning something off that was
   * never going to happen is harmless and reads as intent.
   *
   * A `bootstrap:` worker is also refused: its whole job is to produce the image that
   * would contain the stack, so by definition it has no stack to start.
   */
  .check((ctx) => {
    const { services, permissions, bootstrap } = ctx.value
    if (services !== true) return
    if (permissions === 'modifier' && !bootstrap) return
    ctx.issues.push({
      code: 'custom',
      input: services,
      path: ['services'],
      message: bootstrap
        ? 'a `bootstrap:` worker builds the image that would hold the stack, so there is ' +
          'no stack for it to start. Remove `services: true`.'
        : `\`services: true\` needs the project's image, and a \`${permissions}\` worker runs ` +
          'in ogun/base, which holds no project and no `services.start` to run. Only a ' +
          'modifier can start the stack; remove the line, or make this worker a modifier ' +
          'if it genuinely has to talk to the app.',
    })
  })
  /**
   * An effort level the chosen runtime and model will not honour, refused here.
   *
   * `ultra` is the whole of this: codex has it, claude does not, and three of codex's own
   * five models stop at `max`. Caught at parse rather than at the harness because the two
   * runtimes fail differently and one of them does not fail at all — `claude --effort`
   * refuses a word outside its five, while codex takes `-c model_reasoning_effort=`
   * anything and ignores what it does not recognise. Probed: codex accepts a nonsense key
   * and a nonsense value and still reports `config loaded`.
   *
   * So on codex this is the only place a wrong level can be noticed. Without it, a worker
   * set to `ultra` on `gpt-5.6-luna` runs at the model's default for weeks and reports an
   * effort it never applied, which is the exact shape of silent failure this file exists
   * to prevent.
   */
  .check((ctx) => {
    const { effort, runtime, model } = ctx.value
    if (effort === undefined) return
    const allowed = effortsFor(runtime, model)
    if (allowed.includes(effort)) return
    ctx.issues.push({
      code: 'custom',
      input: effort,
      path: ['effort'],
      message:
        `\`${effort}\` is not an effort level ${model ?? runtime} accepts — ` +
        `${runtime === 'claude' ? 'claude' : (model ?? 'this codex model')} takes ` +
        `${allowed.join(', ')}. ${
          effort === 'ultra'
            ? '`ultra` is codex-only, and only on gpt-5.6-sol and gpt-5.6-terra.'
            : ''
        }`.trim(),
    })
  })
  /**
   * Two ways of declaring a connection that cannot work, refused where they are written.
   *
   * Both are the same shape of mistake — asking for a credential to be spliced in at a
   * gateway the sandbox is not talking to — and both fail *silently* if allowed through.
   * The agent starts, reaches Linear with a placeholder or does not reach it at all, and
   * reports an authentication failure that names the workspace credential. An operator
   * then rotates a key that was never used.
   *
   * `egress: open` is the sharper of the two. It has no gateway at all (ADR-0010's named
   * escape hatch), so a `connections:` beside it is not merely ineffective: it reads as a
   * *narrowing* — "this worker may reach one extra application" — sitting next to
   * unrestricted internet plus a real mounted model credential. Refusing it stops the
   * config from carrying a claim in the opposite direction to what it does.
   *
   * `sandbox: worktree` is refused rather than warned, which is a deliberate difference
   * from how `egress:` is treated on a worktree (dropped, with a note on the timeline).
   * The reason is that there is nothing to protect: a worktree agent runs as the runner,
   * on the runner's network, with read access to the runner's home — which is where
   * `~/.ogun/config.json` and the project's Linear grant live. Injecting a credential into
   * a process that can already read the file it came from is theatre, and theatre is worse
   * than nothing because it reads like a protection. A note on the timeline would say
   * "this was not applied"; a refusal says "this was never a thing you could ask for".
   */
  .check((ctx) => {
    const worker = ctx.value
    if (!worker.connections || worker.connections.length === 0) return
    if (worker.egress === 'open' || worker.egress === 'none') {
      ctx.issues.push({
        code: 'custom',
        input: worker,
        path: ['connections'],
        message:
          `\`connections:\` needs the egress gateway, and \`egress: ${worker.egress}\` has ` +
          'none — `open` bypasses it entirely and `none` is an airgap. Declare the extra ' +
          'hosts your suite needs as a list instead, or drop `connections:`',
      })
    }
    if (worker.sandbox !== 'container') {
      ctx.issues.push({
        code: 'custom',
        input: worker,
        path: ['connections'],
        message:
          '`connections:` needs `sandbox: container`. A worktree agent runs as the runner, ' +
          'on the runner\'s network, and can already read the config.json the credential ' +
          'would be read from — so there is nothing for the gateway to keep out of it',
      })
    }
  })
  /**
   * The narrow half of the exemption: `bootstrap:` is refused on any worker that is not
   * the one it was written for (§4.3, ADR-0016).
   *
   * Refused where it is written, and refused rather than ignored, because of what the
   * field *does*. It is the one key in this schema that changes which gate a patch is held
   * to, and a key like that on an ordinary worker is the way somebody eventually publishes
   * unverified code — not maliciously, but by copying a stanza that worked. A warning
   * would record that; a refusal stops the config from parsing, with the offending fields
   * named, thirty seconds before anybody is confused.
   *
   * Three constraints, and each is a property the `project-image` lens or the runner
   * depends on rather than a matter of taste:
   *
   *  - `permissions: modifier`, because the worker writes files. An `observer` or
   *    `reviewer` gets a read-only mount and could not write a Dockerfile at all, so the
   *    field on one of those is a config that cannot do what it says.
   *  - `sandbox: container`, because the gate runs the proposed suite in a *second*
   *    container built from the patch's own Dockerfile, and only the container sandbox has
   *    an image to override. A worktree bootstrap worker would also be a modifier editing
   *    files directly on the host, which `allowSandboxDowngrade` exists to refuse.
   *  - `skill: containerise-a-project`, which is what makes this narrow rather than merely
   *    discouraged. Spelling `bootstrap:` on a worker that fixes findings now also means
   *    pointing it at the skill whose entire text is "read this repository and write its
   *    Dockerfile" — at which point it is no longer that worker. A repository may still
   *    ship its own `containerise-a-project` under `.agents/skills/`, which overrides the
   *    built-in (see `skills/README.md`); that is the documented specialisation path and
   *    it stays open, since the gate does not care who wrote the skill.
   */
  .check((ctx) => {
    const worker = ctx.value
    if (!worker.bootstrap) return
    const wrong: string[] = [
      ...(worker.permissions === 'modifier' ? [] : ['`permissions: modifier` (it writes files)']),
      ...(worker.sandbox === 'container'
        ? []
        : ['`sandbox: container` (the gate builds and runs an image)']),
      ...(worker.skill === CONTAINERISE_SKILL
        ? []
        : [`\`skill: ${CONTAINERISE_SKILL}\` (this field exists for that skill alone)`]),
    ]
    if (wrong.length === 0) return
    ctx.issues.push({
      code: 'custom',
      input: worker,
      path: ['bootstrap'],
      message:
        `\`bootstrap: ${worker.bootstrap}\` exempts a worker from the image and ` +
        'test-command requirements every other modifier is held to, so it is only ' +
        `accepted on the worker it was written for. This one is missing ${wrong.join(', ')}. ` +
        'Remove the line, or make the worker the one it describes',
    })
  })
  /**
   * A reviewer on a different harness than the worker, refused where it is written.
   *
   * `reviewerSchema` lists the four things that would be wrong — the binary the sandbox
   * prefixes, the credential stub it stages, the per-runtime egress allowlist, and the
   * capability the job would have to require of a runner — and the reason this is a
   * refusal rather than a warning is that not one of them fails legibly. A codex
   * reviewer's argv handed to `claude` exits non-zero with a usage error, which
   * `runReviewLens` reads as "no verdict file", which `reviewVerdict` correctly reports as
   * an unreviewed patch. The run then ends `changes-requested` citing a reviewer that
   * never answered, and nothing anywhere says the wrong binary was invoked.
   *
   * Refused only when it *differs*. Writing the worker's own runtime out longhand is
   * harmless, and is how a config says "yes, deliberately the same house".
   */
  .check((ctx) => {
    const worker = ctx.value
    const wanted = worker.verify?.reviewer?.runtime
    if (!wanted || wanted === worker.runtime) return
    ctx.issues.push({
      code: 'custom',
      input: worker,
      path: ['verify', 'reviewer', 'runtime'],
      message:
        `this worker runs on \`${worker.runtime}\` and asks to be reviewed on ` +
        `\`${wanted}\`. Cross-harness review is not wired yet: the sandbox prefixes every ` +
        "agent invocation with its own runtime's binary, stages only that runtime's " +
        'credential, and builds a per-runtime egress allowlist — so the reviewer would be ' +
        'started as the wrong CLI, unauthenticated, with no route to its own API, and the ' +
        'run would report an unreviewed patch rather than a misconfiguration. ' +
        '`verify.reviewer.model` chooses a different model on this runtime and does work',
    })
  })
export type WorkerConfig = z.infer<typeof workerSchema>

/**
 * The capability labels a runner must advertise before it may claim a job for this
 * worker (§4.5) — `jobs.requires`, and the left-hand side of the `requires <@ labels`
 * test the claim query makes.
 *
 * Three sources, unioned, and the union is the point. The derived half is what the
 * worker's shape implies and no config can waive: a `codex` runtime needs the `codex`
 * binary, a `container` sandbox needs `docker`, and a modifier that runs in its project's
 * image needs a machine that holds that image (`projectImageLabel`). The declared half is
 * `requires:` — the capabilities Ogun has no way to detect, which is why they can only be
 * asserted by hand at both ends (`ogun runner init --labels gpu` on the machine,
 * `requires: [gpu]` on the worker).
 *
 * The project image is derived here rather than checked by the runner mid-run for the
 * reason `projectImageLabel` gives: discovered inside the sandbox it costs a `runs` row,
 * an attempt and a recorded failure for a machine that was never ready, once per poll,
 * forever. Discovered here it costs a queued job that `reach.ts` can name.
 *
 * `projectSlug` is required rather than optional, because the half of this derivation a
 * caller forgets is the half that silently stops being enforced — which is exactly how
 * `requires:` came to be honoured by nobody for as long as it was.
 *
 * The declared half was being dropped entirely: the derivation lived in `cycles.ts` and
 * never looked at the worker's config, so `requires:` was parsed by the schema, stored
 * in `workers.config`, echoed back by the API and preserved through UI edits — and read
 * by nothing. A worker asking for a GPU was offered to every runner, and found out by
 * failing on whichever machine happened to be free.
 *
 * Lives here rather than beside its one caller because it now has two, and they hold a
 * worker in different shapes: the foreman holds a `workers` row (columns plus a jsonb
 * `config`), and the sync-time check holds a `WorkerConfig` straight out of the file.
 * Two derivations of the same set is how the queue and the warning about the queue end
 * up disagreeing about which labels a job needs.
 *
 * Order is derived-then-declared and duplicates are dropped, so the array is stable for
 * a given worker: it is stored on every job row and shown in the UI, and a set that
 * reshuffles makes diffs and screenshots lie about a change that did not happen.
 */
export function workerRequirements(
  worker: Pick<WorkerConfig, 'runtime' | 'sandbox' | 'permissions'> & {
    requires?: string[] | undefined
    bootstrap?: string | undefined
  },
  projectSlug: string,
): string[] {
  const derived = [
    worker.runtime,
    ...(worker.sandbox === 'container' ? ['docker'] : []),
    ...(needsProjectImage(worker) ? [projectImageLabel(projectSlug)] : []),
  ]
  // Trimmed and emptied-out, because these reach a postgres array comparison against
  // labels that `listFlag` already trimmed on the way in. A `requires: ["gpu "]` that
  // matches nothing on any machine is indistinguishable from the feature being broken.
  const declared = (worker.requires ?? []).map((label) => label.trim()).filter(Boolean)
  return [...new Set([...derived, ...declared])]
}

/**
 * How this repository runs its own suite (§9's tests-must-pass gate).
 *
 * Project-level, not per-worker: one repo has one way to run its tests, and a command
 * that could differ per worker is a knob whose only use is letting one modifier hold
 * itself to a weaker standard than another.
 *
 * The command is run by a shell inside the sandbox, so `pnpm -s test && pnpm lint` is a
 * legitimate value. There is no default: guessing at `npm test` for a project that never
 * said so produces a gate that passes because the script is missing, which is worse than
 * no gate at all because it looks like one.
 */
export const testsSchema = z.object({
  command: z.string().min(1).optional(),
})
export type TestsConfig = z.infer<typeof testsSchema>

/**
 * What a project permits, as one `policies:` block in one file — and read by two
 * different processes, out of two different copies of that file.
 *
 * That split is not tidiness. It is the reason half of these can be trusted at all, and
 * the two subsets declared below exist so that mixing them up is a type error rather
 * than a review comment somebody has to think of.
 *
 * ### Control-plane policies — `maxConcurrentModifiers`, `failureBreakerThreshold`
 *
 * Scheduling and admission. `ogun project sync` posts them; they live on the `projects`
 * row; the foreman reads them from there and nowhere else. Two properties make that the
 * right home. The agent cannot influence them — by the time a sandbox exists, the
 * decisions they govern (may this job be dispatched, has this worker earned a breaker)
 * have already been taken. And the runner has no business re-deriving them: it would be
 * answering a *scheduling* question from a file it fetched out of a repository, which is
 * how one question ends up with two answers that drift.
 *
 * ### Pinned-blob policies — `directPush`, `allowSandboxDowngrade`, `maxOpenPullRequests`
 *
 * Gates on what an agent's own work is allowed to become. The runner reads these from
 * `git show <baseSha>:.ogun/config.yaml` (`readPolicies`) — never from the workspace, and
 * never from the database. A modifier has write access to its checkout, so a gate read
 * from that checkout is a gate the agent sets for itself; one line appended to its own
 * `config.yaml` and `maxOpenPullRequests` is 999. The blob at the pinned base is the copy
 * a person reviewed and merged, and it is the only one the agent could not reach. See
 * ADR-0009 and §4.6.
 *
 * These deliberately have **no** stored copy. Not because storing one would be extra
 * work, but because a stored copy is a second answer to the same question sitting
 * somewhere a future caller can find it — and that caller will not know which copy
 * counted. `controlPlanePoliciesSchema` and `pinnedPoliciesSchema` each carry only their
 * own half, so "read `maxOpenPullRequests` off the project row" and "ask the pinned blob
 * for the breaker threshold" do not compile.
 */
export const policiesSchema = z.object({
  /**
   * Whether Ogun may write to the project's default branch. It may not, and `true` is a
   * value this build accepts and does not implement.
   *
   * The publisher builds every branch out of the ticket key and the first commit's
   * subject, and pushes `HEAD:refs/heads/<that>`. It used to build
   * `ogun/<worker>/<runid>`, which made "never
   * the default branch" true by construction for any project whose default branch was not
   * itself under `ogun/` — so `publishPatch`'s check against the policy was a backstop for
   * that one exotic project. It is not a backstop any more: without a prefix, a commit
   * subject that slugifies to the default branch's name is an ordinary thing to write, so
   * the check is the rule rather than a guard on a corner of it. Written against this flag
   * rather than against a name, so that a direct-push path, if one is ever built, finds
   * the gate already in the right shape.
   *
   * The consequence for a reader is the part worth stating here rather than only in
   * `publishPatch`: setting this `true` does not make Ogun push. It opens a draft pull
   * request exactly as before. `ogun project sync` says so out loud (`inertPolicies`)
   * rather than leaving you to infer it from a night of pull requests you did not want.
   *
   * Not refused outright the way `extends:` is, though the two are the same kind of
   * declared-and-unimplemented. `extends:` silently changed *nothing* about a run;
   * `directPush` is a safety flag whose only implemented value is the safe one, so a
   * config carrying `true` is producing the conservative behaviour rather than a wrong
   * one. Failing to parse it would stop a project's runs over a setting that is, today,
   * being honoured in the strict direction.
   */
  directPush: z.boolean().default(false),
  /** A modifier on `worktree` is an agent editing files directly on the host. */
  allowSandboxDowngrade: z.boolean().default(false),
  /**
   * How many of this project's modifier jobs may be in flight at once (§4.3).
   *
   * The runaway-loop bound. A modifier is the profile that writes, commits and leaves a
   * patch behind, and several of them churning on one repository at 3am is the shape of
   * night that spends a rate limit and leaves a pile nobody asked for —
   * `maxOpenPullRequests` bounds what reaches the remote, this bounds what is produced
   * in the first place.
   *
   * Per project, not per machine. `maxConcurrentJobs` is the machine's cap and exists
   * because WSL2 will OOM; this one is a statement about how much unattended change one
   * repository wants at a time, and two projects sharing a counter would mean a busy repo
   * silently throttling a quiet one for a reason neither config mentions.
   *
   * Zero is meaningful and is not "unlimited": it switches modifiers off for the project
   * while leaving every other profile running. Refused at admission with a sentence
   * rather than left queued, because a job that is never dispatched and never explained
   * is the coverage hole principle 6 exists to prevent.
   */
  maxConcurrentModifiers: z.number().int().nonnegative().default(1),
  /** Consecutive failures before the breaker opens for a worker (§4.3). */
  failureBreakerThreshold: z.number().int().positive().default(3),
  /**
   * The PR cap §4.6 has named as a publisher gate since before there was a publisher.
   *
   * It bounds *unreviewed* work, not throughput. A nightly modifier opens pull requests
   * on a schedule and a person merges them when they get to it, so the two rates are
   * unrelated and the queue only ever grows in one direction. The failure it prevents is
   * not a runaway loop — `maxConcurrentModifiers` already stops that — it is waking up to
   * eleven draft branches nobody has read, at which point the honest thing to do with all
   * of them is close them, and a night's work is thrown away because it arrived in a pile.
   *
   * **Ten, and it was three until the draft moved in front of the review.** The number
   * was chosen to be small enough that exceeding it is a fact you notice rather than a
   * limit you eventually raise, and it was counting a different thing: a pull request only
   * existed once the whole verify gate — including the review of the diff — had accepted
   * the patch, so three meant three finished proposals waiting on a person. The publisher
   * now opens the draft as soon as the suite is green and the review improves it in place
   * (ADR-0009), so the same count also includes every patch a review is still arguing
   * with, and a run that is *about to* become one of the three it is being measured
   * against. Holding that at three would refuse to publish work for the length of
   * somebody else's review — the throttle jamming shut, which `countOurs` already argues
   * is the worse way for this to be wrong.
   *
   * Ten rather than "a few more" because the number a person actually cares about has not
   * changed: a morning with ten drafts on it is still a morning worth noticing, and the
   * drafts that are mid-review clear themselves within the night. Counted against what is
   * open on the remote right now (ADR-0004), so merging or closing one immediately makes
   * room — and a draft the review refuses is now a thing you can close, which is a remedy
   * the old shape did not have.
   *
   * Zero is a valid and useful value: it stops publishing without stopping modifiers, so
   * a run still produces a patch, a `changes` row, and a diff to read — which is what you
   * want while you are still deciding whether to trust this worker at all.
   */
  maxOpenPullRequests: z.number().int().nonnegative().default(10),
})
export type Policies = z.infer<typeof policiesSchema>

/**
 * Settings this build accepts, stores, and does not act on — said out loud at
 * `ogun project sync`, which is the moment somebody has just written one.
 *
 * The whole family of bugs this branch is about is a declared setting that never reaches
 * the thing it names, and the reason each survived is that nothing anywhere says "that
 * key does nothing". A `false` that is being honoured strictly and a `true` that is being
 * ignored look identical from outside, and both look identical to a working feature.
 *
 * A list rather than a boolean because it is expected to grow and shrink: an entry
 * leaves the moment its setting is implemented, and a value that is inert is a property
 * of the value rather than of the key — `directPush: false` is not inert, it is the rule.
 *
 * Deliberately empty for a default config. A warning that fires on an ordinary
 * configuration is one people learn to scroll past, and then the one that matters
 * scrolls past too.
 */
export function inertPolicies(policies: Policies): string[] {
  const notes: string[] = []
  if (policies.directPush) {
    notes.push(
      'policies.directPush: true has no implementation — Ogun always opens a draft pull ' +
        'request from a branch named after the work, and never pushes to the default ' +
        'branch. The setting is a gate, and its only implemented value is the closed one.',
    )
  }
  return notes
}

/**
 * The half the control plane stores and decides with. See `policiesSchema` for why there
 * are halves at all.
 *
 * A `pick`, not a second literal list of fields: the defaults, the bounds and the prose
 * stay written once, and adding a key to `policiesSchema` without deciding which side of
 * the boundary it falls on is then a visible omission rather than a copied line that
 * quietly disagrees.
 *
 * Zod strips what it is not told about, so parsing a whole `policies` block through this
 * is also the projection — a payload that still carries `maxOpenPullRequests` cannot
 * smuggle it into the database.
 */
export const controlPlanePoliciesSchema = policiesSchema.pick({
  maxConcurrentModifiers: true,
  failureBreakerThreshold: true,
})
export type ControlPlanePolicies = z.infer<typeof controlPlanePoliciesSchema>

/**
 * What the defaults are, as a value, for a project the control plane has never had
 * policies for.
 *
 * A function rather than a frozen constant because callers hold it, and a shared mutable
 * object that four call sites can write to is a bug waiting for its first `.threshold =`.
 */
export const defaultControlPlanePolicies = (): ControlPlanePolicies =>
  controlPlanePoliciesSchema.parse({})

/**
 * The half the runner reads out of the blob at the pinned base, and the only half it can
 * read: `readPolicies` returns this type, so a gate that has no business coming out of a
 * repository cannot accidentally be answered from one.
 */
export const pinnedPoliciesSchema = policiesSchema.pick({
  directPush: true,
  allowSandboxDowngrade: true,
  maxOpenPullRequests: true,
})
export type PinnedPolicies = z.infer<typeof pinnedPoliciesSchema>

export const projectConfigSchema = z.object({
  project: z.object({
    name: z.string().min(1),
    defaultBranch: z.string().default('main'),
    remoteUrl: z.string().optional(),
  }),
  /**
   * Withdrawn, and withdrawn loudly.
   *
   * `extends: [ogun://typescript]` was in this schema and in §4.9's example config, and
   * was read by nothing: no loader resolved a base config, no worker inherited a field,
   * and a project that set it got precisely the config it had written out itself. There
   * were no consumers to remove, because there had never been one.
   *
   * Deleting the field would have left the same silence with one fewer place to find it —
   * zod strips keys it is not told about, so an existing `extends:` line would go on
   * being ignored, now with nothing in the schema to explain what had happened to it. So
   * the key stays declared, and is declared as unacceptable: a config carrying it fails
   * to parse, names itself in the message, and is fixed in the thirty seconds it takes to
   * delete a line.
   *
   * That is a breaking change for any config that sets it, and is meant to be. Config
   * inheritance was never delivered; someone believing they had it is the failure worth
   * interrupting. If it is built later it may take this name back — what it may not do is
   * take the name back quietly, since a key that once meant nothing and now means
   * something is the worst of the three states.
   */
  extends: z
    .never({
      error:
        '`extends:` is not supported. It was declared but never implemented — no config ' +
        'was ever inherited from it — so it is now refused rather than ignored. Remove ' +
        'the line from .ogun/config.yaml.',
    })
    .optional(),
  workers: z.record(z.string(), workerSchema).default({}),
  /** Multi-worker graphs. A single worker needs none — it is already a one-node cycle. */
  cycles: z.record(z.string(), cycleConfigSchema).default({}),
  /**
   * Where work comes *from* the outside world (§4.13). A peer of `workers:` and `cycles:`
   * rather than a member of either, because a source emits jobs and is not a worker: it
   * runs on the host, holds the credential, and never executes anything itself.
   */
  sources: z.record(z.string(), sourceSchema).default({}),
  tests: testsSchema.prefault({}),
  /**
   * What the project's own stack needs in its environment before anything of the
   * project's runs (`env.ts`). A peer of `tests:` for the same reason `tests:` is
   * project-level: one repository has one way to bring itself up, and a per-worker
   * environment is a knob whose only use is letting one worker's gate meet a database
   * another worker's gate never got.
   */
  env: envSchema.prefault({}),
  /**
   * How the project's own stack is brought up (`services.ts`). A peer of `tests:` and
   * `env:`, and the third member of the same family: one repository has one way to start
   * itself, and the reason it is declared here rather than written into an entrypoint is
   * that Ogun has to be able to *not* run it — see the header of `services.ts`.
   */
  services: servicesSchema.prefault({}),
  policies: policiesSchema.prefault({}),
})
export type ProjectConfig = z.infer<typeof projectConfigSchema>

/**
 * The `env:` block out of a `config.yaml`, from text, on the same terms as
 * `readTestCommand` and `readPolicies` and for the same reason: the runner reads the blob
 * at the pinned base, which may have been written by a different build of Ogun than the
 * one reading it, and a `workers:` block this build cannot parse must not decide whether
 * the project's database gets a password.
 *
 * The asymmetry with its siblings is deliberate and runs the other way. They return
 * `undefined` for "could not be established" and every caller takes the strict side, which
 * for a *gate* means refusing. `env:` is not a gate — it is a prerequisite — so the two
 * failures are told apart: `undefined` means the file did not parse at all, and the caller
 * refuses the run; an empty object means the file parsed and declared nothing, which is
 * the overwhelmingly common case and must start normally.
 *
 * A malformed `env:` block inside an otherwise valid file returns `undefined` rather than
 * skipping the bad entry. Half an environment is the one outcome with no honest reading.
 */
export function readEnv(yamlText: string): EnvConfig | undefined {
  let raw: unknown
  try {
    raw = parseYaml(yamlText)
  } catch {
    return undefined
  }
  const parsed = z.object({ env: envSchema.prefault({}) }).safeParse(raw)
  return parsed.success ? parsed.data.env : undefined
}

/**
 * The `services:` block out of a `config.yaml`, from text, on the same terms as `readEnv`
 * and for the same reason: this is read from the blob at the pinned base, and the blob may
 * carry a `workers:` block written by a build of Ogun that is not the one reading it. What
 * runs *around* an agent must not depend on the rest of the file parsing.
 *
 * The pinned blob and never the workspace, which is the part that makes it trustworthy at
 * all. A modifier has a read-write checkout; `services.start` is a command Ogun runs inside
 * that container before the agent gets a turn, so read off disk it would be an agent
 * choosing what the host executes on its behalf — one line in its own `config.yaml`. The
 * blob at the pinned base is the copy a person reviewed and merged (ADR-0009, §4.6).
 *
 * Follows `readEnv`'s asymmetry rather than `readTestCommand`'s, because this is a
 * prerequisite and not a gate. `undefined` means the file did not parse *or* its `services:`
 * block did not, and the caller refuses the run; an empty object means the file parsed and
 * declared nothing, which is what nearly every repository says and what every repository
 * written before this block existed says. Folding those together would stop every job on
 * every project that has no stack.
 */
export function readServices(yamlText: string): ServicesConfig | undefined {
  let raw: unknown
  try {
    raw = parseYaml(yamlText)
  } catch {
    return undefined
  }
  const parsed = z.object({ services: servicesSchema.prefault({}) }).safeParse(raw)
  return parsed.success ? parsed.data.services : undefined
}

/**
 * The test command out of a `config.yaml`, from text, without demanding the rest of the
 * file be valid.
 *
 * Two callers read this from places the full schema cannot survive. Admission reads the
 * control plane's working copy, which a person may be halfway through editing; the
 * runner reads the blob at the commit the workspace was pinned to, which may have been
 * written by a different version of Ogun than the one reading it. A `workers:` block
 * this build cannot parse must not be able to answer "does this project declare a way to
 * test itself" — and `projectConfigSchema.parse` would answer it by throwing.
 *
 * Every failure returns `undefined`, and every caller treats `undefined` as "cannot be
 * verified" and refuses. So the tolerance only ever widens what is accepted as a
 * command; it never turns a broken file into a passing gate.
 */
export function readTestCommand(yamlText: string): string | undefined {
  let raw: unknown
  try {
    raw = parseYaml(yamlText)
  } catch {
    return undefined
  }
  const parsed = z.object({ tests: testsSchema.optional() }).safeParse(raw)
  return parsed.success ? parsed.data.tests?.command : undefined
}

/**
 * The policies out of a `config.yaml`, from text, on the same terms as `readTestCommand`
 * and for the same reason.
 *
 * The publisher reads this from the blob at the commit the workspace was pinned to, not
 * from the file on disk: the modifier had write access to that tree, and a line raising
 * `maxOpenPullRequests` to 999 is one edit away. A gate a patch can set is not a gate. The
 * blob at the pinned base is the copy a person reviewed and merged, and it is the only one
 * the agent could not reach.
 *
 * Absent `policies:` is not a failure — it means the defaults, which is what most repos
 * want and what `ogun init` writes. Every other failure returns `undefined`, and the one
 * caller treats `undefined` as "this project's policy could not be established" and
 * refuses to publish. So the tolerance can only ever withhold a pull request; it can
 * never produce one that a readable config would have refused.
 *
 * Returns the *pinned* half only (`pinnedPoliciesSchema`), which is a boundary and not a
 * convenience. The runner is a process holding a repository it was handed; it must not be
 * able to answer a control-plane question — "what is this project's breaker threshold" —
 * from a file, because the control plane already has an answer and two answers is one
 * too many. A caller reaching for `readPolicies(...).failureBreakerThreshold` gets a type
 * error rather than a plausible number.
 *
 * The narrowing also means a malformed *control-plane* key no longer withholds a pull
 * request here. That is right: it is caught at `ogun project sync`, where the whole
 * `projectConfigSchema` is parsed and a bad value stops the sync with a message, rather
 * than at 3am by refusing to publish work that was in every other respect fine.
 */
export function readPolicies(yamlText: string): PinnedPolicies | undefined {
  let raw: unknown
  try {
    raw = parseYaml(yamlText)
  } catch {
    return undefined
  }
  const parsed = z.object({ policies: pinnedPoliciesSchema.prefault({}) }).safeParse(raw)
  return parsed.success ? parsed.data.policies : undefined
}
