// A request environment as production has it: a published catalog snapshot in KV, and a D1 that must
// never be asked on the request path (src/data/catalog.ts). Tests that need LIVE data use this; the
// default helper (tests/helpers/app.ts) has no bindings and runs on the bundled seed catalog, where
// almost nothing is monitored — which is why faults that only live data shows went unseen.
import { CATALOG_SNAPSHOT_KEY, invalidateCatalogMemo } from '../../src/data/catalog'
import { apis as seedApis } from '../../src/data/seed'
import { app } from '../../src/app'

export type HealthOver = Record<string, unknown>

/** One health row per bundled API, all monitored and healthy unless `over` says otherwise. */
export function liveSnapshot(over: (slug: string, index: number) => HealthOver | undefined = () => undefined) {
  return {
    v: 1,
    at: '2026-12-27T12:00:00.000Z',
    health: seedApis.map((a, i) => ({
      slug: a.slug,
      status: 'healthy',
      health_score: 90,
      monitored_since: '2026-07-10',
      last_checked_at: '2026-12-27T11:45:00.000Z',
      agent_access: 'ok',
      cors_verified: 1,
      https: 1,
      rate_limit_notes: null,
      commercial_use: 'unclear',
      free_tier_notes: null,
      ...over(a.slug, i),
    })),
    series: {},
    daily: null,
    native: [],
    nativeEndpoints: [],
  }
}

const CTX = { waitUntil: () => {}, passThroughOnException: () => {} } as never

/** The app with that snapshot published. `calls` counts reads of KV and of D1. */
export function liveApp(snapshot: ReturnType<typeof liveSnapshot> = liveSnapshot()) {
  invalidateCatalogMemo() // each harness starts as a fresh isolate would
  const calls = { kv: 0, d1: 0 }
  const env = {
    DB: {
      prepare() {
        calls.d1++
        throw new Error('D1 must not be read while a snapshot is published')
      },
    },
    CATALOG_KV: {
      get: async (key: string) => {
        calls.kv++
        return key === CATALOG_SNAPSHOT_KEY ? structuredClone(snapshot) : null
      },
      put: async () => {},
    },
  }
  const get = (path: string, init?: RequestInit) =>
    app.fetch(new Request(path.startsWith('http') ? path : `https://shipapis.dev${path}`, init), env as never, CTX)
  const text = async (path: string) => {
    const res = await get(path)
    return { res, text: await res.text() }
  }
  return { get, text, calls, env }
}
