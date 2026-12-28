// The ⌘K search list used to be written into EVERY page as inline JSON: 132 KB rebuilt per request,
// nine tenths of a plain page's bytes, on error pages and robot-crawled compare pages alike. It is now
// one file the browser script fetches the first time search is used.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { apis as seedApis, categoryBySlug } from '../../src/data/seed'
import { getJson, getText } from '../helpers/app'

const [A, B] = seedApis

describe('the search list is one file, not a copy inside every page', () => {
  it('no page carries the list inline', async () => {
    for (const path of ['/', '/browse', '/about', '/c/weather', `/api/${A.slug}`, `/compare/${A.slug}/${B.slug}`, '/no-such-page']) {
      const { text } = await getText(path)
      expect(text, path).not.toContain('id="api-index"')
    }
  })

  it('a plain page and the error page are small without it', async () => {
    expect((await getText('/about')).text.length).toBeLessThan(40_000) // about 150,000 with the list inside
    expect((await getText('/no-such-page')).text.length).toBeLessThan(30_000)
  })

  it('/data/search-index.json holds one entry per API, with exactly what the palette shows', async () => {
    const { res, body } = await getJson('/data/search-index.json')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(res.headers.get('cache-control')).toContain('max-age=')
    expect(body).toHaveLength(seedApis.length)
    const first = body.find((e: { slug: string }) => e.slug === A.slug)
    expect(Object.keys(first).sort()).toEqual(['category', 'emoji', 'health', 'iconHost', 'name', 'slug'])
    expect(first.name).toBe(A.name)
    expect(first.category).toBe(categoryBySlug.get(A.category)!.name)
  })

  it('the browser script fetches the list on first use and no longer reads it from the page', () => {
    const js = readFileSync(new URL('../../public/app.js', import.meta.url), 'utf8')
    expect(js).toContain("'/data/search-index.json'")
    expect(js).not.toContain('#api-index')
  })
})
