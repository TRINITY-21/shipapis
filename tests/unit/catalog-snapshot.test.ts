// The published catalog snapshot — why it exists:
//
// The public catalog overlays D1 health onto the bundled seed. Reading that overlay scans the whole
// `apis` table twice (~2,100 rows), and a D1 free account may read 5M rows a day. Requests arrive at
// 60+ Cloudflare locations, each with isolates of its own, so the per-isolate memo was cold for about
// one request in three and the table was re-read thousands of times a day; from ~03:00 UTC every D1
// query on the account failed until midnight.
//
// Now the cron (and an admin approval) reads the rows once and publishes them to KV, and a request
// builds the catalog from that one value: no D1 read on the request path while a snapshot exists.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apis as seedApis } from '../../src/data/seed'

const TARGET = seedApis[0].slug
const OTHER = seedApis[1].slug
const T0 = new Date('2026-12-26T12:00:00.000Z')

const healthRow = (slug: string, over: Record<string, unknown> = {}) => ({
  slug,
  status: 'degraded',
  health_score: 42,
  monitored_since: '2026-06-01',
  last_checked_at: '2026-12-26T11:30:00.000Z',
  agent_access: 'ok',
  cors_verified: 1,
  https: 1,
  rate_limit_notes: '100 req/window',
  commercial_use: 'yes',
  free_tier_notes: 'Free forever',
  ...over,
})
const SERIES = JSON.stringify({ u: [1, 0.5, 1], l: [120, 130], p50: 120, p95: 130 })
const NATIVE = {
  id: 9001,
  slug: 'console-approved-api',
  name: 'Console Approved',
  emoji: '',
  tagline: 'Approved in the console',
  description_md: 'An API that exists only in D1.',
  category_slug: seedApis[0].category,
  docs_url: 'https://docs.example.com',
  base_url: 'https://api.example.com',
  auth_type: 'none',
  check_tier: 'endpoint',
  https: 1,
  requires_card: 0,
  data_license: null,
  added_at: '2026-12-01',
  tombstoned_at: null,
  epitaph: null,
}
const ROWS = {
  health: [healthRow(TARGET), healthRow(OTHER, { status: 'healthy', health_score: 97 }), healthRow(NATIVE.slug, { status: 'new' })],
  series: [{ slug: TARGET, health_series: SERIES }],
  native: [NATIVE],
  nativeEndpoints: [{ api_id: 9001, method: 'GET', url_template: 'https://api.example.com/v1/things', description: 'Things', active: 1 }],
}

interface MockRows {
  health?: unknown[]
  series?: unknown[]
  daily?: unknown[]
  native?: unknown[]
  nativeEndpoints?: unknown[]
}
/** A D1 stand-in that answers by SQL substring (as tests/unit/catalog.test.ts does) and counts queries. */
function countingD1(rows: MockRows, opts: { fail?: boolean } = {}) {
  const queries: string[] = []
  const db = {
    prepare: (sql: string) => {
      queries.push(sql)
      if (opts.fail) throw new Error('D1 down')
      const stmt = {
        bind: () => stmt,
        all: async () => {
          if (sql.includes("origin = 'submission'")) {
            return { results: (sql.includes('from endpoints') ? rows.nativeEndpoints : rows.native) ?? [] }
          }
          if (sql.includes('health_series')) return { results: rows.series ?? [] }
          if (sql.includes('from apis')) return { results: rows.health ?? [] }
          if (sql.includes('checks_daily')) return { results: rows.daily ?? [] }
          return { results: [] }
        },
      }
      return stmt
    },
  }
  return { db: db as unknown as D1Database, queries, opts }
}
/** A KV stand-in: one Map, and a count of reads and writes. */
function mockKv(initial?: Record<string, string>, opts: { failGet?: boolean; failPut?: boolean } = {}) {
  const store = new Map<string, string>(Object.entries(initial ?? {}))
  const calls = { get: 0, put: 0 }
  const kv = {
    get: async (key: string, type?: unknown) => {
      calls.get++
      if (opts.failGet) throw new Error('KV down')
      const v = store.get(key)
      if (v == null) return null
      return type === 'json' || (typeof type === 'object' && type && (type as { type?: string }).type === 'json') ? JSON.parse(v) : v
    },
    put: async (key: string, value: string) => {
      calls.put++
      if (opts.failPut) throw new Error('KV down')
      store.set(key, value)
    },
  }
  return { kv: kv as unknown as KVNamespace, store, calls }
}
const load = () => import('../../src/data/catalog')
/** What a page would read: a few facts about the catalog in scope. */
const facts = (cat: Awaited<ReturnType<typeof load>>) => () => {
  const a = cat.catBySlug().get(TARGET)!
  return {
    status: a.status,
    health: a.healthScore,
    uptime: a.uptime90,
    p95: a.p95,
    lastChecked: a.lastCheckedMin,
    tier: cat.dataTier(),
    native: cat.catBySlug().get(NATIVE.slug)?.name,
    nativePath: cat.catBySlug().get(NATIVE.slug)?.sampleEndpoint,
    total: cat.catApis().length,
  }
}

beforeEach(() => {
  vi.resetModules()
  vi.useFakeTimers()
  vi.setSystemTime(T0)
})
afterEach(() => vi.useRealTimers())

describe('publishCatalogSnapshot — what the cron writes', () => {
  it('reads the rows once and stores them under one key, with the health series already parsed', async () => {
    const cat = await load()
    const d1 = countingD1(ROWS)
    const { kv, store, calls } = mockKv()
    expect(await cat.publishCatalogSnapshot({ DB: d1.db, CATALOG_KV: kv })).toBe(true)
    expect(calls.put).toBe(1)
    const snap = JSON.parse(store.get(cat.CATALOG_SNAPSHOT_KEY)!)
    expect(snap.v).toBe(1)
    expect(snap.at).toBe(T0.toISOString())
    expect(snap.health).toHaveLength(3)
    expect(snap.series[TARGET]).toEqual({ u: [1, 0.5, 1], l: [120, 130], p50: 120, p95: 130 })
    expect(snap.native[0].slug).toBe(NATIVE.slug)
    expect(snap.nativeEndpoints).toHaveLength(1)
  })

  it('publishes nothing when there is no KV, no database, an empty table or a failing database', async () => {
    const cat = await load()
    const { kv, calls } = mockKv()
    expect(await cat.publishCatalogSnapshot({ DB: countingD1(ROWS).db })).toBe(false)
    expect(await cat.publishCatalogSnapshot({ CATALOG_KV: kv })).toBe(false)
    expect(await cat.publishCatalogSnapshot({ DB: countingD1({ health: [] }).db, CATALOG_KV: kv })).toBe(false)
    expect(await cat.publishCatalogSnapshot({ DB: countingD1(ROWS, { fail: true }).db, CATALOG_KV: kv })).toBe(false)
    expect(calls.put).toBe(0)
  })

  it('never throws when KV refuses the write (the cron job must not fail because of it)', async () => {
    const cat = await load()
    const { kv } = mockKv(undefined, { failPut: true })
    expect(await cat.publishCatalogSnapshot({ DB: countingD1(ROWS).db, CATALOG_KV: kv })).toBe(false)
  })
})

describe('withCatalog — a request, with a snapshot published', () => {
  it('builds the catalog from the snapshot and asks D1 nothing', async () => {
    const pub = await load()
    const { kv, calls } = mockKv()
    await pub.publishCatalogSnapshot({ DB: countingD1(ROWS).db, CATALOG_KV: kv })

    vi.resetModules() // another isolate: nothing memoized
    const cat = await load()
    const d1 = countingD1(ROWS)
    const out = await cat.withCatalog(d1.db, facts(cat), kv)
    expect(d1.queries).toHaveLength(0)
    expect(calls.get).toBe(1)
    expect(out.status).toBe('degraded')
    expect(out.health).toBe(42)
    expect(out.uptime).toEqual([1, 0.5, 1])
    expect(out.p95).toBe(130)
    expect(out.tier).toBe('monitored')
    expect(out.native).toBe('Console Approved')
    expect(out.nativePath).toBe('/v1/things')
    expect(out.lastChecked).toBe(30) // minutes before T0, counted when the catalog is built
  })

  it('gives the same catalog as reading D1 directly', async () => {
    const direct = await load()
    const fromD1 = await direct.withCatalog(countingD1(ROWS).db, () => JSON.stringify(direct.catApis()))

    vi.resetModules()
    const pub = await load()
    const { kv } = mockKv()
    await pub.publishCatalogSnapshot({ DB: countingD1(ROWS).db, CATALOG_KV: kv })
    vi.resetModules()
    const cat = await load()
    const fromSnapshot = await cat.withCatalog(countingD1(ROWS, { fail: true }).db, () => JSON.stringify(cat.catApis()), kv)
    expect(fromSnapshot).toBe(fromD1)
  })

  it('keeps the built catalog for five minutes, then reads the snapshot again', async () => {
    const pub = await load()
    const { kv, calls } = mockKv()
    await pub.publishCatalogSnapshot({ DB: countingD1(ROWS).db, CATALOG_KV: kv })
    vi.resetModules()
    const cat = await load()
    const d1 = countingD1(ROWS)
    await cat.withCatalog(d1.db, () => 1, kv)
    vi.setSystemTime(new Date(T0.getTime() + 4 * 60_000))
    await cat.withCatalog(d1.db, () => 1, kv)
    expect(calls.get).toBe(1)
    vi.setSystemTime(new Date(T0.getTime() + 5 * 60_000 + 1))
    await cat.withCatalog(d1.db, () => 1, kv)
    expect(calls.get).toBe(2)
    expect(d1.queries).toHaveLength(0)
  })

  it('sees a newer snapshot once its own copy has expired or been dropped', async () => {
    const pub = await load()
    const { kv } = mockKv()
    await pub.publishCatalogSnapshot({ DB: countingD1(ROWS).db, CATALOG_KV: kv })
    vi.resetModules()
    const cat = await load()
    const d1 = countingD1(ROWS)
    expect((await cat.withCatalog(d1.db, facts(cat), kv)).status).toBe('degraded')
    await cat.publishCatalogSnapshot({
      DB: countingD1({ ...ROWS, health: [healthRow(TARGET, { status: 'healthy' }), ...ROWS.health.slice(1)] }).db,
      CATALOG_KV: kv,
    })
    expect((await cat.withCatalog(d1.db, facts(cat), kv)).status).toBe('degraded') // still its own copy
    cat.invalidateCatalogMemo() // what an admin approval does in its own isolate
    expect((await cat.withCatalog(d1.db, facts(cat), kv)).status).toBe('healthy')
  })
})

describe('withCatalog — a request, with no snapshot yet', () => {
  it('reads D1 once, serves it, and publishes what it read so the next isolate need not', async () => {
    const cat = await load()
    const d1 = countingD1(ROWS)
    const { kv, store, calls } = mockKv()
    const out = await cat.withCatalog(d1.db, facts(cat), kv)
    expect(out.status).toBe('degraded')
    expect(d1.queries.length).toBeGreaterThan(0)
    expect(calls.put).toBe(1)
    expect(JSON.parse(store.get(cat.CATALOG_SNAPSHOT_KEY)!).health).toHaveLength(3)

    vi.resetModules()
    const next = await load()
    const d1b = countingD1(ROWS)
    await next.withCatalog(d1b.db, () => 1, kv)
    expect(d1b.queries).toHaveLength(0)
  })

  it('remembers a failed D1 read for a minute instead of asking again on every request', async () => {
    const cat = await load()
    const d1 = countingD1(ROWS, { fail: true })
    const { kv, calls } = mockKv()
    const first = await cat.withCatalog(d1.db, facts(cat), kv)
    expect(first.tier).toBe('dev-seed')
    expect(first.total).toBeGreaterThan(50)
    const asked = d1.queries.length
    expect(asked).toBeGreaterThan(0)
    for (let i = 0; i < 5; i++) await cat.withCatalog(d1.db, () => 1, kv)
    expect(d1.queries.length).toBe(asked)
    expect(calls.put).toBe(0) // seed data is never published

    vi.setSystemTime(new Date(T0.getTime() + 60_000 + 1))
    d1.opts.fail = false // D1 is back
    const healed = await cat.withCatalog(d1.db, facts(cat), kv)
    expect(healed.tier).toBe('monitored')
  })

  it('does the same without KV: a failed read is remembered for a minute, a good one as before', async () => {
    const cat = await load()
    const d1 = countingD1(ROWS, { fail: true })
    await cat.withCatalog(d1.db, () => 1)
    const asked = d1.queries.length
    await cat.withCatalog(d1.db, () => 1)
    expect(d1.queries.length).toBe(asked)
  })

  it('ignores a snapshot it cannot use and reads D1 instead', async () => {
    for (const bad of ['{"v":2,"health":[{"slug":"x"}]}', '{"v":1,"health":[]}', '{"v":1}', '"text"', '[]']) {
      vi.resetModules()
      const cat = await load()
      const d1 = countingD1(ROWS)
      const { kv } = mockKv({ 'catalog-snapshot:v1': bad })
      const out = await cat.withCatalog(d1.db, facts(cat), kv)
      expect(out.status, bad).toBe('degraded')
      expect(d1.queries.length, bad).toBeGreaterThan(0)
    }
  })

  it('treats a KV that throws as empty, and still serves', async () => {
    const cat = await load()
    const d1 = countingD1(ROWS)
    const { kv } = mockKv(undefined, { failGet: true, failPut: true })
    const out = await cat.withCatalog(d1.db, facts(cat), kv)
    expect(out.status).toBe('degraded')
  })

  it('serves seed data with no database at all, and reads nothing', async () => {
    const cat = await load()
    const { kv, calls } = mockKv()
    const n = await cat.withCatalog(undefined, () => cat.catApis().length, kv)
    expect(n).toBeGreaterThan(50)
    expect(calls.get).toBe(0)
  })
})
