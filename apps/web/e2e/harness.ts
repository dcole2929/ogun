import { createServer, type Server } from 'node:http'
import { readdir, readFile, stat } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import {
  COVERAGE,
  CYCLES,
  LINEAR_OPTIONS,
  RECONSIDER_PREVIEW,
  ROUTES,
  RUN_DETAIL,
  SKILLS,
  SOURCES,
  WORKERS,
} from './fixtures.ts'

const DIST = new URL('../dist/', import.meta.url).pathname

const TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

/** The build inputs: everything vite reads to produce `dist`. */
const SOURCES_OF_DIST = ['src', 'public', 'index.html', 'vite.config.ts', 'package.json'].map(
  (entry) => new URL(`../${entry}`, import.meta.url).pathname,
)

/** The newest mtime at `path`, walking into it if it is a directory. */
async function newestMtime(path: string): Promise<number> {
  const info = await stat(path).catch(() => null)
  if (!info) return 0
  if (!info.isDirectory()) return info.mtimeMs
  const names = await readdir(path, { recursive: true })
  const times = await Promise.all(
    names.map(async (name) => (await stat(join(path, name)).catch(() => null))?.mtimeMs ?? 0),
  )
  return Math.max(info.mtimeMs, ...times)
}

/**
 * Refuse to run against a bundle that is missing, or older than the app it is built from.
 *
 * These tests serve `dist` while importing `fixtures.ts` live off disk, so the two halves
 * can disagree: a stale `dist` means an old app is being asked current questions. The
 * failures that come out of that name product features — "the pull request link in a row
 * is not swallowed by the row", "a failed row offers to run it again" — so they read as
 * three unrelated UI bugs rather than as one missing build step, and the bundle is
 * gitignored, so stashing, switching branches and pulling all leave it in place. That is
 * a day lost to bisecting an app that was never rebuilt; it has happened.
 *
 * Only `pnpm test:e2e` and `pnpm screenshots` build first. Running `node --test
 * apps/web/e2e/*.test.ts` by hand — which is what anybody does to iterate on one test —
 * does not, which is the whole of how `dist` goes stale under a passing-looking command.
 *
 * A `git checkout` touches source mtimes without changing their contents, so this can ask
 * for a build that would be a no-op. That costs a second; the alternative costs an
 * afternoon and ends in a bug report against code that is fine.
 */
async function requireFreshBundle(): Promise<void> {
  const built = await stat(join(DIST, 'index.html')).catch(() => null)
  const build = 'pnpm --filter @ogun/web build'
  if (!built) {
    throw new Error(
      `apps/web/dist is not built, and these tests serve it rather than a dev server. Run \`${build}\` (or \`pnpm test:e2e\`, which builds first).`,
    )
  }
  const newest = Math.max(...(await Promise.all(SOURCES_OF_DIST.map(newestMtime))))
  if (newest > built.mtimeMs) {
    throw new Error(
      `apps/web/dist is older than apps/web/src, so these tests would be asking a stale app the current fixtures' questions and failing as though the app were broken. Run \`${build}\` (or \`pnpm test:e2e\`, which builds first).`,
    )
  }
}

/**
 * Serves the built bundle — the same files `ogun server` serves — so these tests exercise
 * what ships rather than a dev-mode approximation of it.
 *
 * Unknown paths fall back to index.html, because the app is a client-side router and a
 * reload on /workers has to reach it. That is also what hono does in production.
 */
export async function serveDist(): Promise<{ url: string; stop: () => Promise<void> }> {
  await requireFreshBundle()

  const server: Server = createServer(async (req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/'
    // normalize() before joining, so a `..` in a request cannot walk out of dist.
    const file = join(DIST, normalize(path))
    const body = await readFile(file).catch(() => null)
    if (body) {
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' })
      res.end(body)
      return
    }
    const index = await readFile(join(DIST, 'index.html'))
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(index)
  })

  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}`,
    stop: () => new Promise((done) => server.close(() => done())),
  }
}

/**
 * Wait until the page has stopped changing on its own.
 *
 * The shell mounting is not the same as the page being finished: the status query feeding
 * the tray and the list query feeding the page land afterwards, at whatever moment the
 * event loop gets to them. A screenshot taken before them is a picture of a page still
 * assembling itself — which is how two of six screenshots differed between runs while
 * being the same size to the byte, and how an earlier hand-run capture showed
 * "0 workers" on a page that had two.
 *
 * `networkidle` covers the requests; the two animation frames after it cover the render
 * they cause. Assertions want this as much as the camera does — a test that reads the DOM
 * mid-flight is a flake waiting for a slow machine.
 */
export async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle')
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  )
}

export type Harness = {
  page: Page
  url: string
  stop: () => Promise<void>
}

/**
 * Change what one route answers with, from now on.
 *
 * `open`'s `overrides` are fixed for the life of the page, which is right for every test
 * that reads a surface and wrong for one about a *write*: a page that posts something
 * then refetches gets the same body back, so the half of the behaviour that depends on
 * the world having changed is never exercised. The re-run control is exactly that — a
 * successful press makes the server stop offering it, and the acknowledgement has to
 * survive that answer arriving.
 *
 * Registered after `open`'s handler and therefore ahead of it: playwright matches routes
 * most-recently-added first. A predicate rather than a glob, because the pathname is the
 * whole of the match and a glob would also have to describe the query string.
 */
export async function reroute(page: Page, pathname: string, body: unknown): Promise<void> {
  await page.route(
    (url) => url.pathname === pathname,
    (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }),
  )
}

/**
 * A browser on the built app, with `/api` answered from fixtures.
 *
 * `overrides` replaces one route's body — how a test says "now the status endpoint
 * reports everything is fine" without inventing a second fixture set.
 */
export async function open(
  path = '/',
  overrides: Record<string, unknown> = {},
  /**
   * An ISO instant to pin the page's clock to, for a shot of a surface built out of
   * relative times. Applied with `addInitScript` so it is installed before any of the
   * bundle runs — a page that has already read the real `Date.now()` once will keep
   * rendering from it.
   */
  now?: string,
): Promise<Harness> {
  const site = await serveDist()
  const browser: Browser = await chromium.launch()
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const page = await context.newPage()

  if (now !== undefined) {
    await page.addInitScript(`{
      const fixed = ${JSON.stringify(new Date(now).getTime())}
      const Real = Date
      // Only the no-argument constructor and Date.now() are pinned; every other call is
      // still the real one, so a fixture's own ISO strings parse as themselves.
      class Frozen extends Real {
        constructor(...args) { super(...(args.length ? args : [fixed])) }
        static now() { return fixed }
      }
      globalThis.Date = Frozen
    }`)
  }

  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url())
    const project = url.searchParams.get('project')
    let body = overrides[url.pathname] ?? ROUTES[url.pathname]

    // The two endpoints that take `?project=` filter server-side, so a browser test that
    // ignored it would let a scoped page look correct while the real one did not.
    if (project && url.pathname === '/api/skills') {
      body = { skills: SKILLS.skills.filter((s) => s.project?.slug === project) }
    }
    if (project && url.pathname === '/api/workers') {
      body = { ...WORKERS, workers: WORKERS.workers.filter((w) => w.project.slug === project) }
    }

    /**
     * One run, by id — so a test that clicks a row lands on a page that renders.
     *
     * `notes` is excluded by name because `/api/runs/notes` is a *list* route that this
     * pattern would otherwise swallow, handing the coverage page one run where it expects
     * `{ notes: [] }`. The real server has the same collision and solves it the same way:
     * `GET /notes` is registered above `GET /:id` in `routes/runs.ts`.
     */
    if (/\/api\/runs\/(?!notes$)[^/]+$/.test(url.pathname)) body = overrides[url.pathname] ?? RUN_DETAIL

    // Per-project paths, which carry the slug in the path rather than the query.
    if (/\/api\/projects\/[^/]+\/sources$/.test(url.pathname)) body = SOURCES
    if (/\/api\/projects\/[^/]+\/cycles$/.test(url.pathname)) body = CYCLES
    // The ledger, keyed off the slug in the path. An override wins so a shot can choose
    // which batch it is photographing.
    if (/\/api\/projects\/[^/]+\/coverage$/.test(url.pathname))
      body = overrides['/api/coverage'] ?? COVERAGE
    /**
     * The reconsider preview, which is a POST — and the only write any of these tests
     * makes. An override wins so a shot can photograph the refusal, where the sentence is
     * the whole of what is under review and there is no button to press.
     */
    if (/\/api\/projects\/[^/]+\/emissions\/reconsider$/.test(url.pathname)) {
      body = overrides['/api/emissions/reconsider'] ?? RECONSIDER_PREVIEW
    }
    if (/\/api\/projects\/[^/]+\/linear-options$/.test(url.pathname))
      // An override wins, so a test can show the editor with its suggestions missing.
      body = overrides['/api/linear-options'] ?? LINEAR_OPTIONS

    if (body === undefined) return route.fulfill({ status: 404, body: '{}' })
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    })
  })

  await page.goto(`${site.url}${path}`)
  // Every page's first paint is a loading state; the scope selector is the shell, so its
  // arrival means the app has mounted and the projects query has landed.
  await page.waitForSelector('.scope select, .empty', { timeout: 15_000 })
  await settle(page)

  return {
    page,
    url: site.url,
    stop: async () => {
      await browser.close()
      await site.stop()
    },
  }
}
