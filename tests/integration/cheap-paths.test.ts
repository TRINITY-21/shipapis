// Requests that should cost next to nothing. Every request used to load the whole catalog and, for an
// unknown address, render the full HTML error page — including the browser's own /favicon.ico (no such
// file existed) and scanner noise like /wp-login.php. On the free plan each of those spent CPU that
// real pages needed.
import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { liveApp } from '../helpers/live'

describe('favicon.ico is a real file', () => {
  const file = new URL('../../public/favicon.ico', import.meta.url)

  it('exists in the static folder, so Cloudflare serves it without running the script', () => {
    expect(existsSync(file)).toBe(true)
  })

  it('is a valid icon with a 16px and a 32px image, and small', () => {
    const b = readFileSync(file)
    expect([b.readUInt16LE(0), b.readUInt16LE(2)]).toEqual([0, 1]) // reserved 0, type 1 = icon
    const count = b.readUInt16LE(4)
    const sizes = Array.from({ length: count }, (_, i) => b.readUInt8(6 + i * 16) || 256).sort((x, y) => x - y)
    expect(sizes).toEqual([16, 32])
    expect(b.length).toBeLessThan(10_000)
  })
})

describe('icons are served without loading the catalog', () => {
  it('answers /icons/:host without reading KV or D1', async () => {
    const live = liveApp()
    expect((await live.get('/icons/nodothost')).status).toBe(400) // refused before any network or cache access
    expect(live.calls).toEqual({ kv: 0, d1: 0 })
  })
})

describe('scanner noise gets a few bytes, not the catalog and the HTML error page', () => {
  const NOISE = ['/wp-login.php', '/wp-admin/install.php', '/xmlrpc.php', '/.env', '/.git/config', '/backup.zip', '/config.yml', '/phpinfo.php', '/cgi-bin/test.cgi', '/api/.env']

  it('answers them 404 in plain text without reading KV or D1', async () => {
    const live = liveApp()
    for (const path of NOISE) {
      const res = await live.get(path)
      const body = await res.text()
      expect(res.status, path).toBe(404)
      expect(res.headers.get('content-type'), path).toContain('text/plain')
      expect(body.length, path).toBeLessThan(100)
    }
    expect(live.calls).toEqual({ kv: 0, d1: 0 })
  })

  it('still gives a person who mistypes an address the HTML error page', async () => {
    const live = liveApp()
    for (const path of ['/totally/unknown/path', '/api/no-such-api', '/c/nope']) {
      const res = await live.get(path)
      expect(res.status, path).toBe(404)
      expect(await res.text(), path).toContain('<html lang="en">')
    }
  })

  it('does not mistake real addresses for noise', async () => {
    const live = liveApp()
    for (const path of ['/.well-known/api-catalog', '/robots.txt', '/sitemap.xml', '/data/index.json', '/llms.txt']) {
      expect((await live.get(path)).status, path).toBe(200)
    }
    // A host name may end in what looks like a file type (.sh and .zip are real domains).
    expect((await live.get('/icons/bad_host.sh')).status).toBe(400)
  })
})
