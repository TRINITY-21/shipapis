// Cloudflare's cache in front of the Worker (wrangler.jsonc: cache.enabled). With it on, a stored
// answer is served without running the Worker, and when a refresh fails (on the free plan a request
// is cut off after 10 ms of CPU) the last good copy is served instead of Error 1102.
//
// What that cache does with an answer depends on Cache-Control, and its defaults are not harmless:
//   • An answer with NO Cache-Control is stored anyway (200 for two hours, 301 for twenty minutes).
//   • `s-maxage` turns OFF serving a stale copy, both while refreshing and after a failed refresh.
//   • The cache key is the path and query only — NOT the host. A redirect stored for
//     www.shipapis.dev would be served to shipapis.dev and loop.
// So every GET says explicitly how long it may be kept, and these tests hold that line.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createApp } from '../../src/app'
import { apis as seedApis } from '../../src/data/seed'
import { req } from '../helpers/app'

const [A, B] = seedApis
const PAGE = 'public, max-age=120, stale-while-revalidate=600'
const cc = async (path: string, init?: RequestInit) => {
  const res = await req(path, init)
  return { status: res.status, cache: res.headers.get('cache-control'), res }
}

describe('wrangler.jsonc', () => {
  it('turns on the cache in front of the Worker', () => {
    const config = readFileSync(new URL('../../wrangler.jsonc', import.meta.url), 'utf8')
    expect(config).toMatch(/^\s*"cache"\s*:\s*\{\s*"enabled"\s*:\s*true\s*\}/m)
  })
})

describe('pages', () => {
  const PAGES = ['/', '/browse', '/browse?facet=all', '/c/weather', `/api/${A.slug}`, `/compare/${A.slug}/${B.slug}`, '/graveyard', '/signals', '/changelog', '/state', '/start', '/agents', '/methodology', '/submit', '/about', '/privacy', '/terms']

  it('are fresh for two minutes, then served stale for ten more while a new copy is made', async () => {
    for (const path of PAGES) expect(await cc(path), path).toMatchObject({ status: 200, cache: PAGE })
  })

  it('answer HEAD with the same rule', async () => {
    expect(await cc('/about', { method: 'HEAD' })).toMatchObject({ status: 200, cache: PAGE })
  })

  it('keep the error page for an unknown address three minutes', async () => {
    for (const path of ['/no-such-page', '/api/no-such-api', '/c/nope', '/wp-login.php']) {
      expect(await cc(path), path).toMatchObject({ status: 404, cache: 'public, max-age=180' })
    }
  })
})

describe('what must never be stored', () => {
  it('the www redirect, because the cache key has no host in it', async () => {
    const { status, cache, res } = await cc('https://www.shipapis.dev/about')
    expect(status).toBe(301)
    expect(res.headers.get('location')).toBe('https://shipapis.dev/about')
    expect(cache).toBe('no-store')
  })

  it('anything answered on a host other than shipapis.dev, whatever the route asked for', async () => {
    for (const path of ['/', '/about', '/data/index.json', '/robots.txt', `/badge/${A.slug}.svg`, '/no-such-page']) {
      const { cache } = await cc(`https://shipapis.example.workers.dev${path}`)
      expect(cache, path).toBe('no-store')
    }
  })

  it('redirects', async () => {
    for (const [path, status] of [['/developers', 301], ['/about/', 301], ['/data//index.json', 301], ['/og/api-not-made-yet.png', 302]] as const) {
      expect(await cc(path), path).toMatchObject({ status, cache: 'no-store' })
    }
  })

  it('the unsubscribe link, which acts when it is opened', async () => {
    const { cache } = await cc('/unsubscribe?t=not-a-token')
    expect(cache).toBe('no-store')
  })

  it('the random API, which must differ from one request to the next', async () => {
    expect(await cc('/api/v1/random')).toMatchObject({ status: 200, cache: 'no-store' })
  })

  it('a machine route that fails', async () => {
    const app = createApp()
    app.get('/data/boom.json', () => {
      throw new Error('boom')
    })
    const res = await app.fetch(new Request('https://shipapis.dev/data/boom.json'), { DB: undefined } as never, { waitUntil: () => {}, passThroughOnException: () => {} } as never)
    expect(res.status).toBe(500)
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it('a refused icon request', async () => {
    expect(await cc('/icons/bad_host')).toMatchObject({ status: 400, cache: 'no-store' })
  })
})

describe('every GET', () => {
  const ALL = [
    '/', '/browse', '/about', `/api/${A.slug}`, `/compare/${A.slug}/${B.slug}`, '/no-such-page', '/developers', '/about/',
    '/robots.txt', '/sitemap.xml', '/feed.xml', '/graveyard.xml', '/changes.xml', '/llms.txt', '/agents.md', '/openapi.json',
    '/.well-known/api-catalog', '/data/index.json', '/data/apis.json', '/data/health.json', '/data/status.json', '/data/apis.csv',
    '/data/changes.json', '/data/search-index.json', '/api/v1/apis?limit=1', `/api/v1/apis/${A.slug}`, '/api/v1/apis/no-such-api',
    '/api/v1/search?q=weather', '/api/v1/best?task=weather', '/api/v1/categories', '/api/v1/random', '/mcp',
    `/badge/${A.slug}.svg`, '/badge/no-such-api.svg', '/og/api-not-made-yet.png', '/og-card/home', '/icons/bad_host',
    '/unsubscribe', '/admin/login', '/wp-login.php',
  ]

  it('carries a Cache-Control header, so nothing is stored by default', async () => {
    for (const path of ALL) {
      const { cache, status } = await cc(path)
      expect(cache, `${path} (${status})`).toBeTruthy()
    }
  })

  it('never uses a directive that forbids serving the last good copy, unless it is not stored at all', async () => {
    for (const path of ALL) {
      const { cache } = await cc(path)
      if (/no-store/.test(cache ?? '')) continue
      expect(cache, path).not.toMatch(/s-maxage|must-revalidate|proxy-revalidate/)
    }
  })
})
