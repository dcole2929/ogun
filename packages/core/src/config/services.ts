import { z } from 'zod'

/**
 * How a project brings its own stack up, declared in `.ogun/config.yaml` and run by Ogun
 * inside the sandbox — for the jobs that need it and for no others.
 *
 * ### Why this is not the project's entrypoint
 *
 * It was. A project image shipped an `ENTRYPOINT` that started postgres, replayed the
 * repository's migrations and waited on three readiness probes before handing off to the
 * base entrypoint — which is the right thing for the job that runs `tests.command` and
 * pure latency for a job that reads a Linear ticket. So Ogun set `OGUN_PROJECT_SERVICES=0`
 * on the containers that did not need a stack, and the entrypoint checked
 * `${OGUN_PROJECT_SERVICES:-1}` and skipped itself.
 *
 * That check is a *convention*, which is the whole problem with it. It lives in a file
 * Ogun does not read, cannot see, and never built; a project that has not written the
 * check, has deleted it while editing something else, or has never heard of the variable
 * gets a container that starts the stack anyway. Nothing is broken — and nothing is saved,
 * and nothing anywhere says so. Ogun believes it skipped a stack it did not skip, which is
 * the same shape of failure as a gate that is present and inert: a decision that reports
 * itself as taken and was not.
 *
 * Inverting it fixes that by construction. The project declares *how* to start its stack
 * and Ogun decides *whether* to run it, by setting `OGUN_SERVICES_START` on the containers
 * that need the stack and on no others (`runsInProjectImage` in the runner's pipeline). A
 * reviewer's container is not told the command exists, so there is no check for a project
 * to get wrong and nothing it can silently fail to honour. The saving is Ogun's to make
 * and Ogun's to account for.
 *
 * The same argument `env.ts` makes about baking variables into an image applies here, and
 * is why this is a declaration rather than a better entrypoint: an image is a snapshot
 * pinned when the project was added, and the startup a commit needs can arrive in that
 * commit. A `.ogun/stack.sh` named here is read out of the workspace at the pinned base,
 * versioned with the repository, and changes in the same patch as the migration that
 * needed it.
 *
 * ### Why a command and not a stack description
 *
 * The obvious generalisation is a small compose format — a list of services, each with an
 * image, a port and a healthcheck — and it is the wrong tool for the same reason
 * `generate:` is a closed set rather than a template language: every project would be
 * expressing its startup in Ogun's vocabulary instead of its own, and the vocabulary would
 * grow one key per project until it was a worse compose. A sandbox has no docker socket
 * (§4.6), so there is no second container to describe in the first place: whatever starts
 * has to start *inside* this one, which is a command.
 *
 * One string also means a project that needs more than one can point at a file it already
 * owns — `start: .ogun/stack.sh up` — and keep its own shell, its own logging and its own
 * ordering, in a script its developers can run by hand.
 *
 * ### Why there is no `ready:` beside it
 *
 * Because the start command's exit is already the readiness signal: it is run
 * synchronously, before the agent's process, and the container does not proceed until it
 * returns. A project whose services background themselves waits for them in its own script
 * — heirchive-api's entrypoint already does exactly this, with a `curl` loop per service,
 * and that loop is the part worth keeping rather than re-expressing.
 *
 * A second command would be a second answer to one question. "Started" and "ready" could
 * then disagree, and the direction they disagree in is the bad one: a stack that reports
 * ready and is not produces a suite that cannot connect, which is precisely the mystery
 * this block exists to replace with a sentence.
 *
 * ### Why there is no `timeoutMs:` beside it
 *
 * The job's own timeout already bounds it. The command runs inside the container the agent
 * is about to run in, on the same `docker run`, so it spends the job's budget exactly as
 * the project entrypoint spends it today. A separate allowance here would be a second
 * budget that lets a job outlive the timeout it was given — the bug `ExecOptions.timeoutMs`
 * exists to prevent for the verification pass.
 *
 * ### Strict, on purpose
 *
 * `services: { starts: … }` is a parse error rather than an accepted key that does
 * nothing. That is the one decision here with a real cost — a block written by a newer
 * Ogun, with a key this build has never heard of, refuses a modifier's run instead of
 * doing its best with the part it understands, which is the opposite of how
 * `readTestCommand` treats version drift.
 *
 * Taken anyway, because the alternatives are not symmetrical. A refused run is a sentence
 * naming the block and the key, thirty seconds after somebody wrote it. A dropped key is a
 * project that believes it declared its startup, a stack that never comes up, and a suite
 * that fails on a connection error — which is the failure this whole file exists to delete,
 * reintroduced at the parser.
 *
 * ### What this does not reach yet
 *
 * A `bootstrap: project-image` run. That worker writes a project's first Dockerfile and
 * `tests.command`, and the `project-image` lens proves them by running the *proposed*
 * command inside an image built from the *proposed* Dockerfile (ADR-0016) — but it runs it
 * with the sandbox's own environment, and a bootstrap job is given no start command,
 * because it has no project image for one to belong to. So a containerisation patch that
 * declares `services:` instead of starting its stack from the image's entrypoint fails its
 * own gate, on a suite that could not connect, with nothing saying why.
 *
 * Written down rather than fixed because the fix is a per-exec environment on
 * `ExecOptions`, which is a seam worth adding deliberately rather than in passing. Until
 * then, the containerise skill's advice stands: a project's first image starts its stack
 * from its entrypoint, and moving that into a `services:` block is a later, separate
 * patch — which is exactly the migration heirchive-api is in.
 */
export const servicesSchema = z
  .object({
    /**
     * The command, run by a shell inside the sandbox with the workspace as its working
     * directory — so `.ogun/stack.sh up` resolves against the repository, and
     * `pg_ctl start && ./scripts/migrate.sh` is a legitimate value.
     *
     * Optional, and absent is the overwhelmingly common case: a project with no stack to
     * start says nothing and Ogun sets nothing, which is also exactly what every project
     * written before this block existed does.
     */
    start: z.string().min(1).optional(),
  })
  .strict()
export type ServicesConfig = z.infer<typeof servicesSchema>

/**
 * The exit code the base image's entrypoint uses when a declared `services.start` fails,
 * and the one thing in this contract that is a number rather than a string.
 *
 * It exists so that the failure arrives as a sentence about the stack rather than as
 * `claude exited 1` with a stack trace from whatever could not connect. The runner
 * translates this code in two places — the agent's own exec and the tests lens — and both
 * say which command failed.
 *
 * 97 because it has to be a code neither agent runtime, nor a test suite, nor a shell
 * produces on its own: the shell's own range starts at 126, and a runtime that exits
 * non-zero exits 1 or 2. A code that collided would be worse than no code at all, because
 * it would attribute somebody's failing suite to a stack that came up fine.
 *
 * `images/base/entrypoint.sh` spells the number again — a shell script cannot import it —
 * and names this constant where it does. Two copies of a number is exactly the thing
 * `PROJECT_CONFIG_PATH` exists to avoid, and this is the one case with no way around it, so
 * both copies point at each other.
 */
export const SERVICES_START_EXIT_CODE = 97

/**
 * The environment variable that carries the command into the container.
 *
 * `OGUN_*`, so `env.ts` refuses a project declaring it by hand at parse time, and
 * `buildRunArgs` pushes it after the project's own block so the refusal is a message rather
 * than the mechanism. A project that could set this itself would be deciding *whether* its
 * services start, which is the half of the question Ogun keeps.
 */
export const SERVICES_START_ENV = 'OGUN_SERVICES_START'
