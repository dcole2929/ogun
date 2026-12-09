# The `ogun` command

Every command, what it does, and — where it matters — which machine to run it on.

`ogun` is the admin client. It defines projects, triggers runs, and reads what happened;
it is also the interface the *agents* use, which is why three of these commands are meant
for a skill inside the sandbox rather than for you.

```sh
ogun                     every command, one line each
ogun <command> --help    one command in full: flags, machine, what it writes
```

Help is answered before anything else runs, so `--help` works on a machine with no
control plane, no database, and nothing set up.

### Which machine

Most commands talk to the control plane over HTTP and can be run from anywhere that can
reach it. Four groups cannot:

| | run it on |
|---|---|
| `server`, `db *`, `token *`, `runner invite`, `connect *`, `disconnect`, `secret *` | the control-plane machine |
| `runner init`, `runner join`, `runner start`, `runner doctor`, `image build` | the runner machine |
| `project add`, `project sync`, `skill new`, `skill link` | a machine with the repo checked out |
| `findings write`, `validate-findings`, `check-citations` | inside the sandbox, by a skill |

### What gets written where

| | holds |
|---|---|
| `~/.ogun/config.json` | machine-local facts: this runner's name and token, the admin token, and where repos are checked out on this disk. A path is a fact about one machine, so it never travels the wire. Also a project's own API keys, which are not a machine fact and are here because the control plane is what polls (ADR-0012) |
| the repo's `.ogun/config.yaml` | workers, policies, schedules. The one definition of a worker, in git |
| the database | projects, workers, skills, runs, findings, coverage. An index of what git already says, not a second source of truth |
| Docker | the postgres container, and the image each job runs inside |

The first is JSON because commands write it and nobody opens it; the second is YAML
because you write it, comment it, and review it in a pull request.

`OGUN_CONFIG` moves the local config file; `OGUN_SERVER_URL` points the CLI at a control
plane elsewhere (default `http://localhost:7777`).

---

## Setting a machine up

### `ogun init`

```
ogun init [--no-image]
```

Starts postgres in a container, applies migrations, and builds the `ogun/base` sandbox
image — in that order, on the machine that will run the control plane.

Idempotent, and it reports what it skipped: re-running it is how you pick up a new
migration. The image is built now rather than at first use because a nightly run that has
to build an image first is a nightly run that fails on a bad network.

Registering this machine as a runner is the last step, and the only one that needs the
control plane: name uniqueness is enforced there and nowhere else. So `ogun init` does it
if the control plane is already up, and otherwise tells you to run `ogun runner init`
after `ogun server`. Everything before that point needs nothing running, which is why
`init` comes first.

- `--no-image` — skip the image build. Quicker, but the first container job then has
  nothing to run inside.

Touches: Docker (the compose stack, the image), the database (migrations).

### `ogun db up | down | migrate | status`

The database, without having to know it is postgres in a compose file. On the
control-plane machine; nothing else talks to postgres directly.

- `up` — start it, and wait until it accepts connections. Compose reports the container
  as started well before postgres will answer, so this polls rather than returning early.
  Gives up after 30 seconds.
- `down [--volumes]` — stop it. `--volumes` deletes the data with it: every run, finding
  and coverage record, which is the whole history of what the factory has done. Never
  implied.
- `migrate` — apply anything in `packages/core/drizzle` not yet recorded, and name what it
  applied. `ogun init` does this for you. It used to print "schema is up to date" whatever
  happened, including on the run that applied a migration, which cost an afternoon once:
  the schema was eliminated as a suspect on the strength of a sentence that was printed
  regardless.
- `status` — is it up, and is the schema current: how many migrations are applied, and the
  name of each one still pending. The default with no subcommand. A control plane whose
  schema is behind its code refuses to start and says which migrations are missing, because
  the alternative is every source poll failing on a raw SQL error naming a column.

`DATABASE_URL` overrides the connection string
(`postgres://ogun:ogun@localhost:5433/ogun`).

### `ogun image build [project-dir]`

Builds the container image a job runs inside. Run it on every machine that runs container
jobs: the image is built locally and never pulled, so it has to exist where the container
starts.

With no argument it builds `ogun/base:latest` from `images/base`, bundling the CLI into
the image first — the in-sandbox `ogun findings write` has to match the validator that
will read its output, and a bundle cannot drift from it.

With a directory it builds `ogun/project-<slug>:latest` from `<dir>/.ogun/Dockerfile`. A
project image is `FROM ogun/base` plus that project's toolchain; a `modifier` worker
needs one, because the base image is enough to read a repo and not enough to build it.

The slug comes from `project.name` in that directory's `.ogun/config.yaml`, not from the
directory name — that is the name the runner looks the image up by, so building from a
git worktree or a clone kept under a different name would otherwise produce an image no
job ever asks for. `--name <slug>` overrides it, the same way `ogun project add` does.

Until it is built, that project's modifier jobs are not offered to this machine at all:
the runner advertises `project-image:<slug>` for each project image it holds, and such a
job requires it (§4.5, §4.6). So the work waits and is reported as waiting — by
`ogun project sync`, by `ogun runner doctor` beside the checkout, by the Runs page, and by
the response to a manual trigger — rather than being claimed and failed from inside the
sandbox.

Touches: Docker.

---

## Running it

### `ogun server`

Starts the control plane: the API, the web UI, and the foreman that schedules cycles,
sweeps stale claims, and reconciles coverage. One machine, and it stays running. Runners
connect outward to it and it never dials a runner, which is what lets a laptop behind NAT
be one.

`--port <n>` is the one flag, because running a second control plane on one machine is a
real thing to want; it wins over `OGUN_PORT`. Everything else is environment, because
these are properties of the machine rather than of one invocation, and a systemd unit
should not have to carry an argument list.

Unknown flags are refused rather than ignored. `ogun server --prot 8080` used to start on
7777 and say so in a line nobody reads twice.

`-d` runs it in the background and returns. See
[Running in the background](#running-in-the-background) below, which covers both
processes.

| | |
|---|---|
| `OGUN_PORT` | listen port (7777) — `--port` wins over it |
| `OGUN_BIND` | interface (127.0.0.1) |
| `OGUN_ADMIN_TOKEN` | use this instead of the stored one |
| `OGUN_BEHIND_TLS_PROXY` | something in front of this process terminates TLS — see below |
| `OGUN_STALE_CLAIM_MS` | how long a claim may go unreported before it is swept (45 minutes) |
| `DATABASE_URL` | the database |

It binds to localhost, where nothing off this machine can reach it and no token is
needed. Set `OGUN_BIND=0.0.0.0` and it generates an admin token on first start and stores
it in `~/.ogun/config.json`. This API can define workers, so an open one on a shared
network is remote code execution on this machine — it refuses to start wide and
unauthenticated.

`OGUN_BEHIND_TLS_PROXY=1` says that something in front of this process terminates TLS. It
changes exactly one thing: whether the Settings page may accept a project's API key
(ADR-0012). Ogun serves plain HTTP and cannot see past its own socket, so on a wider bind
it assumes a key typed into a browser would cross the network in cleartext and refuses to
store one, pointing at `ogun connect <integration>` instead. This variable is how an operator
who has put nginx or Caddy in front says otherwise. It is not read as a header —
`x-forwarded-proto` is written by whoever is talking to us, which on a plain-HTTP LAN is
the client, and a guard a request can switch off is not a guard.

### Editing a source

`sources:` is the third thing `.ogun/config.yaml` defines and was the only one with no
surface at all. Coverage could say whether a source was *healthy*; nothing could say what
it was looking for, and changing a poll interval or a status list meant editing yaml on
the machine holding the repo.

The **Sources** page reads and writes it. Saving goes through the same path a worker edit
does — write the file, reindex, compare-and-swap on the file's hash so two concurrent
edits are a 409 rather than a silent loss — because the file is the definition and the
database is an index of it.

Two behaviours worth knowing:

- **Saving migrates a legacy source.** The node is replaced wholesale rather than key by
  key, which is the opposite of what the worker edit does. A worker edit preserves
  comments on untouched keys; a source may still carry `team:` and `filter:`, and setting
  keys individually would leave those sitting beside the new `conditions:` block. The lift
  only reads the old keys when `conditions` is absent, so a half-migrated node is a file
  whose meaning depends on which block the reader notices. The cost is any comment inside
  that one source.
- **The poll cursor survives.** An edit does not re-poll immediately, which would be a
  rate limit spent per keystroke. Same reason `syncSources` has always preserved
  `lastPolledAt`.

Creating a source is still a file edit: it needs a credential as well as a definition, and
the page says so rather than offering a form that produces a source nothing can authorise.

#### The pickers

Teams, statuses and labels are matched against Linear's own vocabulary, and a typo in one
is invisible: `status: [To Do]` against a column named `Todo` parses, stores, polls, reads
forty tickets and admits none of them. Nothing fails. So the editor asks Linear what the
workspace actually calls things — `GET /api/projects/:slug/linear-options`, one GraphQL
document, fetched when the editor opens rather than on page load — and offers them.

**The list is an aid, never an authority.** Every field also takes a typed value, and that
is not politeness: of the two projects connected on the machine this was built on, one had
a grant that had expired 24 days earlier and answered `AUTHENTICATION_ERROR`. A strict
dropdown would have made that source — the one most in need of attention — uneditable. A
private team the app token cannot see has the same shape. The endpoint therefore answers
**200 with `reachable: false` and a reason** for every failure, rather than an error
status, and the form says so once at the top and stays usable.

A value that is not in a *reachable* list is marked with a dashed outline. That is the
typo catcher, and it is a mark rather than a refusal because a column renamed yesterday
looks exactly like a misspelling and only a person knows which. When the list could not be
fetched nothing is marked — an unreachable list would otherwise paint every value as
suspect at the moment there is no way to check any of them.

Statuses are narrowed to the teams the source names, because a workflow state belongs to a
team and offering EXC's columns to a HEI source is help toward a condition that can never
match. **Cycle is different**: that list is local, out of the same file being edited, so it
is a `<select>` of the project's cycles and workers — every worker is a one-node cycle
(§5.1) — with `Type a name…` for a cycle added since the last sync. The server refuses an
unknown cycle with a 400, which is the right answer, because unlike a status a cycle
cannot be created by typing it.

### Browser tests

`pnpm test` renders every page with `renderToString`, which only ever sees a first
paint — a panel that has not been opened, a handle nobody dragged, a link nobody
clicked. Every bug in that territory lives *after* an interaction, which is why a
notification that sent you to a page scoped to the wrong project shipped with the suite
green.

`pnpm test:e2e` drives the built bundle in headless Chromium. It is separate from
`pnpm test` on purpose: it needs a ~115MB browser that a runner has no reason to carry,
and the unit suite has to stay runnable anywhere.

```
npx playwright install chromium   # once per machine
pnpm test:e2e
```

The API is stubbed from `apps/web/e2e/fixtures.ts` rather than served by a real control
plane. These are tests about interaction — a panel that opens, a handle that drags, a
link that changes what the next page shows — and none of that is a claim about the
server; running a database to assert it would make them slower and flakier without
making them truer. What is *not* stubbed is the bundle: they load the same files
`ogun server` serves.

The one thing they catch that nothing else can is layout. `2 problems` beside a
`1 stopped` badge rendered correct markup and read as `2 proble…` at the default sidebar
width, so a test that measures `scrollWidth` against `clientWidth` is the only kind that
could have seen it.

#### Screenshots

**A change to the UI belongs in a pull request as a picture.** `pnpm screenshots`
captures the set and publishes it; paste the markdown it prints into the PR.

The images are *not* committed. `docs/screenshots/` is gitignored, and publishing pushes
the files to an orphan `screenshots` branch — no parent, force-pushed, so only the current
set is reachable and superseded blobs are reclaimed by gc. `main` never references them
and its history never grows a binary. `gh-pages` is the same trick for the same reason.

The branch exists because a private repository has exactly one image host whose auth a
reviewer's browser already carries: GitHub. There is no API for real attachments — the
endpoint the web UI uses is session and CSRF gated, `gh` has no command for it, and there
is no REST route or GraphQL mutation. An external object store would mean credentials, a
bill, and an unreleased interface on someone else's disk.

Link them as `github.com/<owner>/<repo>/blob/screenshots/<file>.png?raw=1`, which is what
the publish step prints. That form is **not** routed through camo, so the reviewer's own
session authenticates it; a `raw.githubusercontent.com` link *is* camo'd, camo has no
credential, and it renders broken for everyone.

The trade is that the branch is not a history: publishing again replaces what was there,
so a link in an old pull request goes stale. The picture is for the review happening now.
If a before/after has to survive, put both images in the comment while both are current.

They are stable run to run on one machine — fixed viewport, animations off, no caret, and
fixtures carrying no clock, since a relative timestamp is a pixel difference every day —
but font rendering is machine-specific, so another distribution produces different bytes
for an identical UI.

### Running in the background

`ogun server start` and `ogun runner start` run in the foreground and stop with Ctrl-C.
`-d` detaches instead: the process gets its own session, its output goes to a file, and
the command returns.

```
ogun server start -d              # background
ogun server logs -f               # watch it
ogun server status                # is it up
ogun server stop                  # stop it
```

The same four for `ogun runner`.

**Foreground is the default because a supervisor wants it that way.** systemd's
`Type=simple`, supervisord's `nodaemon` and a container entrypoint all want a process that
runs in the foreground and dies when told; a program that backgrounds itself has to be
talked out of it, which is what nginx's `daemon off;` is for and why `dockerd` dropped its
own `-d` years ago. So `-d` is additive, and §8 of `architecture.md` still holds: on a
machine that has a supervisor, use it.

**`&` is not this.** Backgrounding a job in a shell cuts neither of the two cords tying a
process to its terminal: it is still a child of the shell, so closing the terminal SIGHUPs
it, and its stdout is still the terminal's, which is why it keeps logging into your
prompt. `-d` calls `setsid` and redirects both streams.

**A crashed daemon stays dead.** `-d` detaches, it does not supervise. Nothing restarts
it, `ogun server status` is how you find out, and restart-on-crash and start-on-boot
remain the host's job. On a machine nobody logs into, that is the answer rather than this.

**It waits to see whether the thing actually came up.** Node cannot `fork(2)`, so
detaching means spawning a fresh process and letting go of it — and the moment you let go,
a crash three hundred milliseconds later is invisible. Printing a pid for a process that
is already gone is the worst thing a `-d` flag can do, because the next thing you do is
walk away. So `-d` waits out a settling window, and for the server also waits for
`/api/health` to answer, and reports a failed start with the last lines of the log
instead.

| | |
|---|---|
| `~/.ogun/server.pid` | the backgrounded process, removed when it stops |
| `~/.ogun/logs/server.log` | its output, rolled over at `logs.maxBytes` |

A foreground run writes to its terminal and creates neither.

#### Why there is a process in the way of the log

The obvious detach hands the server an open file descriptor and walks away. That works,
and it is unrotatable: the CLI that opened the file has exited, so nothing is left that
could ever close it and start a new one, and the log grows until the disk is full. So one
small process stays — `daemon-host.ts` — which owns the log file, pumps the real process's
output into it, and rolls it over. Docker keeps `dockerd` in the path of a container's
output for the same reason, and supervisord's `logfile_maxbytes` is a property of
supervisord rather than of the program it runs.

Rotation is configured in `~/.ogun/config.json`:

```json
{
  "logs": {
    "dir": "~/.ogun/logs",
    "maxBytes": "20MB",
    "keep": 5
  }
}
```

`maxBytes` takes either a count of bytes or a size with a unit, because this file is
hand-edited and `20971520` is not a number anyone should have to recognise on sight. A
malformed size is a schema error naming the field rather than a silent fallback to the
default — rotation is the kind of setting nobody looks at again, so `"20 megs"` quietly
meaning 20MB-because-we-gave-up is how you end up certain you configured something you did
not. `keep: 0` truncates instead of keeping backups.

#### Stopping

`stop` sends SIGTERM and waits. On timeout it says so rather than escalating, which
matters most for the runner: SIGTERM there means stop claiming and let in-flight jobs
finish, and a job is an agent inside a container that can legitimately take many minutes.
A SIGKILL would abandon that container mid-run and leave the control plane a claim to
sweep, so `--force` is a thing you say rather than something a timeout decides for you.

A pidfile is only believed if the process it names is both alive **and** still the daemon
that wrote it. Pids get recycled, and the machine this is most used on recycles them
constantly — a WSL distro stops with its Windows host, stranding a pidfile, and the next
boot starts numbering from the bottom again. Signalling on liveness alone means stopping
whatever inherited the number.

### `ogun runner init`

```
ogun runner init [--name <name>] [--url <url>] [--labels a,b] [--force]
```

Makes this machine a runner for a control plane on this same machine — the one-box case.
The control plane has to be running already, because registering means claiming a name on
it. Across a network use [`ogun runner join`](#ogun-runner-join) instead, which carries an
invite token.

- `--name <name>` — the name to register under. Defaults to this machine's hostname,
  lowercased with the domain stripped. Names are unique: two machines answering to one
  would share a claim identity and make every run unattributable.
- `--url <url>` — the control plane to register with. Defaults to `OGUN_SERVER_URL`, then
  `http://localhost:7777`.
- `--labels a,b` — extra capability labels for things Ogun cannot detect by looking for a
  binary: `gpu`, `staging-db`. A worker asks for one with `requires:`, and the job then
  only goes to a machine advertising it. `claude`, `codex` and `docker` are detected.
- `--force` — take a *different* identity: another name, or another control plane.
  Refused without it, since that abandons the runner identity the control plane still has
  rows for.

Re-running it with the same name and url is a **refresh**, not an error: it re-detects
capabilities and updates the labels this machine advertises, and prints what it gained.

Touches: `~/.ogun/config.json` (the runner block), creates `~/.ogun/work/`, and a runner
row on the control plane.

### `ogun runner start`

The long-running process that claims jobs and executes them. Nothing runs without it —
triggering a worker only queues a job. No flags: everything it needs is in
`~/.ogun/config.json`, written by `runner init` or `runner join`.

A job is only offered to a runner advertising every label it requires, so a machine
without Docker leaves container jobs queued for a machine that can run them rather than
claiming and failing them. On Ctrl-C or SIGTERM it stops claiming and lets in-flight jobs
finish; the stale-claim sweep exists for crashes, not for a clean stop.

| | |
|---|---|
| `OGUN_SERVER_URL` | override the control plane recorded at join time |
| `OGUN_RUNNER_TOKEN` | override the stored runner token |
| `OGUN_CLAUDE_BIN` | path to the `claude` binary, if it is not on PATH |
| `OGUN_SANDBOX_MEMORY`, `OGUN_SANDBOX_CPUS` | container limits (`4g`, `2`) |
| `OGUN_KEEP_WORKSPACES` | `1` keeps the workspace clone after a run, for debugging |
| `OGUN_CLONE_DEPTH` | shallow clone depth for a workspace (50) |
| `OGUN_IMAGE_OVERRIDE`, `OGUN_BASE_IMAGE` | run jobs against a different image |

The runner token is read from `OGUN_RUNNER_TOKEN`, deliberately not the same name as
`OGUN_ADMIN_TOKEN`: one name meaning two different secrets is how a runner ends up
holding admin powers, with nothing failing to tell you.

### `ogun runner doctor`

What this machine can actually run: git, Docker, the two agent runtimes and their
credential directories, whether the control plane answers, whether this machine has
joined, whether `ogun/base` is built, and which registered checkouts are still there.

`gh` is checked too — present *and* logged in, which are different problems with different
fixes. It is a warning rather than a failure, because a machine that only runs reviewers
never needs it; but without it a modifier gets all the way to a proved patch and then
cannot open the pull request, which is the most expensive moment to find out.

The gateway's credentials are checked the same way, and **presence is not the question**:
an expired OAuth token is present, parses, and has a token in it. A credential is `ok`
only while it outlives the next hour — the longest job this machine is likely to be handed
plus the queue wait — so "expires in 42 minutes" is a warning, and expired is a warning
that says how long ago and what to type. Never fatal: a dead Anthropic token does not stop
this box running its codex workers. On a runner nobody logs into, the fix that lasts is an
API key, which does not expire (`docs/setup.md`).

Project secrets are reported by name — `ogun/linear — set` — and never by value. It says
what is stored, not what is missing: which projects need a key is declared in each
repository, and `doctor` reads none. A key stored but blank degrades the check, because a
poller reads that as one that exists and does not work.

Run it on the machine in question — the toolchain and the map of local checkouts are
per-machine, so this is the only honest place to ask. It exits non-zero when something
blocking is wrong, so it works as a check in a script.

Labels are detected at join time, so a runtime installed since then shows up here as
something this machine *could* advertise but does not; re-run `ogun runner init` to pick
it up. No `--force` — that flag is for changing identity, and this is the same machine
saying the same name.

### `ogun trigger <project> <worker>`

Queues a run now. It goes through the same cycle machinery a schedule does, so there is no
separate "run it now" code path to diverge. The run itself happens on whichever runner
claims the job.

Admission can still refuse a job, in which case it is reported here as `skipped` and
recorded in the coverage ledger rather than silently dropped — `ogun coverage` says why.
A lapsed credential is one of those refusals, and it comes back within the second with the
fix in it, rather than after a container has started and 401'd three minutes later.

A fresh run with no ticket in it, which is the wrong thing when what you want is the work
that already failed: `ogun rerun <run>` is that one.

---

## Projects

### `ogun project add [dir] [--name <slug>]`

Tells *this machine* where a repo is checked out. The map is machine-local: a filesystem
path is a fact about one machine, so it never travels the wire and never lands in the
database.

Optional. A runner with no local path clones from the project's remote instead, so a
machine that joined a minute ago can already work on anything. Registering a checkout
makes runs faster, works offline, and lets a co-located control plane edit that project's
`.ogun/config.yaml`.

The directory must be the repo itself — the one with `.git` in it. The slug comes from the
repo's `.ogun/config.yaml` where there is one, so this machine's map agrees with what the
control plane calls the project; two names for one project means the path silently never
matches.

- `--name <slug>` — register under this slug instead. Needed when the repo has no
  `.ogun/config.yaml` and its directory name is not what the project is called.

Touches: `~/.ogun/config.json` (the projects map).

### `ogun project sync [dir]`

Reads the repo's `.ogun/config.yaml` and its skills, and registers the resolved
configuration with the control plane. Run it on a machine with the repo checked out: the
CLI is the half with filesystem access to a project, and the server never touches one,
which is what keeps absolute paths out of the database.

It posts the project, its workers, its cycles, its **sources**, its policies, and every
skill it can discover, then prints the workers it registered. Workers that have gone from
`config.yaml` are removed; workers created in the UI are left alone, because sync is not
their source of truth. It also registers the local path, so there is no need to run
`project add` as well.

A `sources:` block is where a ticket becomes a job (§4.13, ADR-0013), and sync is where a
source that could never fire is refused rather than left to poll quietly forever: a
`cycle:` naming nothing, or naming a cycle with more than one entry node. Each source that
does register prints the cycle it feeds. It does **not** print whether this machine holds
the credential it will need — `ogun connect list` answers that, and a source with none
polls, refuses, and records the command that fixes it.

It also names, in yellow, the lines in that file this build does not act on: a
`policies:` key with no implementation (`inertPolicies`), a source still written as
`team:` + `filter:`, and a source **condition key that has been retired**. All three are
accepted and all three keep working — a stored source config this build cannot parse is one
the poller *skips*, so refusing a dead key would stop a source instead of reporting it. The
cost of that kindness is that nothing would otherwise ever tell you, so sync does, at the
one moment you are looking at the file.

Retired today: **`conditions.branchPrefix`** on a `github` source. It decided whether a pull
request was Ogun's, and a branch name is a convention anybody with push access can satisfy —
a pull request on `ogun/looks-real` with the label on it got force-pushed over. That question
is now answered against `changes.branch`, the branch Ogun recorded publishing, and minted
branches carry no prefix at all, so the key has nothing left to mean. Delete the line.

A skill or worker only reaches an automated run once it is **on the default branch** — the
workspace is a clone at a pinned SHA, not your working copy. Sync says so when the tree is
dirty.

Touches: `~/.ogun/config.json` (the projects map), the database (project, workers,
skills).

### `ogun project list`

Every project the control plane knows about, with its default branch and remote. The
default when `ogun project` is given no subcommand.

### `ogun connect | connect list | disconnect`

```
ogun connect <integration> --app [--as <name>] [--project <slug>] [field=value …]
ogun connect <integration> --app --link <name> [--project <slug>]
ogun connect <integration> --consent [field=value …]
ogun connect <integration> --api-key [<key>] [--replace] [--project <slug>]
ogun connect list [--project <slug>]
ogun disconnect <integration> [--project <slug>] [--keep-application]
```

One vocabulary for giving a project **access** to an integration. `<integration>` is a
**value** — `linear` and `github` today — rather than a word in the command path, so a Jira
integration becomes a new argument rather than a whole new command tree.

#### the flag names what you are connecting

- **`--app`** — an application you registered in the provider. This is the default and needs
  no flag; the explicit spelling is for a script that must keep meaning this if the default
  changes. For **linear**, Ogun asks for a token in its own name through the
  `client_credentials` grant: no browser, no consent screen, nobody to approve it. The token
  lasts 30 days and is renewed by asking again, and **it reaches the workspace's public teams
  and no others** — so `connect` prints the teams the new token can actually read, because a
  workspace of private teams would otherwise poll successfully and find nothing, forever,
  with every surface reporting a healthy connection. For **github**, a GitHub App signs a JWT
  with its private key and exchanges it for an installation token: about an hour long, renewed
  by signing a fresh one, and Ogun gets a login of its own (`<app>[bot]`) rather than being
  indistinguishable from whoever issued a token.
- **`--api-key [<key>]`** — one personal key, and no application. Everything Ogun does, it
  does **as you**, and once write-back lands every comment it posts appears under your name on
  a board other people make decisions from. The fallback for an account where you cannot
  register an application at all.

It was called `--oauth`, and the rename matters rather than being tidier. That flag justified
itself on the grounds that *"an application registered in the provider always means a client
id and a client secret"*, and **that is false**: RFC 6749 §2.1 defines public clients, which
have a client id and no secret at all, and RFC 7591 §2 names five client authentication
methods of which a shared secret is one. The provider that forced the issue is in none of
them — a GitHub App authenticating as itself signs a JWT and exchanges it for an installation
token, which is not an OAuth grant type, so a flag called `--oauth` would have been a lie
about what it connects. `--app` names the thing the operator *has*.

`--consent` is **not a third kind**; it selects which grant, and it implies `--app`. It runs
Linear's authorization-code flow: Ogun prints a URL, somebody approves the installation in a
browser, and the token that comes back sees what *they* can see. **You need it if your teams
are private**, and for user-scoped access. It installs at the workspace level, so Linear needs
a workspace admin to approve it, and it is the one shape that needs the control plane running
— its CSRF nonce lives in that process and its callback is delivered to it. `--api-key
--consent` is refused: an api key has nobody to approve anything. So is `github --consent`: an
App authenticating as itself has nobody to ask.

#### what a connect asks Linear for, and why there is no flag for it

Every `ogun connect linear` asks for the same three scopes:
`read`, `comments:create`, `issues:create`.

There is **no `--write`**, and that is the point. A flag here would mint grants that work
until the first write months later, because somebody did not pass something — and the fix
for one of those is not a code change, it is finding a workspace admin to re-approve an
installation. Asking once, for the set the system actually uses, means the consent screen
somebody reads is the truth about what Ogun does.

**`issues:create` is the scope that moves a card.** Linear describes it as "creating *and
updating* issues", and there is no `issues:update` or `issues:write` in their set, so do
not go looking for one. `write` is deliberately not requested: it is every mutation in the
API, and Linear's own advice is to use a targeted scope.

A scope is fixed when the token is minted, so **a grant from before these scopes existed
cannot be widened in place.** `ogun connect list` shows what each one holds; reconnecting
is how you upgrade:

```
ogun connect linear --project heirchive-api
```

No fields and no flags — it reuses the application already on this machine. If what comes
back is narrower than what was asked for, a workspace admin approved a narrower install,
and the connect says so rather than reporting success.

#### the fields are `key=value`, and there are no per-provider flags

```
ogun connect linear --app clientId=07a66d39
ogun connect github --app appId=1234567 installationId=98765432 privateKey=./key.pem
```

The credentials have had three shapes. Positionals put them in the usage line and still got
it wrong: a client id and a client secret are two opaque strings from the same page of
Linear's settings, nothing about either says which slot it belongs in, and getting them the
wrong way round produces a token error naming the *client* rather than the order. Named flags
(`--client-id`, `--client-secret`) fixed that and broke on the second provider — a GitHub App
has an app id, an installation id and a private key, none of them a client anything — so
declaring one flag per credential would mean a flag table that grows a column per provider,
each row valid for exactly one value of `<integration>` and an "unknown option" for every
other. **There are no per-provider flags, ever.**

`field=value` keeps everything the named flags bought — each value labelled, order
irrelevant, nothing a coin flip — and makes the set of labels a fact about the *provider*
rather than about the command:

| integration | fields |
| --- | --- |
| `linear` | `clientId`, `clientSecret` |
| `github` | `appId`, `installationId`, `privateKey` |

An **unknown key is an error that lists the valid ones** and stores nothing, which is where
the discoverability a declared flag would have given gets delivered: at the moment somebody
is looking, rather than on a help page they did not open. `--oauth`, `--client-id`,
`--client-secret` and `--app-token` are **removed, not deprecated** — a deprecation stub is a
permanent row in the flag table that has to be maintained past the point anybody remembers
what it was for, and the parser's refusal already prints a usage line carrying `field=value`.

**Any field you leave out is prompted for, one at a time** — the public ones visibly so you
can check what you pasted, the secrets with the echo off. A **pipe feeds those prompts in
order**, one line per field, in the order above; there is no `--from` flag and no second
mechanism, because a second path to the same place is two implementations that disagree about
trimming the first time somebody fixes one of them.

```
printf '%s\n%s\n' "$ID" "$SECRET" | ogun connect linear --app
```

For a field the schema types as a **PEM** — `github privateKey` — **a value containing a
newline is the key itself, and anything else is a path to read.** That is not a heuristic: a
PEM always has newlines and a path never does, so the two are distinguishable with certainty.
`privateKey=./key.pem` and `privateKey="$(cat key.pem)"` both work; a path draws no inline
warning, because a filename is not a credential.

Passing a secret inline **works and prints a warning** — argv is readable by every user on
the box through `/proc/<pid>/cmdline` while the command runs, and your shell writes the whole
line to its history — because a refusal cannot un-leak a value that is already in both, and a
usage line that names an argument it then refuses teaches you the documentation lies. A public
field draws no warning: a client id is in every authorization URL a browser visits and on the
provider's own settings page, and a warning that fires on a value that is not a secret is how
people learn to scroll past warnings.

With **no fields at all** and a grant already on file, the application that grant came from is
reused and nothing is asked for — the reconnect after a token lapses. Giving one field rotates
it: `clientSecret=<new>` keeps the registered client id, and a **new** `clientId` always asks
for its own secret, because a stored secret belongs to the application it was issued for. A
GitHub private key belongs to the **App** rather than to the installation, so changing
`installationId` keeps the key.

#### nothing is stored until a token comes back

The order is **exchange → identify → name the application → write it → write the grant.** An
application in `~/.ogun/config.json` is one that has been spent at least once, and the name on
it describes an account the credential actually reached.

The previous order wrote the application first, which bought a cheap retry: a failed token
request left the project "registered, not connected", and the operator re-ran the command
without pasting anything. The cost was the thing this repository has one sentence about — *a
credential nothing reads looks exactly like one that works* — a client secret on disk that no
poll would ever spend, reported by `connect list` and `doctor` as a thing that exists. So the
new cost is stated rather than hidden: **a first-ever connect whose token call fails stores
nothing and asks for the fields again.** A reconnect is unaffected. `--consent` holds the
credentials in the server's in-memory, single-use, ten-minute pending-authorization entry
across the browser round trip rather than writing them, for the same reason.

#### an application is shared; a grant is not

An **application** is a credential registered with a provider — a Linear OAuth app, a GitHub
App — and one of them serves every project that reaches that provider. A **grant** is one
project's live token from one of those. They used to be one map keyed by project, so a second
project meant a second copy of the same client secret or private key: two values that must
agree, with nothing that makes them, and no way to tell which one a poll used. **A GitHub
App's private key is displayed once at generation and can never be retrieved again**, which
is what made the duplication untenable rather than merely untidy.

So an application has a **name**, and the name is the handle:

- **`--as <name>`** sets it. The default is **derived** from the account the credential proved
  it reaches — `github:heirchive`, `linear:acme`, lowercased — and never from the project
  slug, because naming a shared thing after one of its users is wrong as soon as there are
  two. Override it when one account has two applications, which would otherwise derive the
  same name and replace each other.
- **`--link <name>`** points a project at an application already registered here: no
  credentials typed again, no second copy of a private key. **It still mints a token**,
  because "connected" has to mean "proved", not "a pointer was written" — a link that only
  recorded a name would report a project as connected on credentials somebody may have
  rotated a month ago, and the first evidence would be a poll at 3am. A bare `--link` with no
  value is an error that **lists** the applications for that provider, because that is the one
  thing you do not know when you type it.

Replacing the application under a name with a *different* application (a different client id,
or a different App or installation) **drops the grants it had minted** and names the projects
that were disconnected: they were tokens from an application those projects no longer use, and
keeping them would leave connections that report as healthy and 401 on the next poll. Rotating
a secret or a private key keeps every grant, because every token the application already
issued still works.

#### what connecting one way does to the other

`--app` and `--consent` remove any personal key stored for that project, and `--api-key` is
**refused** on a project that already has a working grant, because a grant wins over a key and
storing one there would write a credential nothing reads. Switching a `--consent` connection
to the default is refused too — it is a silent reduction in reach, from what an approver could
see to public teams only.

**The project comes from the directory** you are standing in — the name in
`.ogun/config.yaml`, else the registered project this directory sits inside — resolved exactly
as `ogun project add` and `ogun project sync` resolve it, with `--project` to override. A slug
this machine has no record of is refused **before anything is asked for**, because a credential
filed under a project nothing polls reports as connected and is read by nothing;
`--allow-unregistered` is the way through for a control plane whose repositories live
elsewhere, and it warns. One rule for every kind: the same command, the same slug, the same
refusal.

`ogun connect list` reads `~/.ogun/config.json` directly and answers with the control plane
down, which is when the question is usually asked. It was `ogun connections`, a top-level noun
beside three verbs; a listing is a subcommand now, mirroring `ogun secret list`, and the old
spelling is refused with a line naming the new one.

**Two tables**, because there are two kinds of thing. The applications table gives each one's
name, provider, method, the identifiers that are **not** secrets, and which projects use it —
and calls out any application **no project holds a grant from**, because that is a credential
on the disk nothing reads, reachable through `disconnect --keep-application` for the last
project using it. The per-project rows follow, each naming the application it goes **through**.
A GitHub credential would not have appeared in this listing at all before the split. The
**VIA** column names the mechanism — `app token`, `consent`, `app install`, `api key` —
because the grants differ in what they can *see* and "connected" alone cannot explain a source
finding no tickets. A key sitting behind a working grant is shown in red as **NOT used**. It
shows keys only where the name is an integration — `ogun secret` stores free-form names now,
and a webhook signing key is not something a project reaches anything with — and it counts
anything it left out on the last line, so a short table never quietly implies an empty store.
It lists the whole machine and does not narrow to the current directory: `connect` and
`disconnect` act on exactly one project, so naming the wrong one is their whole failure mode,
while a listing that answered for wherever the shell was standing would say "nothing
connected" on a machine holding four. Nothing anywhere prints a stored value back.

`ogun disconnect` removes this project's token, any personal key, and — **only if no other
project is still using it** — the application the token came from. It stays a top-level verb
rather than becoming `connect rm`, because it revokes a token at Linear: an act on the outside
world rather than the removal of a row from a listing.

An application another project shares is **kept**, and the projects still using it are named:
a cascade would take four working projects offline to satisfy one `disconnect` typed in the
wrong directory, and "disconnected" said while a private key is still on the disk is a
half-truth. When nothing else uses it, it goes, because a credential kept after the last thing
that read it is a live credential nobody is watching and it would be in every backup of the
machine. For Linear that is the client id and secret, which under the default grant *are* the
credential — leaving them would be a disconnect the machine undoes by itself. **For GitHub it
is the private key, and GitHub shows one only once**: reconnecting means generating a new one.
`--keep-application` keeps it, and is **refused** on a Linear client-credentials connection
for the reason above; it is allowed for github, where a key with no installation token beside
it mints nothing until somebody signs a JWT with it.

The Linear token is revoked at Linear too, best-effort, and whether that worked is its own
line. **GitHub has no endpoint that ends an installation token early** — a one-hour life is
the whole of its revocation story — so that is said rather than a revoke being reported.
Neither the integration nor the project is checked, where `connect` checks both: `connect
list` prints whatever the file holds, that file gets hand-edited, and a row you can see has to
be a row you can remove.

Run these on the **control-plane machine** — it is what polls, so it is where the credential
has to be. Only `--consent` needs the server up; the rest write the file directly, so they
work before `ogun init`, with the database down, and over SSH.

Touches: `~/.ogun/config.json` (the `applications` and `grants` blocks, or `secrets` with
`--api-key`), mode 0600.

### `ogun secret set | list | rm`

```
ogun secret set <name> <key> [--replace] [--project <slug>] [--allow-unregistered]
ogun secret list [--project <slug>]
ogun secret rm <name> [--project <slug>]
```

One value under one name, for one project, on the machine that reads it.

This is **not** a second spelling of `ogun connect`. `connect` is *access* — which product,
and how Ogun gets in; it knows what a grant is and what a client id is, and it refuses an
integration it cannot poll. `secret` is *storage* — one free-form name, one value, for
anything at all: a webhook signing key, a shared HMAC, a token something other than a poll
consumes.

It was deleted for two days, folded into `connect` on the observation that every name in
`SECRET_NAMES` was an integration credential. The observation was true and the inference
was not: the reason nothing else was in that set is that the set refused everything else,
so "no counter-example exists" was a fact about the validator rather than about the world.
**A secret is not guaranteed to be an integration.**

#### the overlap, settled

`ogun secret set linear <key>` and `ogun connect linear --api-key <key>` write **the same
row** — `secrets.<project>.linear` in `~/.ogun/config.json` — through the same function,
under the same lock. Two maps that could each hold a `linear` key is the "two stores that
can disagree" shape ADR-0012 rejected when it refused a second secrets file, and it would be
worse here because the disagreement would be between two commands the same operator runs.

So the rules about that row live in one place and both doors call them: a key is refused
behind a working OAuth grant either way, a name that is already taken is settled the same
way either way — asked about at a terminal, refused without `--replace` off one — and the
confirmation reports `stored` or `replaced` from inside the same read-modify-write. The listings then agree by construction — `connect list` shows what a
project can *reach* (grants, plus keys whose name is an integration) and `secret list` shows
what is *stored* under a name, marking a row a grant has taken over with the same red **NOT
used** the other one prints.

#### a name is whatever the project calls it

`connect` still validates the integration against `SECRET_NAMES`, because there a
misspelling is exact: `ogun connect linaer` would be a live credential filed under a name
nothing polls. `secret set` cannot borrow that argument — arbitrary names are the point — so
**only what cannot work is refused**: an empty name, whitespace (`ogun secret rm` takes one
word, and `list` separates its columns with spaces), a control character (names are printed
back to a terminal, where an escape sequence rewrites the line it lands on), and
`__proto__` (the config file is read back through a schema that drops that key, so the value
would be stored now and gone on the next write). Case is kept. `DATABASE_URL`,
`STRIPE_SECRET_KEY`, `stripe-webhook`, `my_api_key`.

There was a format rule here — lowercase, dots and dashes, no underscores — and it was
wrong. It refused the conventional spelling of a secret name in order to catch a key pasted
into the name slot, which is not even a mistake: `ogun secret set lin_api_9f3…` names a
secret `lin_api_9f3…` and then prompts for its value. No rule admits
`AWS_SECRET_ACCESS_KEY` and refuses `lin_api_9f3…`; they are the same shape.

What replaces the closed set is the line that was already beside it: **after storing a name
that is not in `SECRET_NAMES`, it says so** and lists the names Ogun does poll under. The
closed set existed to stop "a secret nothing reads looks exactly like one that works, right
up until the night it mattered"; a free-form store cannot refuse, so it moves that fact from
a refusal to a statement at the one moment somebody is looking — and for a key in the wrong
position, *"nothing in this build reads a secret named `lin_api_9f3…`"* is exactly the
sentence that catches it. A refusal still never repeats the argument back, because a key can
land there and stderr is not where it should be quoted.

#### an overwrite is settled before the value is collected

There is no history and no second slot, so replacing a value destroys it. `secret set` on a
name that already holds one **asks at a terminal** and **refuses off one** unless
`--replace` is passed — one rule that behaves sensibly in both places: a person gets asked
before they paste anything, and a script fails loudly rather than destroying a credential it
did not know was there. `--replace` is how a script says it means it, and it reads as that a
year later where a `--yes` would only say somebody was tired of being asked.

It fires only when there is a value to destroy: not on a first set, and not on a blank entry,
which is a repair rather than a replace. `ogun connect <integration> --api-key` takes the
same flag and calls the same function, because two doors onto one row that disagreed about
overwriting would be worse than either rule. `--replace` is refused beside an
application connection — the flag is about a stored api key and an application connection
has none to destroy. Reconnecting reuses what is registered here and takes a fresh token,
and the token it replaces was going to expire on its own, so nothing there cannot be got
again. Refused rather than ignored: somebody who typed it believes a reconnect is gated,
and finding out it never was is the kind of thing found out afterwards.

`<key>` is a positional where `connect`'s credentials are flags, and the rule behind both is
one sentence: a lone value can be positional; several credential values of the same shape
must be named. Leave it off to be prompted with the echo off, pipe it, or pass it inline and
be warned — the same three paths, from the same function.

`ogun secret rm` checks nothing, exactly as `disconnect` checks nothing: a row `list` shows
has to be a row you can remove. It cannot touch an OAuth grant, so a project that is still
connected is told it is still connected.

Touches: `~/.ogun/config.json` (the `secrets` block for that project), mode 0600.

---

## Skills

A skill is instructions — prose committed to git. A worker binds one to a runtime. Where
skills resolve from, and why they live in the repo being reviewed, is in
[`setup.md`](setup.md#skills-where-they-come-from).

### `ogun skill new <name> [--dir <repo>]`

Scaffolds `.agents/skills/<name>/` in the repo: `SKILL.md`, `agents/ogun.yaml`, and a
`references/` directory. The name must be lowercase kebab-case — it becomes a directory
and a config key.

The scaffold leaves the parts that need thought marked `TODO` rather than filling them
with plausible defaults you would forget to replace.

It also links the new directory into `.claude/skills/` and `.codex/skills/`. No single
directory is read by both runtimes, so the files live in one place and each runtime's
directory points at it — otherwise a skill you authored is invisible to one of the two
agents when you open the repo yourself.

- `--dir <repo>` — the repo to write into (default: the current directory).

Touches: the repo — `.agents/skills/<name>/`, plus a relative symlink in each runtime
directory.

### `ogun skill link [--dir <repo>]`

Does that linking for skills authored before `skill new` did it, or for a checkout on a
filesystem that dropped the symlinks. An automated run never needs this — the runner
copies the one skill a job needs into the workspace regardless — only opening the repo
yourself does.

Sources are `.agents/skills/` and, inside the Ogun repo, `skills/`. The first wins,
matching how the runner resolves a worker's skill.

### `ogun skills [--project <slug>]`

Every skill the control plane knows about, where it came from, and **which workers bind
it**. A skill is the durable artifact and a worker is a thin binding of one to a runtime,
so the useful column is who uses it: a skill nothing points at is dead weight, and that is
invisible if you list skills and workers separately.

### `ogun skills show <name> [--project <slug>]`

One skill in full — its source path, version hash, the workers that bind it, its default
prompt, its invocation policy, its references, and the `SKILL.md` body a worker will
actually run.

`--project` is optional while the control plane knows one project and required after that,
because a repo may override a builtin of the same name. `ogun skill show <name>` and a bare
`ogun skills <name>` are the same command.

---

## Workers and runs

### `ogun workers [project]`

Every worker: enabled or not, its project, the skill it binds, and the runtime,
permissions and sandbox it runs with. The optional argument filters to one project and is
positional, not a flag.

Workers are defined in the repo's `.ogun/config.yaml` or created in the UI — the UI's form
writes `config.yaml` and leaves the diff uncommitted for you to review. There is one
definition of a worker and it is in git.

### `ogun cycles [project]`

Every cycle: its graph, the schedule that drives it, when that next fires, and how the
last run ended. The optional argument filters to one project and is positional, not a
flag.

A cycle is a DAG of jobs and is the unit that schedules — the nightly fan-in of two
reviewers into triage is one row here and three jobs a night. Nothing else prints one:
`ogun workers` says "via nightly" against each member and stops there, so a cycle that is
correct in `config.yaml` and absent from the database looks exactly like a healthy one.
The columns are chosen against that.

```
   CYCLE    PROJECT  GRAPH                                         SCHEDULE   NEXT    LAST RUN
●  nightly  ogun     adversarial-review, security-review → triage  0 3 * * *  in 10h  complete 14h ago
```

Single-worker cycles are left out. Every worker has one carrying its own `schedule:`, so
listing them here would be `ogun workers` again under another name; the count that was
left out is printed under the table rather than silently dropped.

The timezone is shown beside the expression only when it is not this machine's. `0 3 * * *`
means three in the morning wherever the control plane resolved it, and those are the same
string on every machine.

### `ogun cycles show <name> [--project <slug>]`

One cycle in full: every node in execution order, what each waits for, and whether it
stages or writes to the finding inbox — plus the next three occurrences and the last run.

Staging is derived from the graph rather than declared on the worker (§4.12), so this is
the only place it is written down. A reviewer that feeds triage publishes nothing itself,
and nothing in `config.yaml` says so.

The next occurrences come from the control plane, computed by the same parser the foreman
uses. The question a cron expression raises is "will *this system* fire when I think",
which a second implementation cannot answer.

- `--project <slug>` — which project owns it. Only needed when two projects have a cycle
  of the same name.

### `ogun rerun <run>`

Runs one finished job again, in the cycle run it belongs to, with the prompt and the
ticket it was created with. For the run that failed before producing anything — a missing
image, a lapsed token, a machine that went away: fix the cause, then run this.

Not `ogun trigger` with a different name. `trigger` starts a *fresh* cycle run from a
cycle's current definition and has no ticket in it, which is the wrong thing entirely when
the work you want repeated was about one. This re-queues a job that already exists, so
the ticket it was about and the pull request it was revising are still the ones it
answers, and **nothing is emitted a second time**: the emission ledger is at most once per
ticket, forever, and this never writes to it. One ticket, one emission, one cycle run, and
now two runs of one of its nodes.

**One node, not the whole cycle.** On a `scope → plan → implement` pipeline, re-running a
failed `implement` leaves the plan that already succeeded alone — re-running `scope` would
spend an agent to produce a plan that is already in the database, and `implement` would
then build the new one rather than the one it was about to. Nodes that were skipped
*because* this one failed go back to `blocked`, so the rest of the cycle carries on if the
retry succeeds; nodes admission refused stay refused, because that is a decision this
changes nothing about.

Two refusals, and they are the whole policy:

- the job **has not finished**. There is no attempt to repeat yet, and re-queueing a
  claimed job would hand the same work to a second runner while the first is inside it.
- the work was **already published**. A branch exists on the remote and usually a pull
  request pointing at it, so a second run means a second patch — and the publisher would
  either open a second pull request for one piece of work or move the first somewhere
  else. That is the one thing a re-run can do that cannot be undone from inside Ogun. Ask
  for another revision on the pull request itself, which is what the revision source is
  for.

A `dispatched` run whose patch was *not* published is not refused: that is work nobody can
see, and it is exactly the state a retry starts from. Nor is a `declined` run — declining
is a result, nothing outside Ogun was told, and asking again after the ticket was
rewritten is an ordinary thing to want.

Admission runs again, on the same terms the cycle run itself passed, so an open failure
breaker, a worker somebody has disabled since, or a fleet whose tokens have lapsed comes
back as a sentence rather than being bypassed by a button.

The argument is a run id, or as much of the front of one as `ogun runs` prints. An
ambiguous prefix is refused rather than guessed. The same control is on each run's page in
the web UI, and on the failed rows of the Runs list.

A runner's token cannot reach this: a machine does not get to re-run its own failure.
Nothing in the control plane calls it either — no poller, no sweep, no schedule — which is
what keeps it a thing a person does rather than the retry loop the ledger refuses to be.

### `ogun reconsider <ticket>… | --unjudged | --declined`

Releases the claim on an emission, so the next poll can emit that ticket again. The one way
out of the ledger `ogun rerun` above refuses to write to.

A source emits a ticket **at most once, ever** — the row is the claim, and a poll that finds
one skips the ticket. That is what stops a five-minute poll re-dispatching every open card
forever, since Ogun writes nothing back for the card to record (ADR-0004). What it had no
answer for is a claim spent on nothing: a scope job admission refused, a harness that
crashed before any judgement, a ticket declined by an evaluator whose skill, severity
threshold and write-back behaviour have all changed since. Of thirty-three tickets emitted
in one day on the machine this was built for, nine never received a judgement at all and
could never receive one.

**Not the same as `ogun rerun`, and they do not overlap.** `rerun` repeats one node of a run
that already exists, inside the same cycle run, with the ticket it was created with — for
the run that failed before producing anything. This is for the ticket with nothing worth
repeating: it releases the claim, and the ordinary machinery does the ordinary thing. The
next poll reads the tracker live, applies the current filter, and starts a fresh cycle run
from the current definition. If there *is* a run to repeat, `rerun` is cheaper and keeps the
plan that already succeeded.

**A dry run is what you get**, for both selections, unless `--apply` is passed. It prints
each ticket, what became of it — which worker declined it, which node was skipped before
starting — and what that attempt cost, so the thing you are about to pay for twice is in
front of you first.

Two classes, and deliberately no word for "everything":

- `--unjudged` — nothing ever judged it: the claim failed, admission refused the job, or
  every run ended in error. Money spent and nothing learned.
- `--declined` — a worker ran, the gate passed, and its answer was no. This is the one to
  reach for after a skill or a threshold changes.

They cannot be combined, and neither can be combined with a ticket: a class and a list are
different decisions, and a preview can only be of one of them.

Refused per ticket, with the reason printed rather than the row silently skipped:

- **it produced a pull request.** Re-emitting would do the work again and open a second
  pull request for work that already exists, landing on a reviewer who has read the first.
  This is the expensive mistake, so it is refused outright — including for a draft, which
  `rerun` allows: a re-run is the same job updating the branch it owns under a lease, while
  this is a different job that owns nothing. Ask for a revision on the pull request itself.
- **it is still going.** Releasing a live claim puts two agents on one ticket.
- **it is already reconsidered.** The claim is released; the poll is what has not happened.
- **it is not a ticket.** A round of review on a pull request is bounded by its own budget,
  which this does not lift.

Releasing the claim is necessary and not sufficient. The next poll reads the tracker live,
so a ticket that has since been closed, moved out of the status the filter asks for, or
whose source is switched off, stays exactly where it is — the output names the source that
will look and how often.

The row is **stamped, not deleted**: `forgotten_at` is set and the unique index is partial
on it. A delete would also sever the only link between a cycle run and the ticket it was
about, so the runs that already happened would lose their subject and "what did this cost
last time" would stop being answerable. The judgement is what a person withdraws, not the
evidence.

The single-ticket case is also on the Coverage page, in the card that lists the tickets
which already produced work — the same preview, then a second press to release. The classes
are deliberately terminal-only: a page that re-queues a night's work on one click is a page
where the click is the only part anybody reads.

- `--apply` — actually release the claims. Without it nothing is written.
- `--project <slug>` — which project, when the current directory is not inside it.

A runner's token cannot reach this either, and nothing in the control plane calls it.

### `ogun runs`

The last 30 runs: when, project, worker, outcome, duration, and the run id. No flags and
no filter — the web UI is where you drill into one. The `RUN` column is the first eight
characters of the id, which is what `ogun rerun` takes.

### `ogun coverage <project>`

What ran for a project, what did not, and why. A worker that never ran and a worker that
ran and found nothing are different facts; the ledger records both, with the reason
admission refused a job.

### `ogun sources [--project <slug>] [--source <name>] [--ticket <key>]`

Whether the outside world is still reaching this project. A source polls Linear on a
cadence and turns admitted tickets into cycle runs (§4.13); every look is recorded,
including the ones that found nothing and the ones that failed, because a dead key, a
renamed team, a typo in `status:` and a genuinely quiet week are otherwise the same
observation.

It prints a **state** per source, not a log. There are ~288 polls a day per source, and a
listing of them answers "what happened at 03:12" instead of "is this working".

| state | means |
|---|---|
| `healthy` | polling, and the ledger has nothing to report |
| `silent` | polling normally and matching nothing for over a week. **Not a failure** |
| `failing` | asked Linear and got no answer — always with *which kind*, below |
| `refused` | never reached Linear; something local, and the detail names the fix |
| `overdue` | **nothing looked at all**, and no poll row says why |
| `never-polled` | indexed, and its first poll has not come round yet |
| `disabled` | switched off in `config.yaml` — not a fault |

`overdue` is the one worth knowing about. It is the only state with no ledger row behind
it, and the only evidence of two failures that are otherwise completely invisible: a
control plane that is not running its poll loop, and a source whose stored config this
build cannot parse — which the poller skips deliberately, silently, and forever.

A `failing` source always says which kind, and the four are not degrees of one thing:

| kind | remedy |
|---|---|
| `auth` | the credential. Nothing retries this into working — `ogun connect` |
| `ratelimited` | Linear is throttling. It clears itself; raise `pollMinutes` if it does not |
| `transport` | the network, or Linear. The next poll asks again |
| `local` | Linear answered and this machine could not store the token |

It reaches the control plane, unlike `ogun connect list` — the ledger is in postgres, not
in this machine's `config.json`. That is itself part of the answer when it cannot connect:
the poll loop runs *inside* the control-plane process, so a server that is down is also a
server that is not polling.

- `--project <slug>` — which project, when the current directory is not inside it.
- `--source <name>` — one source in full: what it admits, the statuses its polls actually
  saw, and the last 20 polls. The pairing is the point — `status: [To Do]` against a column
  the team calls `Todo` is only visibly wrong when the two lists are side by side.
- `--ticket <key>` — has this ticket already produced work? Ogun writes nothing back to
  Linear (ADR-0004), so a ticket that has been completely dealt with sits in `Todo` with its
  label on, looking exactly like one nothing ever saw. "It was emitted on Tuesday, into this
  cycle run" is the answer to most of the questions a live source generates. A ticket with
  no row is **not** one that was rejected: refusals are deliberately not recorded per
  ticket, since a ticket refused today may be admitted next week. When the answer is "it
  was emitted, and declined by a worker you have rewritten since", `ogun reconsider` is
  what releases the claim.

No positional arguments. `ogun coverage <project>` takes a bare word as the project, so
`ogun sources tickets` is a plausible thing to type and could mean either a project or a
source; it is refused rather than guessed at.

### `ogun findings list [--project <slug>] [--status <a,b>]`

The finding inbox: severity, fingerprint, how many runs have seen it, and the title.

- `--project <slug>` — only this project.
- `--status <a,b>` — comma-separated statuses to include. Defaults to `open,triaged` —
  the inbox, rather than everything ever found.

### `ogun findings schema`

Prints the shape of a findings document and the definition of a fingerprint. A fingerprint
names the *meaning* of an issue rather than its location, so the same problem found next
week is recognised as the same finding and a rebase does not mint a new identity for an
unchanged one.

Mostly read by a skill that needs to remind itself, but it is the quickest way to see the
format from a terminal too.

---

## Used by skills, inside the sandbox

These three run inside a job's container, invoked by a skill — not usually by you. The CLI
owns every format an agent touches, so a skill never asks for well-formed JSON in prose:
an agent that free-hands its output produces a different shape every night and nothing
downstream can depend on it.

### `ogun findings write [--out <file>]`

Reads a findings document on stdin, validates it against the schema, checks every
fingerprint, and writes it to `.ogun-out/findings.json` (or `OGUN_OUTPUT_PATH`, or
`--out`). A document that does not validate is rejected with the expected shape printed
beside the errors.

Writing an empty `findings` array is meaningful and expected: a clean review and a review
that never happened are different facts.

### `ogun validate-findings [file]`

Schema- and fingerprint-checks a document already on disk, defaulting to the same path.
Exits non-zero on a document that does not hold, which is what makes it usable as a verify
lens.

### `ogun check-citations [file]`

Checks every citation against the tree that was reviewed, via `git ls-files` in the current
directory: the path must be tracked, and the cited line must exist in it. Cheap, and it
runs before any expensive verification step.

The line half matters as much as the path — a confabulated finding names a real file at an
invented location, and a path-only check waves that through. Exits non-zero when a citation
does not hold.

---

## More machines

One control plane, N runners. Runners always connect outward; the control plane never
dials a runner. Enrolling is therefore: mint a credential on the control plane, carry it to
the other machine. The network side of this — bridging, VPNs, and what to do when the
control plane's address is private to its host — is in
[`setup.md`](setup.md#connecting-a-second-machine).

### `ogun runner invite [--note <text>] [--url <url>]`

**On the control plane.** Mints a single-use join token and prints the exact
`ogun runner join` command to run on the machine being added.

It takes no machine name. The machine has not joined yet and it is the thing that knows its
own hostname; naming it here would be guessing, and would leave a row for a machine that
may never appear.

The token is shown once. Only its hash is stored, which is what makes storing it safe — a
lost token is re-issued rather than recovered.

- `--note <text>` — a note for your own benefit ("the mac", "the NAS"), shown against the
  outstanding invite in the UI. Never a machine name.
- `--url <url>` — the address to print in the join command. Defaults to the first address
  the control plane believes it is reachable at, which it cannot verify from here; pass
  this when it is reached through a VPN, a proxy, or a bridged interface.

Touches: the database (an invite row, holding only the hash).

### `ogun runner join`

```
ogun runner join <url> --token <token> [--name <name>] [--labels a,b] [--force]
```

**On the machine being added**, with the command `ogun runner invite` printed.

It checks the URL answers before registering anything: a wrong or unreachable address is
the most likely mistake in this flow, and it is otherwise silent until the first claim
never happens.

The token becomes this machine's permanent credential. It can claim work and report on it,
and nothing else — defining a worker is defining what executes on the host, so a
compromised runner must not be able to hand itself a new prompt.

`--name` and `--labels` mean what they do for
[`runner init`](#ogun-runner-init). The local config is merged rather than replaced, so
joining does not discard repository paths already registered here.

`--force` is required to join a *different* control plane, or to join under a different
name. Joining rewrites the runner block wholesale — name, url and token — so without the
guard it silently abandoned the identity this machine already answered to, along with the
run history filed under it. Re-joining the same control plane under the same name is a
refresh and needs nothing.

Touches: `~/.ogun/config.json` (the runner block, including the token), creates
`~/.ogun/work/`, and a runner row on the control plane.

### `ogun token show [--quiet]`

**On the control-plane machine.** Prints the admin secret.

There is deliberately no create step: `ogun server` generates one the first time it binds
beyond localhost and stores it, and the CLI on that machine reads the same file — so nobody
has to carry a secret between two commands. You need to *see* it only to unlock the web UI
from another device, or to run the CLI from one (`export OGUN_ADMIN_TOKEN=…`).

Runners do not need it and should not have it; they get their own credential from
`ogun runner invite`.

- `--quiet`, `-q` — print the bare token, for `export OGUN_ADMIN_TOKEN=$(ogun token show -q)`.

### `ogun token rotate`

Replaces the admin secret. Every browser session and every exported `OGUN_ADMIN_TOKEN`
stops working; runner tokens are separate credentials and are unaffected. Restart
`ogun server` for it to take effect — the running process holds the old one.

Touches: `~/.ogun/config.json`.
