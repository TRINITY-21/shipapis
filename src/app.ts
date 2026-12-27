import { Hono } from 'hono'
import { trimTrailingSlash } from 'hono/trailing-slash'
import { agentSurfaces, machineHeaders } from './agents/agent-surfaces'
import { withCatalog } from './data/catalog'
import { securityHeaders } from './middleware/security-headers'
import { registerAdmin } from './routes/admin'
import { registerApiV1 } from './routes/api-v1'
import { registerBadge } from './routes/badge'
import { registerIcons } from './routes/icons'
import { registerIndexNow } from './routes/indexnow'
import { registerMcp } from './routes/mcp'
import { registerOgCard } from './routes/og-card'
import { registerPages } from './routes/pages'
import { registerSubmit } from './routes/submit'
import { registerSubscribe } from './routes/subscribe'
import type { Env } from './workers/env'
import { shouldEmitAnalytics, withRequestConfig } from './workers/request-config'

/* Paths no route here serves and only vulnerability scanners ask for. Kept narrow on purpose: a
   mistyped page address must still get the HTML error page. */
const NOISE_FILE = /\.(?:php\d?|phtml|aspx?|jspx?|cgi|env|ini|conf|sql|bak|old|orig|swp|zip|tar|t?gz|rar|7z|ya?ml|log|sh|exe|dll|pem|key)$/i
const NOISE_START = /^\/(?:wp-|wordpress|cgi-bin\/|phpmyadmin|vendor\/)/i
/** A path segment that starts with a dot (/.env, /.git/config), other than /.well-known/. */
const DOT_SEGMENT = /\/\.(?!well-known(?:\/|$))/
export const isNoisePath = (path: string) => NOISE_FILE.test(path) || NOISE_START.test(path) || DOT_SEGMENT.test(path)

/** The one host whose answers may be stored (see the cache middleware below). */
const CANONICAL_HOST = 'shipapis.dev'
/** Pages: fresh for two minutes, then served for up to ten more while a new copy is made. */
const PAGE_CACHE = 'public, max-age=120, stale-while-revalidate=600'
/** The error page for an unknown address: long enough to absorb a robot retrying, short enough that
 *  a page published a moment ago shows up. */
const NOT_FOUND_CACHE = 'public, max-age=180'

export function createApp() {
  const app = new Hono<{ Bindings: Env }>()

  /* www → apex: 301 any www.shipapis.dev request to the bare domain, so there's one canonical host.
     no-store, because the cache below keys on path and query and NOT on the host: stored, this
     redirect would be served to shipapis.dev itself and loop. */
  app.use('*', async (c, next) => {
    const url = new URL(c.req.url)
    if (url.hostname === 'www.shipapis.dev') {
      url.hostname = CANONICAL_HOST
      c.header('Cache-Control', 'no-store')
      return c.redirect(url.toString(), 301)
    }
    await next()
  })

  /* How long each GET/HEAD answer may be kept by Cloudflare's cache in front of this Worker
     (wrangler.jsonc: cache.enabled). A stored answer is served without running the Worker at all,
     and when a refresh fails — on the free plan a request is cut off after 10 ms of CPU, and the home
     page alone needs many times that — the last good copy is served instead of Error 1102.

     That cache's defaults are not harmless, so every answer is given an explicit rule here:
       • An answer with NO Cache-Control is stored anyway (a 200 for two hours, a 301 for twenty
         minutes). Nothing leaves without one.
       • `s-maxage`, `must-revalidate` and `proxy-revalidate` turn OFF serving a stale copy, both
         while refreshing and after a failed refresh. Pages use `max-age`.
       • The key has no host in it, so only shipapis.dev's own answers may be stored (a preview or
         workers.dev address renders without analytics, for one).
     Health data changes on the 15-minute cron, so a page is fresh for two minutes and may be served
     for ten more while a new copy is made. Routes that set their own rule (icons, badges, machine
     surfaces, the admin console) keep it. tests/integration/cache-headers.test.ts holds this line. */
  app.use('*', async (c, next) => {
    await next()
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return
    const headers = c.res.headers
    if (new URL(c.req.url).hostname !== CANONICAL_HOST) {
      headers.set('Cache-Control', 'no-store')
    } else if (!headers.has('Cache-Control')) {
      headers.set('Cache-Control', c.res.status === 200 ? PAGE_CACHE : c.res.status === 404 ? NOT_FOUND_CACHE : 'no-store')
    }
  })

  app.use('*', securityHeaders)

  /* /api//slug → /api/slug — collapse duplicate slashes before routing (301 canonical). */
  app.use('*', async (c, next) => {
    const url = new URL(c.req.url)
    const normalized = url.pathname.replace(/\/{2,}/g, '/')
    if (normalized !== url.pathname) {
      url.pathname = normalized
      if (c.req.method === 'GET' || c.req.method === 'HEAD') return c.redirect(url.toString(), 301)
    }
    await next()
  })

  app.use(trimTrailingSlash())

  /* Two kinds of request are answered HERE, before the catalog is loaded for the request (the
     middleware below). Loading it costs a KV read and, in a cold isolate, tens of milliseconds of CPU
     — on the free plan, more than a whole request is allowed.
       • /icons/:host proxies a favicon and never looks at the catalog (about 3,000 requests a day).
       • Scanner noise (/wp-login.php, /.env, /.git/config …): nothing here serves such a path, so it
         gets a few bytes instead of the catalog and the full HTML error page. Registered after the
         icons, because a host name may end in what looks like a file type (.sh and .zip are domains). */
  registerIcons(app)
  app.use('*', async (c, next) => {
    if (isNoisePath(c.req.path)) return c.text('not found', 404)
    await next()
  })

  app.use('*', async (c, next) => {
    // Analytics: prod host only, and never in `wrangler dev` (LOCAL_DEV in .dev.vars).
    const analytics = shouldEmitAnalytics(new URL(c.req.url).hostname, c.env.LOCAL_DEV === '1')
    return withRequestConfig({ gaMeasurementId: c.env.GA_MEASUREMENT_ID, analytics }, () =>
      withCatalog(c.env.DB, () => next(), c.env.CATALOG_KV),
    )
  })

  app.use('/data/*', machineHeaders)
  app.use('/api/v1/*', machineHeaders)
  app.use('/mcp', machineHeaders)
  app.use('/.well-known/*', machineHeaders)
  app.use('/llms.txt', machineHeaders)
  app.use('/agents.md', machineHeaders)
  app.use('/robots.txt', machineHeaders)
  app.use('/sitemap.xml', machineHeaders)
  app.use('/feed.xml', machineHeaders)
  app.use('/graveyard.xml', machineHeaders)
  app.use('/changes.xml', machineHeaders)

  // Registered AFTER the middleware above so /mcp is wrapped by withCatalog (the D1 read path) and
  // machineHeaders (CORS + no-store) — Hono only applies middleware to routes registered after it.
  registerMcp(app)

  registerApiV1(app)
  app.route('/', agentSurfaces)
  registerSubmit(app)
  registerSubscribe(app)
  registerIndexNow(app)
  // Before registerPages so the console's routes are matched by their own handlers, and after the
  // withCatalog middleware above so the overview can read catalog counts.
  registerAdmin(app)
  registerPages(app)
  registerBadge(app)
  registerOgCard(app)

  return app
}

export const app = createApp()
