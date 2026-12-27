// Faults that only LIVE data shows. The bundled seed has two hand-dated dead APIs; the checker has
// since declared hundreds dead in D1, and those carried no date into the catalog. /feed.xml sorted on
// that missing date and answered 500 whenever the catalog was live (every request, once the published
// snapshot kept it live all day), and the graveyard printed a dagger with no date after it.
import { describe, expect, it } from 'vitest'
import { apis as seedApis } from '../../src/data/seed'
import { liveApp, liveSnapshot } from '../helpers/live'

// Two APIs that are alive in the bundled data.
const alive = seedApis.filter((a) => a.status !== 'dead' && !a.diedAt)
const DATED = alive[0]
const UNDATED = alive[1]

/** DATED died on a day the checker recorded; UNDATED is dead in a snapshot that carries no date for it. */
const withDeaths = () =>
  liveSnapshot((slug) =>
    slug === DATED.slug
      ? { status: 'dead', health_score: 0, tombstoned_at: '2026-11-30' }
      : slug === UNDATED.slug
        ? { status: 'dead', health_score: 0 }
        : undefined,
  )

describe('APIs the checker declared dead', () => {
  it('feed.xml answers, and dates a death from the day the checker recorded', async () => {
    const { res, text } = await liveApp(withDeaths()).text('/feed.xml')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('xml')
    const died = text.split('<item>').find((i) => i.includes(`Died: ${DATED.name}`))
    expect(died, 'the dated death is in the feed').toBeTruthy()
    expect(died).toContain('<pubDate>Mon, 30 Nov 2026')
  })

  it('feed.xml leaves out a death it cannot date, instead of failing', async () => {
    const { res, text } = await liveApp(withDeaths()).text('/feed.xml')
    expect(res.status).toBe(200)
    expect(text).not.toContain(`Died: ${UNDATED.name}`)
    expect(text).toContain(`Added: ${UNDATED.name}`) // it is still listed as an addition
    expect(text).not.toContain('Invalid Date')
  })

  it('graveyard.xml lists only dated deaths', async () => {
    const { res, text } = await liveApp(withDeaths()).text('/graveyard.xml')
    expect(res.status).toBe(200)
    expect(text).toContain(`${DATED.name} — † 2026-11-30`)
    expect(text).not.toContain('undefined')
    expect(text).not.toContain('Invalid Date')
  })

  it('the graveyard and the home page never print a dagger without a date', async () => {
    const live = liveApp(withDeaths())
    for (const path of ['/graveyard', '/', `/api/${DATED.slug}`, `/api/${UNDATED.slug}`]) {
      const { res, text } = await live.text(path)
      expect(res.status, path).toBe(200)
      expect(text, path).not.toMatch(/†\s*(undefined)?\s*</)
    }
    const graveyard = (await live.text('/graveyard')).text
    expect(graveyard).toContain('† 2026-11-30')
    expect(graveyard).toContain(UNDATED.name) // still on record, without a date
  })

  it('the sitemap dates a dead API page by its death', async () => {
    const { res, text } = await liveApp(withDeaths()).text('/sitemap.xml')
    expect(res.status).toBe(200)
    expect(text).toContain(`<loc>https://shipapis.dev/api/${DATED.slug}</loc><lastmod>2026-11-30</lastmod>`)
  })

  it('a hand-curated death date in the bundled data wins over the recorded one', async () => {
    const curated = seedApis.find((a) => a.diedAt)!
    const snap = liveSnapshot((slug) => (slug === curated.slug ? { status: 'dead', health_score: 0, tombstoned_at: '2026-12-01' } : undefined))
    const { text } = await liveApp(snap).text('/graveyard')
    expect(text).toContain(`† ${curated.diedAt}`)
  })
})
