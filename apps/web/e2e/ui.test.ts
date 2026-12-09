import { strict as assert } from 'node:assert'
import { after, before, describe, test } from 'node:test'
import type { Page } from 'playwright'
import { open, reroute, settle, type Harness } from './harness.ts'
import {
  ALL_CLEAR,
  APPLICATIONS_WITH_AN_ORPHAN,
  LINEAR_CONNECTED,
  RECONSIDER_REFUSED,
  RERUN_PRESSED,
  RUN_FAILED,
  RUN_PUBLISHED,
  RUN_WITH_EVENTS,
  RUNS,
  RUNS_AFTER_RERUN,
  SYSTEM,
} from './fixtures.ts'

/**
 * The tray is a toggle, and these tests share one browser for speed — so a test that
 * inherits an open panel closes it instead of opening it, and fails on a timeout that
 * looks like the panel is broken. Each test states the condition it needs.
 */
const ensureClosed = async (page: Page): Promise<void> => {
  if ((await page.locator('.tray-panel').count()) > 0) {
    await page.keyboard.press('Escape')
    await page.waitForSelector('.tray-panel', { state: 'detached' })
  }
}

/**
 * The three things the server-rendered tests cannot reach.
 *
 * `render.test.tsx` calls `renderToString`, so it only ever sees a first paint: a panel
 * that has not been opened, a handle nobody dragged, a link nobody clicked. Every bug in
 * this file's subject matter lives *after* one of those interactions — which is why the
 * notification-scope bug shipped with tests passing.
 */

describe('the notifications tray', () => {
  let h: Harness
  before(async () => (h = await open()))
  after(async () => h.stop())

  test('opens to show the detail the collapsed line withholds', async () => {
    const { page } = h
    await assert.doesNotReject(page.waitForSelector('.tray-trigger.lit'))
    assert.equal(await page.locator('.tray-panel').count(), 0, 'closed to begin with')

    // The sentence is the thing the sidebar could not hold; it must be in the panel.
    await page.click('.tray-trigger')
    await page.waitForSelector('.tray-panel')
    const panel = await page.textContent('.tray-panel')
    assert.match(panel ?? '', /consecutive failures/)
    assert.match(panel ?? '', /config\.yaml has changed/)

    // Two problems, two tones: one stops work, one means it is running the old definition.
    assert.equal(await page.locator('.tray-item.stopped').count(), 1)
    assert.equal(await page.locator('.tray-item.stale').count(), 1)
  })

  /**
   * The collapsed line has to *fit*. It read "2 proble…" before the severity count moved
   * onto the dot, which is the one failure a server-rendered test can never see: the
   * markup was correct and the pixels were not.
   */
  test('the collapsed line is not truncated at the default width', async () => {
    const { page } = h
    await ensureClosed(page)
    const label = await page.waitForSelector('.tray-label')
    const { clipped, text } = await label.evaluate((el) => ({
      clipped: el.scrollWidth > el.clientWidth + 1,
      text: el.textContent ?? '',
    }))
    assert.equal(text, '2 problems')
    assert.ok(!clipped, `"${text}" is being cut off`)
    // Severity is on the dot instead, so it costs no width.
    assert.equal(await page.locator('.tray-trigger.stopped').count(), 1)
  })

  test('closes on escape, and on a click outside it', async () => {
    const { page } = h
    await ensureClosed(page)

    await page.click('.tray-trigger')
    await page.waitForSelector('.tray-panel')
    await page.keyboard.press('Escape')
    await page.waitForSelector('.tray-panel', { state: 'detached' })

    await page.click('.tray-trigger')
    await page.waitForSelector('.tray-panel')
    await page.mouse.click(900, 400)
    await page.waitForSelector('.tray-panel', { state: 'detached' })
  })

  test('the panel is wider than the sidebar it used to be crammed into', async () => {
    const { page } = h
    await ensureClosed(page)
    await page.click('.tray-trigger')
    const panel = await page.waitForSelector('.tray-panel')
    const sidebar = await page.waitForSelector('.sidebar')
    const p = (await panel.boundingBox())!
    const s = (await sidebar.boundingBox())!
    // The whole reason this stopped being a rail: an explanatory sentence does not belong
    // in the narrowest column on screen.
    assert.ok(p.width > s.width, `panel ${p.width} should exceed sidebar ${s.width}`)
  })
})

describe('a tray with nothing to report', () => {
  let h: Harness
  before(async () => (h = await open('/', { '/api/system/status': ALL_CLEAR })))
  after(async () => h.stop())

  test('is present but unlit, and does not open', async () => {
    const { page } = h
    assert.match((await page.textContent('.tray-trigger')) ?? '', /All clear/)
    assert.equal(await page.locator('.tray-trigger.lit').count(), 0)
    assert.ok(await page.isDisabled('.tray-trigger'), 'nothing to open')
  })
})

/**
 * The bug that shipped green. A notification about a project you are not scoped to sent
 * you to a page that then filtered out the very thing you clicked.
 */
describe('following a notification about another project', () => {
  let h: Harness
  before(async () => (h = await open()))
  after(async () => h.stop())

  test('takes the scope with it, and puts the worker in front of you', async () => {
    const { page } = h

    // Standing in `ogun`; the halted worker is in `heirchive-api`.
    await page.selectOption('.scope select', 'ogun')
    await ensureClosed(page)
    await page.click('.tray-trigger')
    await page.click('.tray-item.stopped')

    await page.waitForURL(/\/workers\?focus=security-review/)
    assert.equal(await page.inputValue('.scope select'), 'heirchive-api', 'the scope moved')

    /**
     * Scoped to the worker list, and waited for.
     *
     * This was `waitForSelector('text=security-review')`, which passed against the tray
     * panel's own entry — the page could have rendered nothing at all and the assertion
     * would still have held. A screenshot is what caught it.
     */
    await page.waitForFunction(
      () => document.querySelector('.filter-count')?.textContent?.includes('1 of'),
    )
    const listed = await page.locator('.main .card strong').allTextContents()
    assert.deepEqual(listed, ['security-review'], 'the worker asked for, and only it')
    assert.equal(await page.locator('.chip').count(), 1, 'the focus is shown as a chip')
    assert.equal(
      await page.locator('.search input').count(),
      0,
      'the controls it overrides are hidden rather than left looking usable',
    )
  })

  test('clearing the chip returns the rest of that project', async () => {
    const { page } = h
    await page.click('.chip button')
    await page.waitForSelector('.search input')
    await page.waitForSelector('text=plan-a-ticket')
    assert.ok(!page.url().includes('focus='), 'and the url no longer carries it')
  })
})

describe('the project scope', () => {
  let h: Harness
  before(async () => (h = await open('/skills')))
  after(async () => h.stop())

  test('collapses a built-in listed once per project', async () => {
    const { page } = h
    await page.selectOption('.scope select', 'all')
    await page.waitForFunction(() => document.querySelectorAll('a[href^="/skills/"]').length === 2)

    await page.selectOption('.scope select', 'ogun')
    await page.waitForFunction(() => document.querySelectorAll('a[href^="/skills/"]').length === 1)
    // Asked of the content region, not the page: the scope selector lists every project
    // by name, so `body` contains "heirchive-api" whatever is being shown.
    assert.ok(!(await page.textContent('.main'))?.includes('heirchive-api'))
  })

  test('survives a reload, because it is a scope and not a page filter', async () => {
    const { page } = h
    await page.selectOption('.scope select', 'heirchive-api')
    await page.reload()
    await page.waitForSelector('.scope select')
    assert.equal(await page.inputValue('.scope select'), 'heirchive-api')
  })
})

describe('the sidebar', () => {
  let h: Harness
  before(async () => (h = await open()))
  after(async () => h.stop())

  const width = async (): Promise<number> =>
    (await (await h.page.waitForSelector('.sidebar')).boundingBox())!.width

  test('drags to a new width and keeps it across a reload', async () => {
    const { page } = h
    const before = await width()

    const handle = (await (await page.waitForSelector('.resizer')).boundingBox())!
    await page.mouse.move(handle.x + handle.width / 2, 400)
    await page.mouse.down()
    await page.mouse.move(360, 400, { steps: 12 })
    await page.mouse.up()

    const after = await width()
    assert.ok(after > before + 100, `expected a wider sidebar, got ${before} → ${after}`)

    await page.reload()
    await page.waitForSelector('.scope select')
    assert.ok(Math.abs((await width()) - after) < 2, 'the width is remembered')
  })

  test('refuses to drag past its limits', async () => {
    const { page } = h
    const handle = (await (await page.waitForSelector('.resizer')).boundingBox())!
    await page.mouse.move(handle.x + handle.width / 2, 400)
    await page.mouse.down()
    // Far past the maximum, then far past the minimum: a sidebar that can be dragged to
    // nothing is one you cannot get back.
    await page.mouse.move(1200, 400, { steps: 10 })
    assert.ok((await width()) <= 480)
    await page.mouse.move(10, 400, { steps: 10 })
    assert.ok((await width()) >= 170)
    await page.mouse.up()
  })

  test('double-clicking the handle restores the default', async () => {
    const { page } = h
    await page.dblclick('.resizer')
    assert.ok(Math.abs((await width()) - 200) < 2, 'back to 200')
  })
})

/**
 * The Runs list, which is almost entirely interaction.
 *
 * Every item here is a thing `renderToString` cannot reach: a row that navigates, a row
 * that opens in place, a disclosure that is reachable from the keyboard, and the two ways
 * a row-wide click handler breaks a table that was working — swallowing a nested link and
 * eating a text selection. The markup for all of it is correct in the server-rendered
 * tests and none of those four is asserted by them.
 */
describe('the runs list', () => {
  let h: Harness
  before(async () => (h = await open('/runs', { '/api/runs': RUNS })))
  after(async () => h.stop())

  /** Back to the list between tests, since half of these navigate away from it. */
  const onList = async (page: Page): Promise<void> => {
    if (!page.url().endsWith('/runs')) {
      await page.goto(`${h.url}/runs`)
      await page.waitForSelector('table')
      await settle(page)
    }
  }

  /**
   * The complaint: "if you click the timestamp 3h ago you get to the details page. that's
   * not good ui." So a click on the worker's name — the middle of the row, nowhere near
   * the link — has to arrive at the same place.
   */
  test('a click anywhere in a run row opens that run', async () => {
    const { page } = h
    await onList(page)
    await page.click('tr:has(a[href="/runs/run-approved"]) td:nth-child(3)')
    await page.waitForURL(/\/runs\/run-approved$/)
    // And the page it reached is a real one, not a row id handed to a route that 404s.
    // `settle` first: the url changes before React has swapped the page, so asserting on
    // the heading immediately reads the list's own `<h1>` and passes for the wrong reason.
    await settle(page)
    assert.match((await page.textContent('h1')) ?? '', /adversarial-review/)
  })

  /**
   * The affordance, which is the other half of the complaint — "or we should add some
   * icon that makes it clear there is something to click". A hover tint is invisible
   * until the cursor is already on the row, so the chevron is what has to be there before
   * anybody moves the mouse.
   */
  test('every run row shows that it goes somewhere before it is hovered', async () => {
    const { page } = h
    await onList(page)
    const rows = await page.locator('tbody tr.rowlink').count()
    assert.equal(await page.locator('tbody .chev').count(), rows, 'one chevron per row')
    assert.ok(rows >= 4, `expected the fixture's rows, got ${rows}`)
  })

  /**
   * The guard that makes a row-wide click handler safe to add to a table people read.
   *
   * Dragging across a cell to copy a commit sha ends in a `click` on the row. Without the
   * selection check in `useRowNav` that click navigates, the page unmounts and the
   * selection goes with it — so the one thing a dense table of shas and branch names is
   * for stops working the moment the rows become clickable.
   */
  test('selecting text in a row copies it rather than navigating away', async () => {
    const { page } = h
    await onList(page)
    // The finished table specifically, by the link only its rows carry — `tr.rowlink`
    // also matches the waiting rows above it, whose third cell holds a different name.
    const cell = (await page
      .locator('tr:has(a[href^="/runs/"]) td:nth-child(3)')
      .first()
      .boundingBox())!
    // `cell.y + 10` rather than the middle of the cell: cells are top-aligned and a row
    // whose result column wrapped is twice as tall as its text, so a drag through the
    // vertical centre selects nothing and the test passes without testing anything.
    await page.mouse.move(cell.x + 2, cell.y + 10)
    await page.mouse.down()
    await page.mouse.move(cell.x + cell.width - 2, cell.y + 10, { steps: 8 })
    await page.mouse.up()

    assert.ok(page.url().endsWith('/runs'), `navigated away to ${page.url()}`)
    const selected = await page.evaluate(() => window.getSelection()?.toString() ?? '')
    assert.match(selected, /adversarial/, 'the selection survived the click that ended it')
  })

  /**
   * The gesture the selection guard cannot catch, and the reason the `.mono` cells are
   * not part of the click target.
   *
   * A double-click's first click arrives before the browser has selected the word under
   * it, so it is indistinguishable from a plain click — the row would navigate out from
   * under somebody copying a commit sha, which is what the sha column is for.
   */
  test('double-clicking a value meant for copying selects it rather than navigating', async () => {
    const { page } = h
    await onList(page)
    // Positioned near the top of the cell for the same reason the drag above is: cells
    // are top-aligned, so the element's centre can be below its own text.
    /**
     * The ticket identifier, which is what this column holds now.
     *
     * It was the base sha until that column was removed — it showed the commit the
     * workspace was *checked out at*, so every run of a day carried the same value and
     * the column said nothing. The guard under test is unchanged: a `.mono` cell exists
     * to be copied, so a double-click on one must select rather than navigate. Picking
     * the row that *has* a ticket, because the one without renders a dash and selecting
     * a dash would pass this test while proving nothing.
     */
    await page
      .locator('tr:has(a[href^="/runs/"]) td.mono:has(a.extlink)')
      .first()
      .dblclick({ position: { x: 12, y: 8 } })

    assert.ok(page.url().endsWith('/runs'), `navigated away to ${page.url()}`)
    const selected = await page.evaluate(() => window.getSelection()?.toString() ?? '')
    /**
     * `HEI` rather than `HEI-167`: a double-click selects a *word*, and a hyphen is a word
     * boundary in every browser. What is under test is that something was selected and
     * the page did not navigate — asserting the whole identifier would be asserting a
     * text-segmentation rule this code does not own.
     */
    assert.match(selected, /^HEI/, `expected part of a ticket identifier, selected "${selected}"`)
  })

  /**
   * The other guard. The pull request is an `<a>` inside a row that is itself a click
   * target, and without the `closest('a')` check the row handler wins — so the one link
   * on the page that leaves the app navigates to the run page instead, which looks like a
   * broken link rather than like a bug in a row handler.
   */
  test('the pull request link in a row is not swallowed by the row', async () => {
    const { page } = h
    await onList(page)
    /**
     * Three of them now — the published one, and the drafts the two refused runs left
     * behind — which is why this picks the row rather than "the one link on the page".
     */
    assert.equal(await page.locator('a[href^="https://github.com"]').count(), 3)
    const pr = page
      .locator('tr:has(a[href="/runs/run-dispatched"])')
      .locator('a[href^="https://github.com"]')
    assert.equal(await pr.count(), 1)
    assert.equal(await pr.textContent(), '#412', 'the number, not a url filling the column')
    assert.equal(await pr.getAttribute('target'), '_blank')

    // Clicked with the new tab suppressed, so what is asserted is that *this* page did
    // not move — which is exactly what the row handler would have done.
    await pr.evaluate((el) => el.removeAttribute('target'))
    await page.evaluate(() => {
      document.addEventListener('click', (e) => e.preventDefault(), { capture: true, once: true })
    })
    await pr.click()
    assert.ok(page.url().endsWith('/runs'), `the row handler hijacked the link: ${page.url()}`)
  })

  /**
   * A pending job has no run, so there is no `/runs/:id` for it and inventing one would
   * be worse than the bare pill it replaces. It opens in place instead, and the panel has
   * to carry the things the row cannot: the cycle, the dependency, and its state.
   */
  test('a waiting row opens in place instead of navigating to a run that does not exist', async () => {
    const { page } = h
    await onList(page)
    const row = page.locator('tr:has(.chev-button)')
    await row.locator('td:nth-child(3)').click()

    await page.waitForSelector('.panel-row')
    const panel = (await page.textContent('.panel-row')) ?? ''
    assert.match(panel, /ticket/, 'the cycle it is a node of')
    assert.match(panel, /plan/, 'the dependency, by node key')
    assert.match(panel, /skipped/, 'and what became of it')
    assert.ok(page.url().endsWith('/runs'), 'nothing navigated')

    // And it closes again, so the row is a disclosure rather than a one-way door.
    await row.locator('td:nth-child(3)').click()
    await page.waitForSelector('.panel-row', { state: 'detached' })
  })

  /** The disclosure is a real button, so it works without a mouse. */
  test('the waiting row disclosure is reachable from the keyboard', async () => {
    const { page } = h
    await onList(page)
    await page.locator('.chev-button').focus()
    assert.equal(await page.locator('.chev-button').getAttribute('aria-expanded'), 'false')
    await page.keyboard.press('Enter')
    await page.waitForSelector('.panel-row')
    assert.equal(await page.locator('.chev-button').getAttribute('aria-expanded'), 'true')
    await page.keyboard.press('Enter')
    await page.waitForSelector('.panel-row', { state: 'detached' })
  })

  /**
   * The key. Closed by default — twelve definitions above the table is in the way on
   * every visit after the first — and the definitions in it are the ones `outcomes.ts`
   * documents, including the distinction that file exists for.
   */
  test('the status key explains the words in the rows, on request', async () => {
    const { page } = h
    await onList(page)
    assert.equal(await page.locator('.key-list').count(), 0, 'closed to begin with')

    await page.click('.key button')
    await page.waitForSelector('.key-list')
    const key = (await page.textContent('.key-list')) ?? ''
    // The five that are deliberately not interchangeable, each in its own words.
    assert.match(key, /its answer was no/, 'declined is a result, not a failure')
    assert.match(key, /harness or the agent failed/, 'error is somebody going to fix it')
    assert.match(key, /verify gate rejected its output/, 'changes-requested is the gate')
    assert.match(key, /marked ready for review/, 'dispatched is a pull request handed over')
    // The pair this key most has to separate: a verdict on the work, and no verdict at
    // all. They are both red-ish words for a blocked run, and only one of them is about
    // the patch.
    assert.match(
      key,
      /could not reach a verdict on it/,
      'unproved is the gate not answering, not the work being wrong',
    )

    // Only the words on the page. A key listing outcomes no row has is padding between a
    // reader and the one definition they came for — and `skipped` is the clearest case,
    // since admission refuses before a run exists, so no row here can carry it.
    assert.ok(!key.includes('Admission refused the job'), 'nothing on this page was skipped')
  })

  /** An active run has to read as active in a list of fifty finished ones. */
  test('a run in flight is the row that is moving', async () => {
    const { page } = h
    await onList(page)
    const live = page.locator('tbody tr:has(.live)')
    assert.equal(await live.count(), 1)
    assert.match((await live.textContent()) ?? '', /nothing recorded yet/)
    // The pulse is a real animation rather than a static dot, which is the entire point.
    const name = await page.locator('tbody .live').first().evaluate(
      (el) => getComputedStyle(el, '::before').animationName,
    )
    assert.equal(name, 'pulse')
  })

  /**
   * The control, where the word `failed` is — and *only* where the server offered it.
   *
   * The negative half is the one worth a browser test. The published row is `dispatched`
   * with a pull request in its own Produced cell, so a page deriving the rule from the row
   * in front of it would have everything it needed to get this wrong in the one direction
   * that opens a second pull request.
   */
  test('a failed row offers to run it again; a published one does not', async () => {
    const { page } = h
    await onList(page)
    const again = page.locator('tbody .linklike')
    assert.equal(
      await again.count(),
      3,
      'the crash, the gate rejection and the gate that never answered, and nothing else',
    )

    const failed = page.locator('tr:has(a[href="/runs/run-error"])')
    assert.match((await failed.textContent()) ?? '', /failed · run again/)

    /**
     * The row that most needs the control, because for this one pressing it *is* the
     * repair: a reviewer that lost its connection is repaired by asking again, where a red
     * suite is repaired by somebody reading code first.
     */
    const unproved = page.locator('tr:has(a[href="/runs/run-unproved"])')
    assert.match((await unproved.textContent()) ?? '', /nothing judged it · run again/)

    /**
     * And both refused rows carry the draft they left behind, which is the thing this
     * column could not say before: a modifier's pull request is opened as soon as the
     * suite is green, so "rejected by the gate" with nothing beside it read as "nothing
     * happened" on a run that had pushed a branch and collected a complaint.
     */
    const rejected = page.locator('tr:has(a[href="/runs/run-rejected"])')
    assert.match((await rejected.textContent()) ?? '', /#414 draft · rejected by the gate/)
    assert.equal(
      await rejected.locator('a[href="https://github.com/Heirchive/heirchive-api/pull/414"]').count(),
      1,
      'the draft is a link, since going to look at it is the whole point',
    )
    assert.match((await unproved.textContent()) ?? '', /#415 draft/)

    const publishedRow = page.locator('tr:has(a[href="/runs/run-dispatched"])')
    assert.equal(
      await publishedRow.locator('.linklike').count(),
      0,
      'a second run of a published job would open a second pull request',
    )
    const inflight = page.locator('tbody tr:has(.live)')
    assert.equal(await inflight.locator('.linklike').count(), 0, 'it has not finished')
  })

  /**
   * The press, and the acknowledgement surviving the refetch it causes.
   *
   * That is the bug this test exists for: a successful press invalidates the runs query,
   * the row comes back saying the job can no longer be repeated — correctly, it is queued
   * — and a control rendered on availability alone therefore erases its own confirmation
   * half a second later. A press that appears to do nothing is worse than no button.
   */
  test('pressing run again says what it queued, and the row stops offering', async () => {
    const h2 = await open('/runs', {
      '/api/runs': RUNS,
      '/api/runs/run-error/rerun': RERUN_PRESSED,
    })
    try {
      const { page } = h2
      // What the server says once the job is queued again. Without this the refetch the
      // press triggers returns the list unchanged and the test proves nothing.
      await reroute(page, '/api/runs', RUNS_AFTER_RERUN)
      const row = page.locator('tr:has(a[href="/runs/run-error"])')
      await row.locator('.linklike').click()
      await page.waitForFunction(
        () =>
          document
            .querySelector('tr:has(a[href="/runs/run-error"])')
            ?.textContent?.includes('queued again') ?? false,
      )
      await settle(page)

      const text = (await row.textContent()) ?? ''
      assert.match(text, /implement is queued again/)
      assert.match(text, /review runs after it/, 'what else the retry unblocks')
      assert.match(text, /no runner advertises docker/, '"queued" alone would be a half-truth')
      assert.equal(
        await row.locator('.linklike').count(),
        0,
        'the offer goes once the job is queued — pressing twice is the in-flight refusal',
      )
      assert.ok(
        text.includes('queued again'),
        'and the confirmation outlives the refetch that took the offer away',
      )
    } finally {
      await h2.stop()
    }
  })
})

/**
 * The run page's own half: the control in the header, the sentence that says what pressing
 * it repeats, and the refusal where the line is drawn.
 */
describe('running a failed job again from its page', () => {
  test('the page offers it, and says it is the same job rather than a new one', async () => {
    const h = await open('/runs/run-failed', { '/api/runs/run-failed': RUN_FAILED })
    try {
      const { page } = h
      // The cause, as reported — the sentence the operator reads before deciding.
      assert.match(
        (await page.textContent('.card')) ?? '',
        /is not present/,
      )
      const button = page.locator('button:has-text("Run again")')
      assert.equal(await button.count(), 1)
      assert.equal(await button.isEnabled(), true)

      // And what it will do, which is the part a reader cannot guess: the same cycle run,
      // the same ticket, and nothing emitted twice.
      const body = (await page.textContent('body')) ?? ''
      assert.match(body, /same cycle run, same prompt, same ticket/)
      assert.match(body, /Nothing is emitted a second time/)
      assert.equal(
        await page.locator('text=Cannot be run again').count(),
        0,
        'the refusal and the offer must never be on the page together',
      )
    } finally {
      await h.stop()
    }
  })

  test('a published run says why it cannot be, rather than greying a control', async () => {
    const h = await open('/runs/run-published', { '/api/runs/run-published': RUN_PUBLISHED })
    try {
      const { page } = h
      assert.equal(
        await page.locator('button:has-text("Run again")').count(),
        0,
        'no control at all, enabled or otherwise',
      )
      const body = (await page.textContent('body')) ?? ''
      assert.match(body, /Cannot be run again/)
      assert.match(body, /pull\/412/, 'and which pull request it would duplicate')
      assert.match(body, /revision source/, 'with the thing to do instead')
    } finally {
      await h.stop()
    }
  })
})

/**
 * What a run was told, which the product could not answer at all.
 *
 * The worker's `Prompt` field is blank on every worker a source feeds, so the instruction
 * for a given run existed only on the job row — and the owner of a working ticket pipeline
 * concluded the worker was running with no context. These three tests are the three claims
 * the panel makes: both layers are there, the brief is characters rather than markup, and
 * the page admits which part of the real prompt it does not have.
 */
describe('what a run was told', () => {
  let h: Harness
  before(async () => (h = await open('/runs/run-approved')))
  after(async () => h.stop())

  test("both layers: the worker's own line, and the brief appended under it", async () => {
    const { page } = h
    const text = (await page.textContent('.prompt-text')) ?? ''
    assert.match(text, /look for isolation bugs/, "the layer configured on the worker")
    assert.match(text, /BEGIN TICKET/, 'and the one that arrives with the job')
    assert.match(text, /Seats are double-counted/, 'including what the ticket actually says')
    // The brief names the same ticket the header does. A page showing two is worse than
    // one showing neither.
    assert.match(text, /HEI-167/)
    assert.match((await page.textContent('.card')) ?? '', /HEI-167/)
  })

  test("a brief is rendered as text — it is somebody else's writing", async () => {
    const block = h.page.locator('.prompt-text')
    assert.equal(
      await block.locator('*').count(),
      0,
      'one text node and no elements: nothing in a ticket body can become markup',
    )
    assert.match(
      (await block.textContent()) ?? '',
      /<b onclick="fixSeats\(\)">/,
      'the markup in the ticket is shown as the characters it is',
    )
  })

  /**
   * The panel's honesty, which is the reason it can be trusted when a run is being
   * explained: `jobs.prompt` is what the foreman stored, and the runner composes the
   * staged-input and skill-path lines per round and keeps none of them.
   */
  test('and it says which part of the prompt it does not have', async () => {
    const body = (await h.page.textContent('body')) ?? ''
    assert.match(body, /Not the whole of what the agent read/)
    assert.match(body, /\.ogun-in\/upstream\.json/, 'what the runner adds is named')
    assert.match(body, /never stored/, 'and why it cannot be shown')
  })
})

/**
 * The timeline on the run page, which is two facts a rendered string cannot hold: a
 * command's output is collapsed until somebody asks for it, and a ninety-line heredoc
 * is kept whole without owning the page.
 */
describe('the run timeline', () => {
  let h: Harness
  before(
    async () =>
      (h = await open('/runs/run-events', { '/api/runs/run-events': RUN_WITH_EVENTS })),
  )
  after(async () => h.stop())

  /** The flow this change was not allowed to disturb: command, then its output, hidden. */
  test('a command is followed by its output, collapsed until it is asked for', async () => {
    const { page } = h
    await page.waitForSelector('.timeline .cmd')
    assert.equal(await page.locator('.tool-output').count(), 0, 'nothing is expanded on arrival')

    await page.locator('.output-toggle').first().click()
    await page.waitForSelector('.tool-output')
    assert.match((await page.textContent('.tool-output')) ?? '', /name: make-a-change/)

    await page.locator('.output-toggle').first().click()
    await page.waitForSelector('.tool-output', { state: 'detached' })
  })

  /**
   * The row used to slice the command at 160 characters, so a heredoc ended mid-token —
   * `open(p, 'w').write(s)` then a bare `E` where `EOF` had been cut in half. The whole
   * command is in the DOM now; the block is what is bounded, not the text.
   */
  test('a multi-line command is kept whole and bounded by its block', async () => {
    const { page } = h
    const block = page.locator('.cmd').nth(1)
    const text = (await block.textContent()) ?? ''
    assert.match(text, /python3 - <<'EOF'/, 'the first line')
    assert.match(text, /grep -n 'Sign out'/, 'and the last one, past where the slice fell')

    const { height, scrollHeight } = await block.evaluate((el) => ({
      height: el.getBoundingClientRect().height,
      scrollHeight: el.scrollHeight,
    }))
    assert.ok(height <= 180, `a command block may not exceed its cap, got ${height}`)
    assert.ok(scrollHeight >= height, 'and it scrolls rather than clipping to nothing')
  })

  /** The prompt is decoration: the command beside it is what a reader is being told. */
  test('the prompt is hidden from a screen reader', async () => {
    const { page } = h
    assert.equal(await page.locator('.cmd-sigil').first().getAttribute('aria-hidden'), 'true')
  })
})

/**
 * The way back from a disconnect.
 *
 * `ogun disconnect` takes a project's row off the Settings page, and until now the only
 * route to reconnecting it was re-entering the application's credentials. For a GitHub
 * App that is not something an operator can do: **the private key is shown once at
 * generation and can never be retrieved.** So a disconnect in the UI was a one-way door
 * onto a path only the CLI could reopen, and only for somebody who still had the .pem.
 *
 * `--link` has always been the way back. These assert that the browser has it too.
 */
describe('linking a project to an application that is already registered', () => {
  let h: Harness
  /** What the page posted, so "it links" means a request with the right body. */
  let posted: Array<{ url: string; body: string }>

  before(async () => {
    posted = []
    h = await open('/settings', {
      '/api/system': SYSTEM,
      '/api/oauth/applications': {
        applications: [
          {
            name: 'heirchive',
            provider: 'github',
            method: 'app',
            identifiesAs: 'App 000000',
            // One project short of all of them, so there is something to offer.
            usedBy: ['heirchive-api'],
            malformed: null,
          },
          {
            name: 'every-project',
            provider: 'github',
            method: 'app',
            identifiesAs: 'App 111111',
            usedBy: ['heirchive-api', 'ogun'],
            malformed: null,
          },
        ],
      },
    })
    await h.page.route('**/api/oauth/*/link/*', async (route) => {
      posted.push({ url: route.request().url(), body: route.request().postData() ?? '' })
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"connected":{}}' })
    })
    await settle(h.page)
  })
  after(() => h.stop())

  /**
   * The picker offers the projects this application does *not* already serve. An empty
   * one beside a full list is a control that can only disappoint, so the row that serves
   * everything shows nothing at all.
   */
  test('the picker offers only the projects not already served', async () => {
    const { page } = h
    const table = page.locator('table:has(th:text-is("Application"))')
    const rows = table.locator('tbody tr')
    const withRoom = rows.filter({ hasText: 'heirchive' }).first()
    const options = await withRoom.locator('.link-project option').allTextContents()
    assert.deepEqual(options, ['ogun'], 'exactly the project it does not serve')

    const full = rows.filter({ hasText: 'every-project' }).first()
    assert.equal(
      await full.locator('.link-project').count(),
      0,
      'an application serving every project offers no picker',
    )
  })

  /**
   * And the button is live on first paint. It is a `picked ?? available[0]` rather than
   * `useState(available[0])` for this reason: the projects query resolves after the first
   * render, so state seeded from it freezes empty while the `<select>` shows its first
   * option — a form that looks ready and refuses to submit, which is the bug the GitHub
   * App form shipped with.
   */
  test('the button is live without touching the picker, and posts the link', async () => {
    const { page } = h
    const button = page
      .locator('table:has(th:text-is("Application"))')
      .locator('.link-project button')
      .first()
    assert.equal(await button.isDisabled(), false, 'enabled before anything is chosen')

    await button.click()
    await page.waitForFunction(() => true)
    await settle(page)

    assert.equal(posted.length, 1, `expected one link request, got ${posted.length}`)
    assert.match(posted[0]?.url ?? '', /\/api\/oauth\/github\/link\/ogun$/)
    assert.deepEqual(JSON.parse(posted[0]?.body ?? '{}'), { application: 'heirchive' })
  })
})

/**
 * The way *out*, which was a terminal.
 *
 * This page could register an application and could not remove one, so the only way to
 * undo something done in the browser was to find a shell and run `ogun disconnect linear`
 * — and for an application no project connects through, not even that: `disconnect` acts
 * from a project and that one has none, which is why removing it needed a route of its own.
 *
 * Both halves are interactions after a press, which is why they are here rather than in
 * `render.test.tsx`: a first paint shows neither the confirmation nor what the server said.
 */
describe('removing a credential from the browser', () => {
  let h: Harness
  /** The DELETEs the page sent, so "it removes" means a request and not a cleared row. */
  let removals: string[]
  let disconnects: string[]

  before(async () => {
    removals = []
    disconnects = []
    h = await open('/settings', {
      '/api/system': SYSTEM,
      '/api/oauth/applications': APPLICATIONS_WITH_AN_ORPHAN,
      '/api/oauth/linear': LINEAR_CONNECTED,
    })
    await h.page.route('**/api/oauth/applications/*', async (route) => {
      if (route.request().method() !== 'DELETE') return route.fallback()
      removals.push(route.request().url())
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: '{"removed":true}',
      })
    })
    /**
     * The disconnect answers with a **kept** application, which is the case the page had no
     * way to report: the grant goes, another project still mints tokens from the same client
     * id and secret, so they stay on the machine. `revoked: false` rides along because it is
     * the other fact that needs following up and the two share one sentence.
     */
    await h.page.route('**/api/oauth/linear/*', async (route) => {
      if (route.request().method() !== 'DELETE') return route.fallback()
      disconnects.push(route.request().url())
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
    await settle(h.page)
  })
  after(() => h.stop())

  const applications = (page: Page) => page.locator('table:has(th:text-is("Application"))')

  /**
   * Two presses, not one. Removing this reaches nothing outside the machine — there is no
   * token minted from it, so there is nothing to revoke — but it is still a credential
   * leaving a disk with no undo, and the project-secrets table beside it asks the same.
   */
  test('an application nothing connects through is removed, after a confirmation', async () => {
    const { page } = h
    const row = applications(page).locator('tbody tr').filter({ hasText: 'legacy-bot' }).first()

    await row.getByRole('button', { name: 'Remove' }).click()
    assert.match(
      (await row.textContent()) ?? '',
      /nothing holds a token from them/,
      'the confirmation says what does and does not happen',
    )

    await row.getByRole('button', { name: 'Remove' }).click()
    await settle(page)
    assert.equal(removals.length, 1, `expected one removal, got ${removals.length}`)
    assert.match(removals[0] ?? '', /\/api\/oauth\/applications\/legacy-bot$/)
  })

  /**
   * And a row with users offers no button at all. The server refuses that removal — its
   * sentence is rendered, for the tab whose listing predates a second project connecting —
   * but a button certain to be refused is a trap, so the row says which act removes it
   * instead. For Linear that act is in the table below; it revokes a token on the way out,
   * which the removal here never does.
   */
  test('an application still in use offers no removal, and names the act that does it', async () => {
    const { page } = h
    const row = applications(page).locator('tbody tr').filter({ hasText: 'linear:acme' }).first()
    assert.equal(
      await row.getByRole('button', { name: 'Remove' }).count(),
      0,
      'a removal the server would refuse was offered anyway',
    )
    assert.match((await row.textContent()) ?? '', /disconnect those projects below/)
  })

  /**
   * The disconnect, and the half of its answer this page used to throw away.
   *
   * The row disappearing is not the answer: the server reports whether Linear accepted the
   * revoke and whether the client id and secret went or were kept for another project, and
   * a page that showed the same vanishing row either way told the comfortable half of the
   * truth. Both facts are asserted by the words an operator has to read, because that is
   * the whole of what was missing.
   */
  test('a disconnect says what it did, naming the projects a kept application serves', async () => {
    const { page } = h
    const card = page.locator('.card').filter({ hasText: 'Redirect callback URL' }).first()
    const row = card.locator('tbody tr').filter({ hasText: 'heirchive-api' }).first()

    await row.getByRole('button', { name: 'Disconnect' }).click()
    await row.getByRole('button', { name: 'Disconnect' }).click()
    await settle(page)

    assert.equal(disconnects.length, 1, `expected one disconnect, got ${disconnects.length}`)
    assert.match(disconnects[0] ?? '', /\/api\/oauth\/linear\/heirchive-api$/)

    const said = (await card.textContent()) ?? ''
    assert.match(said, /heirchive-api is disconnected/)
    assert.match(said, /The application is kept: ogun still connects through it/)
    assert.match(said, /Linear did not confirm the revoke/)
    assert.match(said, /personal API key went too/)
  })
})

/**
 * The Sources page renders a github source beside a linear one.
 *
 * It did not. `conditions.status.join(' ')` typechecked against a shape every source was
 * assumed to have, and a `github` source has no statuses — so the first one added to a
 * real config threw `Cannot read properties of undefined (reading 'join')` inside a
 * `filter`, before the page painted anything. Not a degraded row: a blank page.
 *
 * The type is a union now and the compiler finds the next one of these. This is the proof
 * that the page survives the shape, which a type cannot give.
 */
describe('the sources page with two kinds of source', () => {
  let h: Harness
  before(async () => {
    h = await open('/sources', {})
    await settle(h.page)
  })
  after(() => h.stop())

  /** The card, by the name in it — there are four of them now. */
  const card = (page: Page, name: string) =>
    page.locator('.card').filter({ hasText: name }).first()

  test('both sources render, each described in its own terms', async () => {
    const { page } = h
    const linear = card(page, 'linear-todo')
    const github = card(page, 'pr-feedback')

    assert.equal(await linear.count(), 1, 'the linear source is on the page')
    assert.equal(await github.count(), 1, 'and so is the github one')

    // A ticket source talks about teams and statuses.
    assert.match((await linear.textContent()) ?? '', /team/)
    // A pull-request source talks about repositories, its label, and who opened it.
    const text = (await github.textContent()) ?? ''
    assert.match(text, /acme\/api/)
    assert.match(text, /ogun-revise/)
    // And who opened it — a fact now, not a prefix somebody configured.
    assert.match(text, /Ogun itself/)
  })

  /**
   * The conditions are a grid of terms and answers, not a sentence.
   *
   * What makes a source fire was `team EXC, HEI · status Todo · any of admin, agent-ready
   * · none of needs-design · not blocked` — one string, read left to right, with the
   * operators buried between the values. The property worth asserting is structural: each
   * condition is a term with its own answer beside it, so the page can be scanned.
   */
  test('what a source fires on is a labelled grid rather than one run-on line', async () => {
    const { page } = h
    const terms = await card(page, 'linear-todo').locator('.conditions dt').allTextContents()
    assert.deepEqual(
      terms,
      ['team', 'status', 'labels — any of', 'labels — none of', 'blockers'],
      'one term per condition, and the label lists named as the editor names them',
    )

    // The answer belongs to the term beside it, which is the whole point of the grid.
    const answers = await card(page, 'linear-todo').locator('.conditions dd').allTextContents()
    assert.equal(answers[0], 'EXC, HEI')
    assert.equal(answers[1], 'Todo')
    // A list that is not asked is absent rather than shown empty.
    assert.ok(!terms.includes('labels — all of'))
  })

  /**
   * `branches under ogun/` explained nothing: it named the mechanism and left the reader
   * to deduce the consequence. The consequence is the condition — only pull requests Ogun
   * itself opened — and the prefix is the footnote under it.
   */
  test('a github source says it only acts on what Ogun itself opened', async () => {
    const { page } = h
    const github = card(page, 'pr-feedback')
    const terms = await github.locator('.conditions dt').allTextContents()
    assert.deepEqual(terms, ['repository', 'label', 'opened by', 'drafts'])

    const text = (await github.textContent()) ?? ''
    assert.match(text, /Ogun itself/, 'the fact, in words')
    assert.match(text, /recorded publishing/, 'and the mechanism as the detail')
    assert.ok(
      !/branches under ogun\//.test(text),
      'and not the prefix, which never guaranteed what it appeared to',
    )
  })

  /**
   * The wall of text. A failing source's `detail` is 900 characters of SQL in the fixture
   * and its `remedy` a further paragraph; both were printed straight into the row, which
   * pushed the four other sources off the screen.
   */
  test('a failing source states the gist in the row and keeps the rest behind a disclosure', async () => {
    const { page } = h
    const failing = card(page, 'linear-escalations')
    const why = failing.locator('.source-why')

    const line = (await why.locator('span').first().textContent()) ?? ''
    assert.ok(line.length < 120, `the row's line is one line, got ${line.length} characters`)
    assert.match(line, /^local: could not record the poll/, 'and it is the start of the real one')
    assert.ok(line.endsWith('…'), 'cut, rather than a shortened paraphrase')

    // The row is not holding the rest of it.
    const row = (await failing.textContent()) ?? ''
    assert.ok(!row.includes('SQLSTATE 42501'), 'the full detail is not in the row')
    assert.ok(!row.includes('ogun runner doctor'), 'and neither is the remedy')
    assert.equal(await failing.locator('.source-panel').count(), 0, 'closed to begin with')

    // And the row stays about as tall as a working one, which is what was actually wrong.
    const failingBox = (await failing.boundingBox())!
    const healthyBox = (await card(page, 'pr-feedback').boundingBox())!
    assert.ok(
      failingBox.height < healthyBox.height * 2,
      `a failing card is ${failingBox.height} against a healthy ${healthyBox.height}`,
    )
  })

  test('the disclosure carries the whole failure, the remedy, and the recent polls', async () => {
    const { page } = h
    const failing = card(page, 'linear-escalations')
    await failing.locator('.source-why button').click()

    const panel = failing.locator('.source-panel')
    await panel.waitFor()
    const text = (await panel.textContent()) ?? ''
    assert.match(text, /SQLSTATE 42501/, 'the detail in full')
    assert.match(text, /ogun runner doctor/, 'the remedy, which says what to do')
    assert.match(text, /488 polls recorded/, 'and since when')
    // The history under it answers the follow-up question: not "is it broken" but "since
    // when" — two failed polls above the last one that worked.
    assert.equal(await panel.locator('tbody tr').count(), 3)

    await failing.locator('.source-why button').click()
    await panel.waitFor({ state: 'detached' })
  })

  /**
   * A healthy source has nothing behind a disclosure, so it has no disclosure. A control
   * that opens onto an empty panel is one you learn not to press.
   */
  test('a source with nothing to explain offers nothing to open', async () => {
    const { page } = h
    assert.equal(await card(page, 'linear-todo').locator('.source-why').count(), 0)
  })

  /**
   * Both kinds are editable now. The one kind that is not is the source whose stored
   * config this build cannot parse: a form would have nothing to seed its fields from, so
   * saving it would write whatever the empty form held over the config being recovered.
   */
  test('both kinds of source offer an editor, and an unreadable one does not', async () => {
    const { page } = h
    assert.equal(await card(page, 'linear-todo').getByRole('button', { name: 'Edit' }).count(), 1)
    assert.equal(await card(page, 'pr-feedback').getByRole('button', { name: 'Edit' }).count(), 1)

    const broken = card(page, 'legacy-tickets')
    assert.equal(await broken.getByRole('button', { name: 'Edit' }).count(), 0)
    assert.match((await broken.textContent()) ?? '', /edit in \.ogun\/config\.yaml/)
  })

  /**
   * The github editor, which did not exist: the card said "edit in .ogun/config.yaml" and
   * the route would have refused the body anyway, because its conditions schema was
   * Linear's. Asserted as a round trip — the fields come up holding what the source has,
   * and what is saved is the github shape with its kind on it.
   */
  test('a github source can be edited in the browser, and saves the github shape', async () => {
    const { page } = h
    const patches: Array<{ url: string; body: string }> = []
    await page.route('**/api/projects/*/sources/*', async (route) => {
      patches.push({ url: route.request().url(), body: route.request().postData() ?? '' })
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ sources: [], config: { path: '.ogun/config.yaml', hash: 'h' } }),
      })
    })

    await card(page, 'pr-feedback').getByRole('button', { name: 'Edit' }).click()
    const form = page.locator('.card:has(.form)').first()
    await form.waitFor()

    // Seeded from the source rather than from an empty form, which is the half that would
    // otherwise overwrite a perfectly good config with blanks.
    const field = (label: string) => form.locator('label').filter({ hasText: label })
    assert.deepEqual(await form.locator('.field:has-text("Repositories") .chip strong').allTextContents(), [
      'acme/api',
    ])
    assert.equal(await field('Label').locator('input').inputValue(), 'ogun-revise')
    assert.equal(
      await field('Branch prefix').count(),
      0,
      'there is no prefix to edit — the limit is not a setting',
    )
    assert.match(
      (await form.textContent()) ?? '',
      /Ogun itself opened/,
      'but the form still says what this source will and will not see',
    )

    // None of Linear's vocabulary is in a github editor.
    assert.equal(await form.locator('.field:has-text("Statuses")').count(), 0)

    await field('Label').locator('input').fill('needs-ogun')
    await form.getByRole('button', { name: 'Save' }).click()
    await page.waitForFunction(() => true)
    await settle(page)

    assert.equal(patches.length, 1, `expected one PATCH, got ${patches.length}`)
    assert.match(patches[0]?.url ?? '', /\/sources\/pr-feedback$/)
    const body = JSON.parse(patches[0]?.body ?? '{}')
    assert.equal(body.kind, 'github', 'the kind travels with the conditions it describes')
    assert.deepEqual(body.conditions, {
      repos: ['acme/api'],
      label: 'needs-ogun',
      includeDrafts: true,
    })
    assert.equal(body.cycle, 'revise', 'and the common fields it did not touch')
    assert.equal(body.maxPerPoll, 1)
  })

  /** And the search box reads a github source's own fields rather than throwing on them. */
  test('searching matches a github source on its repository', async () => {
    const { page } = h
    await page.goto(`${h.url}/sources`)
    await settle(page)
    await page.locator('input[placeholder*="name"]').first().fill('acme')
    await settle(page)
    assert.ok(
      (await page.locator('.card').filter({ hasText: 'pr-feedback' }).count()) > 0,
      'the github source matches its own repository',
    )
    assert.equal(
      await page.locator('.card').filter({ hasText: 'linear-todo' }).count(),
      0,
      'and the linear one, which has no such repository, is filtered out',
    )
  })
})

/**
 * Letting one ticket be emitted again, from the list that says it never will be.
 *
 * Here rather than in `render.test.tsx` because the whole of it is an interaction: the
 * first press previews and writes nothing, and what it puts on the page — which worker
 * declined the ticket, what the attempt cost, which source will look again — is the thing
 * that makes the second press safe. A first paint shows none of that.
 */
describe('reconsidering a ticket the ledger has closed', () => {
  const card = (page: Page) =>
    page.locator('.card').filter({ hasText: 'Tickets that already produced work' })

  test('the preview says what became of it and what it cost, and writes nothing', async () => {
    const h = await open('/coverage', {}, '2026-10-16T15:00:00.000Z')
    try {
      const { page } = h
      await page.selectOption('.scope select', 'ogun')
      await settle(page)

      const posts: string[] = []
      page.on('request', (r) => {
        if (r.method() === 'POST' && r.url().includes('/emissions/reconsider')) {
          posts.push(r.postData() ?? '')
        }
      })

      const row = card(page).locator('div').filter({ hasText: 'HEI-167' }).last()
      await row.locator('.linklike').click()
      await page.waitForFunction(
        () => document.body.textContent?.includes('judged it and declined') ?? false,
      )
      await settle(page)

      const text = (await row.textContent()) ?? ''
      assert.match(text, /scope-evaluator \(scope\) judged it and declined/)
      assert.match(text, /it cost 14c/, 'what the first attempt cost, before you repeat it')
      assert.match(
        text,
        /linear-todo polls every 5m/,
        'which source will look again — releasing the claim alone emits nothing',
      )
      assert.match(text, /still passes that source's filter/, 'and the honest caveat')

      assert.equal(posts.length, 1)
      assert.equal(
        JSON.parse(posts[0] ?? '{}').apply,
        false,
        'the first press is a dry run: a preview that wrote would make the sentence a receipt',
      )
      assert.equal(
        await row.locator('button:has-text("Release the claim")').count(),
        1,
        'and the act itself is a second, separate press',
      )
    } finally {
      await h.stop()
    }
  })

  /**
   * The expensive refusal, which has no button to show — the sentence *is* the control. A
   * greyed-out button with the reason in a `title` is where a sentence goes to not be read,
   * and this one names the pull request a second emission would duplicate.
   */
  test('a ticket whose work is already a pull request shows the refusal instead', async () => {
    const h = await open(
      '/coverage',
      { '/api/emissions/reconsider': RECONSIDER_REFUSED },
      '2026-10-16T15:00:00.000Z',
    )
    try {
      const { page } = h
      await page.selectOption('.scope select', 'ogun')
      await settle(page)

      const row = card(page).locator('div').filter({ hasText: 'HEI-167' }).last()
      await row.locator('.linklike').click()
      await page.waitForFunction(
        () => document.body.textContent?.includes('Cannot be reconsidered') ?? false,
      )
      await settle(page)

      const text = (await row.textContent()) ?? ''
      assert.match(text, /pull\/412/, 'the pull request that already exists is named')
      assert.match(text, /second pull request/)
      assert.equal(
        await row.locator('button:has-text("Release the claim")').count(),
        0,
        'there is nothing to press',
      )
    } finally {
      await h.stop()
    }
  })

  /**
   * A row whose claim has already been released says so rather than offering the control a
   * second time. The press has happened; the poll is what has not.
   */
  test('an already-reconsidered row says so and offers nothing', async () => {
    const h = await open('/coverage', {}, '2026-10-16T15:00:00.000Z')
    try {
      const { page } = h
      await page.selectOption('.scope select', 'ogun')
      await settle(page)

      const row = card(page).locator('div').filter({ hasText: 'HEI-152' }).last()
      assert.match((await row.textContent()) ?? '', /reconsidered .* — the next poll emits it again/)
      assert.equal(await row.locator('.linklike').count(), 0)
    } finally {
      await h.stop()
    }
  })
})
