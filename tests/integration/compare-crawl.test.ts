// Compare pages and robots. The sitemap lists a compare page for two monitored APIs of one category.
// On the bundled seed almost nothing is monitored, so the list looked short; on live data nearly
// everything is, and it listed 45,357 compare pages (of 46,447 addresses in all). Robots walking them
// were three quarters of all requests and nine in ten of the requests cut off for CPU.
//
// Now only each category's ten best-scored live APIs are paired (at most 45 pages a category), and
// AI and SEO-tool robots are asked to leave /compare/ alone. Search engines may still read them.
import { describe, expect, it } from 'vitest'
import { apis as seedApis, categories } from '../../src/data/seed'
import { liveApp, liveSnapshot } from '../helpers/live'

/** The category with the most bundled APIs, and its members in a fixed order. */
const byCategory = new Map<string, string[]>()
for (const a of seedApis) byCategory.set(a.category, [...(byCategory.get(a.category) ?? []), a.slug])
const [CAT, MEMBERS] = [...byCategory.entries()].sort((x, y) => y[1].length - x[1].length)[0]
const TOP = MEMBERS.slice(0, 10) // scored 99 … 90 below
const ELEVENTH = MEMBERS[10]
const DEAD_BUT_SCORED = MEMBERS[11]

/** Everything monitored at 50, except this category's first ten (99 down to 90) and its eleventh (89). */
const snapshot = () =>
  liveSnapshot((slug) => {
    const i = MEMBERS.indexOf(slug)
    if (slug === DEAD_BUT_SCORED) return { status: 'dead', health_score: 100, tombstoned_at: '2026-11-30' }
    if (i >= 0 && i <= 10) return { health_score: 99 - i }
    return { health_score: 50 }
  })

const comparePaths = (xml: string) => [...xml.matchAll(/<loc>https:\/\/shipapis\.dev(\/compare\/[^<]+)<\/loc>/g)].map((m) => m[1])

describe('sitemap.xml on live data', () => {
  it('lists at most 45 compare pages a category, not every pair', async () => {
    const { res, text } = await liveApp(snapshot()).text('/sitemap.xml')
    expect(res.status).toBe(200)
    const paths = comparePaths(text)
    expect(paths.length).toBeGreaterThan(0)
    expect(paths.length).toBeLessThanOrEqual(categories.length * 45)
    expect(paths.length).toBeLessThan(1000)
    expect(new Set(paths).size).toBe(paths.length)
  })

  it('pairs only the ten best-scored APIs of a category with each other', async () => {
    const { text } = await liveApp(snapshot()).text('/sitemap.xml')
    const inCat = comparePaths(text).filter((p) => {
      const [, , a, b] = p.split('/')
      return MEMBERS.includes(a) && MEMBERS.includes(b)
    })
    expect(inCat).toHaveLength(45)
    const listed = new Set(inCat.flatMap((p) => p.split('/').slice(2)))
    expect([...listed].sort()).toEqual([...TOP].sort())
    expect(listed.has(ELEVENTH), `${CAT}: the eleventh by score is left out`).toBe(false)
  })

  it('never pairs a dead API, however it is scored', async () => {
    const { text } = await liveApp(snapshot()).text('/sitemap.xml')
    expect(comparePaths(text).some((p) => p.split('/').includes(DEAD_BUT_SCORED))).toBe(false)
  })

  it('writes each pair once, slug-alphabetical, as the page\'s own canonical address does', async () => {
    const { text } = await liveApp(snapshot()).text('/sitemap.xml')
    for (const p of comparePaths(text)) {
      const [, , a, b] = p.split('/')
      expect(a < b, p).toBe(true)
    }
  })

  it('still lists every API page, and a compare page outside the list still opens', async () => {
    const live = liveApp(snapshot())
    const { text } = await live.text('/sitemap.xml')
    expect((text.match(/<loc>https:\/\/shipapis\.dev\/api\//g) ?? []).length).toBe(seedApis.length)
    expect((await live.get(`/compare/${[TOP[0], ELEVENTH].sort().join('/')}`)).status).toBe(200)
  })
})
