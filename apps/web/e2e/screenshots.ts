import { mkdir, writeFile } from 'node:fs/promises'
import { open, reroute, settle } from './harness.ts'
import {
  ALL_CLEAR,
  APPLICATIONS_WITH_AN_ORPHAN,
  COVERAGE,
  LINEAR_CONNECTED,
  LINEAR_OPTIONS_UNREACHABLE,
  QUEUE_UNMATCHED,
  RERUN_PRESSED,
  RUN_FAILED,
  RUN_PUBLISHED,
  RUN_UNPROVED,
  RUN_WITH_EVENTS,
  RUNS,
  RUNS_AFTER_RERUN,
  SKILLS_FOR_FORM,
} from './fixtures.ts'

/**
 * The UI, photographed — one file per state.
 *
 * Two bugs in this UI were found by looking at a picture and could not have been found
 * any other way. The tray's collapsed line rendered correct markup and read as
 * "2 proble…" at the default sidebar width; a test of my own passed against text in the
 * wrong element while the page under it was empty. Neither is visible to an assertion
 * about markup, and both are obvious in a screenshot.
 *
 * **[amended] They are not committed.** This comment used to say they were, on the
 * grounds that "a private repository cannot get an image diff by linking to an image
 * host". That was asserted and never tested, and it is false:
 * `blob/screenshots/<file>.png?raw=1` is not camo-proxied, so a reviewer's own session
 * authenticates the fetch and the image renders inline on a private repo. Committing them
 * cost more than it bought — git keeps every version of every blob a branch has pointed
 * at, so a screenshot per UI change grows `main` forever. `pnpm screenshots` publishes
 * this directory to the orphan `screenshots` branch, which has no parent and is
 * force-pushed, so only the current set is reachable. Links in merged pull requests go
 * stale; that is the accepted trade.
 *
 * ### They have to be stable
 *
 * A screenshot that differs run to run is a diff nobody reads, and the whole scheme dies
 * the first time it cries wolf. So: a fixed viewport, animations off, no caret, and
 * fixtures carrying no clock — nothing here renders a relative time, because "3 days ago"
 * is a pixel difference every day.
 *
 * The residual is font rendering, which is a property of the machine. Two people running
 * this on different distributions will produce different bytes for the same UI. That is
 * the honest limit of committing screenshots without a container, and it is why these are
 * a review aid rather than an assertion — nothing fails when they change.
 */

const DIR = new URL('../../../docs/screenshots/', import.meta.url).pathname

type Shot = {
  name: string
  path: string
  status?: unknown
  /** `unreachable` shows the editor with its Linear suggestions missing. */
  linearOptions?: 'unreachable'
  /**
   * An ISO instant to pin the browser's clock to before the page loads.
   *
   * The note above says no captured fixture may render a relative time, and for every
   * shot until now that was free — none of those pages shows one. The Runs page is built
   * out of them: "3h ago", "ran for 7m", a clock counting up on an in-flight row. Without
   * a fixed now, this file's own stability rule would forbid photographing the page this
   * whole change is about.
   *
   * Pinning the clock rather than rewriting the fixtures in absolute time, because the
   * relative rendering IS the thing under review — a shot of absolute timestamps would be
   * a picture of a page nobody uses.
   */
  now?: string
  /**
   * Extra route bodies for this shot. `ROUTES['/api/runs']` is deliberately empty so that
   * every other page's shot is unaffected by a list full of relative times; the three
   * shots that are *about* that list opt into the fixture here.
   */
  routes?: Record<string, unknown> 
  /**
   * Photograph the whole scrollable page rather than the viewport.
   *
   * Every other shot here is of something above the fold at 1280x800. The run page's
   * timeline is not: it sits under the metadata card and the Result section, so a
   * viewport screenshot of that page is a picture of everything except the part under
   * review.
   */
  fullPage?: boolean
  /** Anything to do before the shutter: open the panel, drag the handle. */
  act?: (page: Awaited<ReturnType<typeof open>>['page']) => Promise<void>
  clip?: { x: number; y: number; width: number; height: number }
}

/**
 * Open one source's editor, by name.
 *
 * `page.click('text=Edit')` used to do this, because exactly one card had the button —
 * every other source was a github one, which had no editor. Both kinds are editable now,
 * so a bare text selector matches several and playwright refuses it in strict mode. The
 * name is also what the shot is actually about.
 */
const edit = async (page: Awaited<ReturnType<typeof open>>['page'], source: string) => {
  await page
    .locator('.card')
    .filter({ hasText: source })
    .first()
    .getByRole('button', { name: 'Edit' })
    .click()
  await page.waitForSelector('.form')
}

const editLinear = (page: Awaited<ReturnType<typeof open>>['page']) => edit(page, 'linear-todo')

/**
 * Put a heading at the top of the frame, and refuse to take the shot if it is not there.
 *
 * ### Why this throws
 *
 * The two call sites below used to do this inline with `heading?.scrollIntoView(...)`,
 * and one of them went stale: the `h2` was renamed, `find` returned `undefined`, the
 * optional call did nothing, and the shot quietly became a picture of the top of
 * Settings. It stayed that way for weeks. Nothing failed, because a scroll that does not
 * happen is not an error — it is a photograph of somewhere else.
 *
 * ### Why the message is built from the argument
 *
 * The first version of this guard hardcoded the heading in its own error string, so the
 * selector and the message could disagree — and they did, within an hour of being
 * written. One copy of the name, used for both the search and the sentence.
 *
 * `subject` says what the shot is of, because the person reading this failure is looking
 * at a renamed heading and needs to know what the shot was trying to frame before they
 * can choose the new target.
 */
type ShotPage = Awaited<ReturnType<typeof open>>['page']

async function scrollToHeading(
  page: ShotPage,
  heading: string,
  subject: string,
): Promise<void> {
  await page.evaluate(
    ({ heading, subject }: { heading: string; subject: string }) => {
      const found = [...document.querySelectorAll('h2')].find((h) => h.textContent === heading)
      if (!found) {
        throw new Error(
          `no <h2> reads "${heading}" — this shot scrolls to it so the frame holds ` +
            `${subject}. Without it the picture is the top of the page. Point this at ` +
            'whatever the heading says now.',
        )
      }
      // `scrollIntoView`, not `scrollIntoViewIfNeeded`: a heading one pixel inside the
      // viewport makes "if needed" a no-op. `instant` because a smooth scroll is a
      // shutter falling mid-animation.
      found.scrollIntoView({ block: 'start', behavior: 'instant' })
    },
    { heading, subject },
  )
}

const SHOTS: Shot[] = [
  /**
   * The machines, and the control that asks one to look at its harnesses again.
   *
   * This page had no shot at all, which is how a button could be added to it and
   * reviewed by nobody — a screenshot that does not contain the new control proves only
   * that the suite ran.
   *
   * "Refresh models" sits beside "Add a runner" rather than on Settings, where the model
   * table is read: it acts on machines, and a button on the page that shows the answer
   * would look like it recomputes the answer rather than asking somebody else for it.
   */
  {
    name: 'runners',
    path: '/runners',
  },
  {
    name: 'workers',
    path: '/workers',
    // The filter bar, the per-project sections, and the scope selector holding "all".
  },
  {
    name: 'tray-open',
    path: '/workers',
    act: async (page) => {
      await page.click('.tray-trigger')
      await page.waitForSelector('.tray-panel')
    },
  },
  {
    name: 'tray-all-clear',
    path: '/workers',
    status: ALL_CLEAR,
  },
  {
    name: 'worker-focused',
    path: '/workers?focus=security-review',
    act: async (page) => {
      await page.selectOption('.scope select', 'heirchive-api')
      await page.waitForFunction(() =>
        document.querySelector('.filter-count')?.textContent?.includes('1 of'),
      )
    },
  },
  {
    /**
     * The listing: four sources, each saying what makes it fire as a grid of terms, and a
     * failing one whose 900-character detail is a single line with a disclosure after it.
     *
     * `fullPage` because there are four cards now and the one this change is most about —
     * the failing source — is the third of them.
     */
    name: 'sources',
    path: '/sources',
    fullPage: true,
    act: async (page) => {
      await page.selectOption('.scope select', 'ogun')
      await page.waitForSelector('.conditions')
    },
  },
  {
    /** The same failing source with its disclosure open: the detail, the remedy, the polls. */
    name: 'source-failure-open',
    path: '/sources',
    fullPage: true,
    act: async (page) => {
      await page.selectOption('.scope select', 'ogun')
      await page
        .locator('.card')
        .filter({ hasText: 'linear-escalations' })
        .first()
        .locator('.source-why button')
        .click()
      await page.waitForSelector('.source-panel')
    },
  },
  {
    name: 'source-editing',
    path: '/sources',
    act: async (page) => {
      await page.selectOption('.scope select', 'ogun')
      await editLinear(page)
    },
  },
  {
    /**
     * The editor a github source did not have. Repositories, one label, and the branch
     * prefix with the sentence that says what it is for rather than what it is.
     */
    name: 'source-editing-github',
    path: '/sources',
    fullPage: true,
    act: async (page) => {
      await page.selectOption('.scope select', 'ogun')
      await edit(page, 'pr-feedback')
    },
  },
  {
    /**
     * The reason the whole feature exists, in one picture: the status field offering what
     * the workspace actually calls its columns, grouped by whether they have been started.
     * A `status` typed by hand against a column named something else parses, polls, and
     * admits nothing, forever.
     */
    name: 'source-picking',
    path: '/sources',
    act: async (page) => {
      await page.selectOption('.scope select', 'ogun')
      await editLinear(page)
      // The statuses picker, which is the one narrowed by the teams above it.
      await page.click('.field:has(> .field-label:text-is("Statuses")) input')
      await page.waitForSelector('.picker-list')
    },
  },
  {
    /**
     * The same editor with no credential behind it. Every field still takes a typed
     * value — the state a strict dropdown would have made uneditable.
     */
    name: 'source-no-suggestions',
    path: '/sources',
    linearOptions: 'unreachable',
    act: async (page) => {
      await page.selectOption('.scope select', 'ogun')
      await editLinear(page)
      await page.waitForSelector('.note')
    },
  },
  {
    /**
     * The list this change is about: a chevron per row saying the rows go somewhere, the
     * pull request a run produced readable without opening it, and a run still in flight
     * reading as in flight rather than as a blank outcome.
     */
    name: 'runs',
    path: '/runs',
    now: '2026-10-16T15:00:00.000Z',
    routes: { '/api/runs': RUNS },
  },
  {
    /** The status key open, which is the answer to "what does declined mean". */
    name: 'runs-status-key',
    path: '/runs',
    now: '2026-10-16T15:00:00.000Z',
    routes: { '/api/runs': RUNS },
    act: async (page) => {
      await page.click('.key button')
      await page.waitForSelector('.key-list')
    },
  },
  {
    /**
     * A waiting job, expanded. The old table said "waiting on a dependency" for every
     * row in it; this says which node, what state it is in, and what the job needs.
     */
    name: 'runs-waiting',
    path: '/runs',
    now: '2026-10-16T15:00:00.000Z',
    routes: { '/api/runs': RUNS },
    act: async (page) => {
      await page.click('.chev-button')
      await page.waitForSelector('.panel-row')
    },
  },
  {
    /**
     * The timeline, which is the page: a shell command set as a command rather than
     * labelled `Bash`, each one followed by its collapsed output, and an agent's closing
     * message rendered as the markdown it was written as.
     *
     * `now` because the header renders `when(startedAt)` — "3h ago" is a pixel difference
     * every hour, and this file's stability rule forbids it.
     */
    name: 'run-detail',
    path: '/runs/run-events',
    now: '2026-10-16T15:00:00.000Z',
    routes: { '/api/runs/run-events': RUN_WITH_EVENTS },
    fullPage: true,
  },
  {
    /**
     * What the run was told, which the product could not answer anywhere.
     *
     * A separate shot from `run-detail` rather than a wider crop of it: on a run with a
     * timeline this section is two hundred pixels in the middle of a four-thousand-pixel
     * page, and the claim being made — the worker's line, then the ticket a source
     * appended under it, with the brief's own markers intact and its markup rendered as
     * characters — is unreadable at that scale. This run has no events, so the page is
     * the metadata, the result and the instruction, which is the frame for it.
     *
     * `fullPage` because the panel sits under `Result`, a little below the fold at 800px.
     */
    name: 'run-instructions',
    path: '/runs/run-approved',
    now: '2026-10-16T15:00:00.000Z',
    fullPage: true,
  },
  {
    /**
     * The queue nothing can claim, which is the state §4.3's enqueue brake is about and
     * which no shot here reached — `RUNS`'s one pending row is `claimable`.
     *
     * The banner under the table is the whole point of the picture: these jobs are kept,
     * because the machine may be minutes away, *and* Ogun stops creating more of them once
     * several batches are waiting on the same label. Either sentence alone misleads.
     */
    name: 'runs-unmatched',
    path: '/runs',
    now: '2026-10-16T15:00:00.000Z',
    routes: { '/api/runs': QUEUE_UNMATCHED },
  },
  {
    /**
     * The ledger, which nothing photographed at all — and the row that only exists because
     * a night was *not* enqueued. `withheld` has to read as what it is: not a failure, not
     * a refusal of this worker, and carrying the label and the command in the one place
     * somebody asks what last night actually did.
     */
    name: 'coverage-withheld',
    path: '/coverage',
    now: '2026-10-16T15:00:00.000Z',
    routes: { '/api/coverage': COVERAGE },
    act: async (page) => {
      await page.selectOption('.scope select', 'ogun')
      await page.waitForSelector('table')
    },
  },
  {
    /**
     * The way out of the emission ledger, opened on the row it is about.
     *
     * The card under the sources table is where a reader is told that each of these tickets
     * became a cycle run once and will never be emitted again — which was true of every row
     * and had no remedy anywhere, including for the nine that were spent on nothing. The
     * shot is of the *preview*, because that is the part under review: which worker
     * declined it, what the attempt cost, and which source will look again if the claim is
     * released. A picture of the closed row would only prove a link exists.
     *
     * `fullPage` because the card sits below the ledger table, and the emission fixture
     * carries a row of each kind — one offering the control, one already released — so the
     * frame holds both states.
     */
    name: 'coverage-reconsider',
    path: '/coverage',
    now: '2026-10-16T15:00:00.000Z',
    routes: { '/api/coverage': COVERAGE },
    fullPage: true,
    act: async (page) => {
      await page.selectOption('.scope select', 'ogun')
      await page.waitForSelector('table')
      await page
        .locator('.card')
        .filter({ hasText: 'Tickets that already produced work' })
        .locator('div')
        .filter({ hasText: 'HEI-167' })
        .last()
        .locator('.linklike')
        .click()
      await page.waitForSelector('button:has-text("Release the claim")')
    },
  },
  {
    /**
     * The press, acknowledged in place.
     *
     * Photographed because the thing under review is a sentence that nearly did not
     * survive: the press invalidates the runs query, the row comes back saying the job can
     * no longer be repeated, and an earlier draft therefore erased its own confirmation a
     * moment after showing it. A picture of the row holding "implement is queued again" is
     * the evidence that reads at a glance.
     */
    name: 'runs-rerun',
    path: '/runs',
    now: '2026-10-16T15:00:00.000Z',
    routes: { '/api/runs': RUNS, '/api/runs/run-error/rerun': RERUN_PRESSED },
    act: async (page) => {
      // The list as it is after the press, so the picture shows the settled state rather
      // than the half-second in which the offer and its acknowledgement are both up.
      await reroute(page, '/api/runs', RUNS_AFTER_RERUN)
      await page
        .locator('tr:has(a[href="/runs/run-error"]) .linklike')
        .click()
      await page.waitForFunction(
        () =>
          document
            .querySelector('tr:has(a[href="/runs/run-error"])')
            ?.textContent?.includes('queued again') ?? false,
      )
    },
  },
  {
    /**
     * The reported problem and its answer in one frame: the run that failed before
     * producing anything, the cause it failed for, and a control that repeats *that* job
     * rather than starting a new one. Until this change the page ended at the error.
     */
    name: 'run-rerun',
    path: '/runs/run-failed',
    now: '2026-10-16T15:00:00.000Z',
    routes: { '/api/runs/run-failed': RUN_FAILED },
  },
  {
    /**
     * The line, enforced. A run whose patch is already a pull request offers no control at
     * all and says which pull request a second run would duplicate — rather than a greyed
     * button with the reason hidden in a tooltip, which is where a sentence goes to not be
     * read.
     */
    name: 'run-rerun-refused',
    path: '/runs/run-published',
    now: '2026-10-16T15:00:00.000Z',
    routes: { '/api/runs/run-published': RUN_PUBLISHED },
  },
  {
    /**
     * The refusal that is not about the patch, which is the one thing a picture can check.
     * Beside `run-rerun` this is a note rather than an error, the sentence says nothing
     * judged the work rather than that the gate rejected it, and the control underneath is
     * the whole repair instead of a question about a cause.
     */
    name: 'run-unproved',
    path: '/runs/run-unproved-detail',
    now: '2026-10-16T15:00:00.000Z',
    routes: { '/api/runs/run-unproved-detail': RUN_UNPROVED },
  },
  {
    /**
     * The other reader of a source's conditions, expanded.
     *
     * Coverage renders them as one line inside a sentence, from the same pairs the cards
     * lay out as a grid — so this shot is where the two are checked against each other.
     * The poll history under it is the same component the Sources disclosure opens.
     */
    name: 'coverage-source',
    path: '/coverage',
    fullPage: true,
    act: async (page) => {
      await page.selectOption('.scope select', 'ogun')
      await page.locator('tr:has-text("linear-escalations")').first().click()
      await page.waitForSelector('table table')
    },
  },
  {
    /**
     * The gate, on the cards, which was visible nowhere at all before this change.
     *
     * `fullPage` because the modifier is the third row and it is the one the picture is
     * about: three lenses it cannot remove, plus the `review` lens it asked for. The
     * observer above it shows the other half — a default struck through, because it
     * switched one off rather than because the build lost it.
     */
    name: 'worker-gates',
    path: '/workers',
    fullPage: true,
    act: async (page) => {
      await page.selectOption('.scope select', 'ogun')
      await page.waitForSelector('.gate-line')
    },
  },
  {
    /**
     * The editor on a modifier, which is where both halves of this change meet: a model
     * named as a model rather than as a role, and the gate with its mandatory lenses shown
     * beside the editable ones.
     *
     * The reviewer field is the part worth looking at, and the fixture turned out to be
     * the trap rather than the happy path: the field is blank, so the reviewer is claude's
     * default `opus`, and this worker is pinned to `claude-opus-5` — one family, one of
     * them an alias, which the harness probably serves as a single model grading its own
     * patch. So the shot is of the amber *probable* sentence, naming both halves and
     * saying the alias is resolved on the machine that runs the harness rather than here.
     * Red would be the wrong colour for an inference and is reserved for two names that
     * are literally the same.
     */
    name: 'worker-editing-gate',
    path: '/workers',
    fullPage: true,
    act: async (page) => {
      await page.selectOption('.scope select', 'ogun')
      // The skill index the form reads, widened for this shot alone — see SKILLS_FOR_FORM.
      await reroute(page, '/api/skills', SKILLS_FOR_FORM)
      await page
        .locator('.card')
        .filter({ hasText: 'implement' })
        .first()
        .getByRole('button', { name: 'Edit' })
        .click()
      await page.waitForSelector('.gate-lenses')
    },
  },
  {
    /**
     * What `model: worker` actually runs on, on the page that already answers "what can
     * this machine do".
     *
     * Photographed because the claim the table makes is one a reader has to check against
     * the words beside it: these are *this host's* pins, and the variable names are the
     * answer to the next question. A table of four model ids with no attribution would be
     * worse than none.
     */
    name: 'settings-model-router',
    path: '/settings',
    act: async (page) => {
      /**
       * Scrolled to rather than photographed whole. Settings is 3400px tall, so a
       * `fullPage` shot of it is a band of four rows in the middle of a page about
       * credentials — which is a picture nobody can read at review width. The viewport is
       * the frame, and this puts the subject in it.
       */
      await page.waitForSelector('.card table')
      // `scrollIntoView`, not `scrollIntoViewIfNeeded`: the heading starts one pixel inside
      // the viewport, so "if needed" is a no-op and the shot is of the page's top.
      // `instant` because a smooth scroll is a shutter that falls mid-animation.
      // "Default models" since the roles were removed. It read 'Model router' until this
      // shot was looked at beside the page: an `h2` that matches nothing makes
      // `scrollIntoView` a no-op on `undefined`, so the shot silently became a picture of
      // the top of Settings — a scroll target that goes stale fails by photographing the
      // wrong thing rather than by throwing.
      await scrollToHeading(
        page,
        'Default models',
        'the table, rather than the top of Settings',
      )
    },
  },
  {
    name: 'skills-scoped',
    path: '/skills',
    act: async (page) => {
      await page.selectOption('.scope select', 'ogun')
      await page.waitForFunction(
        () => document.querySelectorAll('a[href^="/skills/"]').length === 1,
      )
    },
  },
  /**
   * Settings, which is where this change lives and which nothing photographed.
   *
   * Every other shot in this file is of a page that reads a list. Settings writes
   * credentials, so its fixtures are the one place here where a careless value would be a
   * real one — hence an app id and an installation id that are obviously not, and no
   * private key anywhere in this file.
   */
  {
    name: 'settings-applications',
    path: '/settings',
    act: async (page) => {
      /**
       * The control exists and is live. Asserted before the shot rather than left to the
       * eye, because "an application can take another project" is the claim the picture
       * is making, and a disabled button photographs the same as an enabled one at this
       * size.
       */
      const link = page.locator('.link-project button:not([disabled])')
      await link.first().waitFor({ timeout: 5_000 })

      /**
       * And the removal, with its confirmation open — because the button alone is the
       * uninteresting half. What a reviewer has to check is that the two rows are offered
       * *different* exits: the orphan says what goes and that nothing holds a token from
       * it, and the one with a user is told which act removes it instead of being given a
       * button the server would refuse. Pressed here rather than left to the eye for the
       * reason above: an unpressed row photographs as a page with no answer on it.
       */
      await page
        .locator('table:has(th:text-is("Application")) tbody tr')
        .filter({ hasText: 'legacy-bot' })
        .first()
        .getByRole('button', { name: 'Remove' })
        .click()
    },
    routes: {
      '/api/oauth/applications': APPLICATIONS_WITH_AN_ORPHAN,
    },
    fullPage: true,
  },
  /**
   * What a disconnect says afterwards, which is the sentence this change exists for.
   *
   * The row it was about is gone by then, and for a shared application the credential it
   * authenticated with is *not* — so a page that showed only the empty table said "that is
   * removed" about a client id and secret still on the disk serving another project. The
   * fixture answers with the awkward case on purpose: a revoke Linear did not confirm, an
   * API key that did go, and an application kept for `ogun`. A shot of the happy path would
   * photograph a sentence nobody needs to read.
   *
   * The row is still in the frame, which it would not be against a real server: the refetch
   * the disconnect triggers is answered by the same fixture. The sentence under it is the
   * subject either way, and it is the half that has to survive the row going.
   */
  {
    name: 'settings-disconnected',
    path: '/settings',
    routes: { '/api/oauth/linear': LINEAR_CONNECTED },
    act: async (page) => {
      // Registered inside `act`, so it is added after the harness's handler and therefore
      // matched first; the harness has no body for a DELETE and would answer 404.
      await page.route('**/api/oauth/linear/*', async (route) => {
        if (route.request().method() !== 'DELETE') return route.fallback()
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            removed: true,
            revoked: false,
            apiKeyRemoved: true,
            applicationForgotten: false,
            applicationSharedWith: ['ogun'],
          }),
        })
      })

      const card = page.locator('.card').filter({ hasText: 'Redirect callback URL' }).first()
      const row = card.locator('tbody tr').filter({ hasText: 'heirchive-api' }).first()
      await row.getByRole('button', { name: 'Disconnect' }).click()
      await row.getByRole('button', { name: 'Disconnect' }).click()
      // The subject of the shot, waited for rather than assumed: a shutter that falls
      // before the answer lands photographs the page that was already there.
      await card.getByText(/The application is kept/).waitFor({ timeout: 5_000 })
      await scrollToHeading(page, 'Linear', 'the card this shot is about')
    },
  },
  /**
   * The GitHub App form, open.
   *
   * This is the surface the change adds and the one that was reported broken: the Connect
   * button never enabled, because the project select rendered its first option while its
   * state still held the empty string it was initialised with. A shot of the form with a
   * project chosen and the button live is the evidence that reads at a glance.
   */
  {
    name: 'settings-github-app',
    path: '/settings',
    routes: {
      '/api/oauth/github': {
        connections: [],
        registerUrl: 'https://github.com/settings/apps/new',
      },
    },
    act: async (page) => {
      // The fields carry no `name`; they are found by their label, as a person finds them.
      const field = (label: string) =>
        page.locator('label').filter({ hasText: label }).locator('input')
      await field('App ID').fill('000000')
      await field('Installation ID').fill('00000000')
      await page
        .locator('textarea')
        .first()
        .fill('-----BEGIN RSA PRIVATE KEY-----\n…\n-----END RSA PRIVATE KEY-----')

      /**
       * Wait for Connect to become live, which is the whole subject of the shot.
       *
       * It never did: `useState(projects[0] ?? '')` froze at `''` before the projects
       * query resolved, and a `<select value="">` displays its first option — so the page
       * showed a project chosen, and `ready` disagreed. Asserting the button is enabled
       * before photographing it means this shot fails rather than quietly recording the
       * bug coming back.
       */
      await page
        .locator('button:has-text("Connect"):not([disabled])')
        .last()
        .waitFor({ timeout: 5_000 })
    },
  },
  {
    name: 'sidebar-wide',
    path: '/skills',
    act: async (page) => {
      const handle = (await (await page.waitForSelector('.resizer')).boundingBox())!
      await page.mouse.move(handle.x + handle.width / 2, 400)
      await page.mouse.down()
      await page.mouse.move(380, 400, { steps: 10 })
      await page.mouse.up()
    },
  },
]

export async function capture(): Promise<string[]> {
  await mkdir(DIR, { recursive: true })
  const written: string[] = []

  for (const shot of SHOTS) {
    const h = await open(shot.path, {
      ...(shot.status ? { '/api/system/status': shot.status } : {}),
      ...(shot.linearOptions === 'unreachable'
        ? { '/api/linear-options': LINEAR_OPTIONS_UNREACHABLE }
        : {}),
      ...(shot.routes ?? {}),
    }, shot.now)
    try {
      // No animation, no blinking caret: both are pixels that differ by when the shutter
      // happened to fall rather than by anything anyone changed.
      await h.page.emulateMedia({ reducedMotion: 'reduce' })
      await h.page.addStyleTag({
        content: '*,*::before,*::after{transition:none!important;animation:none!important}',
      })
      await shot.act?.(h.page)
      // Again after acting: selecting a project refetches, and the shutter must not fall
      // between the request and what it renders.
      await settle(h.page)
      const file = `${DIR}${shot.name}.png`
      await h.page.screenshot({
        path: file,
        ...(shot.fullPage ? { fullPage: true } : {}),
        ...(shot.clip ? { clip: shot.clip } : {}),
        caret: 'hide',
        animations: 'disabled',
      })
      written.push(file)
    } finally {
      await h.stop()
    }
  }

  await writeFile(
    `${DIR}README.md`,
    [
      '# Screenshots',
      '',
      'Regenerated by `pnpm test:e2e` — do not edit by hand.',
      '',
      'Not committed — `.gitignore` holds this directory. `pnpm screenshots` publishes',
      'them to the orphan `screenshots` branch and prints markdown to paste into a pull',
      'request; linking `blob/screenshots/<file>.png?raw=1` renders inline even on a',
      'private repo, because that form is not camo-proxied.',
      '',
      'Nothing fails when these change; they are a review aid, not an assertion. Font',
      'rendering is a property of the machine, so bytes produced on another distribution',
      'will differ for an identical UI.',
      '',
      ...SHOTS.map((s) => `- \`${s.name}.png\` — \`${s.path}\``),
      '',
    ].join('\n'),
  )

  return written
}

// `node e2e/screenshots.ts` regenerates them without running the assertions.
if (process.argv[1]?.endsWith('screenshots.ts')) {
  const files = await capture()
  console.log(`${files.length} screenshots written to docs/screenshots/`)
}
