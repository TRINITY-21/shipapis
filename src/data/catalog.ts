// Request-scoped catalog — the D1 read path.
//
// Catalog METADATA (name, urls, auth, cors, sample, endpoints, description…) is identical in the seed
// module and D1 for static fields; cors, rate limits, and commercial terms are overlaid from D1 when
// probed. HEALTH fields (status, health_score, uptime, latency, agent_access, monitored_since) are
// also overlaid from real D1 rows per request.
//
// Two safety properties:
//  • Seed fallback — if D1 is absent, errors, or has no rows, we return the seed catalog verbatim.
//    The app never depends on D1 being populated; it degrades to exactly today's behavior.
//  • data_tier honesty — 'dev-seed' until a real check has landed (any monitored_since), then 'monitored'.
//
// Delivery uses AsyncLocalStorage so sync SSR components read the request catalog without prop-drilling
// and without unsafe module globals (each request has its own async context).

import { AsyncLocalStorage } from 'node:async_hooks'
import { corsFromVerified, isRatePlaceholder } from '../lib/metadata-probe'
import { isProbeScheduled } from './check-tier'
import {
    build,
    apis as seedApis,
    bySlug as seedBySlug,
    type ApiEntry,
    type ChangeEvent,
    type LifecycleStatus,
} from './seed'

export interface Catalog {
  apis: ApiEntry[]
  bySlug: Map<string, ApiEntry>
  dataTier: 'dev-seed' | 'monitored'
}

const SEED_CATALOG: Catalog = { apis: seedApis, bySlug: seedBySlug, dataTier: 'dev-seed' }

const als = new AsyncLocalStorage<Catalog>()

/** The catalog for the current request, or the seed catalog outside a request scope. */
export function currentCatalog(): Catalog {
  return als.getStore() ?? SEED_CATALOG
}

// Request-scoped accessors — the seed-module drop-ins. Call once at the top of a component/handler.
export const catApis = (): ApiEntry[] => currentCatalog().apis
export const catBySlug = (): Map<string, ApiEntry> => currentCatalog().bySlug
export const dataTier = (): Catalog['dataTier'] => currentCatalog().dataTier
export const catLiveApis = (): ApiEntry[] => currentCatalog().apis.filter((a) => a.status !== 'dead')
export const catDeadApis = (): ApiEntry[] => currentCatalog().apis.filter((a) => a.status === 'dead')
export const catApisInCategory = (slug: string): ApiEntry[] => currentCatalog().apis.filter((a) => a.category === slug)

export function catAllShapeChanges(): ChangeEvent[] {
  return currentCatalog()
    .apis.flatMap((a) => a.shapeChanges.map((s) => ({ slug: a.slug, name: a.name, emoji: a.emoji, category: a.category, date: s.date, summary: s.summary })))
    .sort((x, y) => y.date.localeCompare(x.date))
}

/** Queued on the checker cron (tier !== listed, not dead). */
export const isOnProbeSchedule = (a: ApiEntry) => isProbeScheduled(a.checkTier) && a.status !== 'dead'

/** Probed = on schedule and at least one real check has landed (or hand-curated demo status). */
export const isMonitored = (a: ApiEntry) =>
  isProbeScheduled(a.checkTier) && (a.status !== 'unmonitored' || a.monitoredSince != null)

export function catalogCounts() {
  const all = currentCatalog().apis
  const monitored = all.filter(isMonitored)
  const scheduled = all.filter(isOnProbeSchedule)
  // Queued = on the probe schedule but not yet monitored. Prefer !isMonitored over
  // `status === 'unmonitored'` alone: after the first check, monitored_since is set while status
  // can stay "unmonitored" until the nightly rollup — those rows are probed, not waiting.
  const queued = all.filter((a) => isOnProbeSchedule(a) && !isMonitored(a))
  const listedOnly = all.filter((a) => a.checkTier === 'listed')
  const routesDocumented = all.reduce((n, a) => n + a.endpoints.length, 0)
  return {
    total: all.length,
    scheduled: scheduled.length,
    monitored: monitored.length,
    queued: queued.length,
    listedOnly: listedOnly.length,
    // Catalogued = not yet probed for health (queued + listed-only). Never double-count probed rows.
    catalogued: queued.length + listedOnly.length,
    routesDocumented,
    healthy: all.filter((a) => a.status === 'healthy').length,
    dead: all.filter((a) => a.status === 'dead').length,
  }
}

export function catGlobalStats() {
  const all = currentCatalog().apis
  const scheduled = all.filter(isOnProbeSchedule)
  const probed = all.filter(isMonitored)
  const p50s = probed.filter((a) => a.p50 > 0).map((a) => a.p50).sort((x, y) => x - y)
  const sweepMin = probed.length ? Math.min(...probed.map((a) => a.lastCheckedMin)) : null
  return {
    tracked: all.length,
    scheduled: scheduled.length,
    monitored: probed.length,
    routesDocumented: all.reduce((n, a) => n + a.endpoints.length, 0),
    // ~2 checks/API/day (COOLDOWN_MIN = 720). Not ×96 (that assumed a 15-min per-API cadence).
    checks24h: scheduled.length * 2,
    medianLatency: p50s[Math.floor(p50s.length / 2)] ?? 0,
    diedThisMonth: all.filter((a) => a.status === 'dead').length,
    sweepMin,
  }
}

/* Isolate-level memo: build the catalog at most once per TTL per isolate, not once per request.

   Where the catalog comes from (December 2026). Building it from D1 scans the whole `apis` table twice
   (~2,100 rows). Requests arrive at 60+ Cloudflare locations, each with isolates of its own, so a memo
   alone was cold for about one request in three: thousands of full reads a day, and the account's free
   5M rows/day were gone by ~03:00 UTC, after which every D1 query failed until midnight. So the rows
   are now read once by the cron (and after an admin approval) and PUBLISHED to KV as one value; a
   request builds the catalog from that value and reads D1 only while no snapshot exists at all
   (the first minutes after a first deploy). Without a KV binding (tests, a bare local run) it reads D1
   as before. */
let catalogMemo: { at: number; ttl: number; catalog: Catalog } | null = null
/** A catalog read straight from D1, and the seed fallback after a failed or empty read. Remembering the
 *  fallback matters: it used not to be kept, so once D1 was over its limit EVERY request asked it again
 *  (320,000 failed queries a week). A minute later the next request tries D1 again, so it still self-heals. */
const CATALOG_MEMO_TTL_MS = 60_000
/** A catalog built from the published snapshot. The cron republishes every 15 minutes, so five minutes
 *  of staleness on top is small, and it keeps a busy isolate to 288 builds a day (each one parses ~1MB). */
const SNAPSHOT_MEMO_TTL_MS = 5 * 60_000

/** The one KV key the snapshot lives under. Bump the suffix with `v` if the shape changes. */
export const CATALOG_SNAPSHOT_KEY = 'catalog-snapshot:v1'

type ParsedSeries = { u: number[]; l: number[]; p50: number; p95: number }

/** Every row the public catalog reads from D1, as plain data: what the cron publishes to KV. */
export interface CatalogSnapshot {
  v: 1
  /** When the rows were read (ISO). */
  at: string
  health: HealthRow[]
  /** slug → materialized health series, already parsed (one JSON.parse for the snapshot, not one per API). */
  series: Record<string, ParsedSeries>
  /** 90-day rollup rows — only for a database with no materialized series yet; null once it has them. */
  daily: DailyRow[] | null
  native: NativeRow[]
  nativeEndpoints: NativeEndpointRow[]
}

/**
 * Drop the memoized catalog so the next request rebuilds it.
 *
 * Called after the admin console approves a submission: without it the operator can click through
 * to a freshly published API and get a 404, because this isolate is still serving the pre-approval
 * catalog. Only clears the CURRENT isolate. The approval also republishes the snapshot, so every
 * other isolate has the new API once its own copy expires (SNAPSHOT_MEMO_TTL_MS, plus up to a
 * minute for KV to carry the new value to other locations).
 */
export function invalidateCatalogMemo() {
  catalogMemo = null
}

/** Run `fn` with a catalog (published snapshot, D1, or the seed fallback) in async-local scope. */
export async function withCatalog<T>(
  db: D1Database | undefined,
  fn: () => T | Promise<T>,
  kv?: KVNamespace,
): Promise<T> {
  const now = Date.now()
  let catalog: Catalog
  if (db && catalogMemo && now - catalogMemo.at < catalogMemo.ttl) {
    catalog = catalogMemo.catalog
  } else if (!db) {
    catalog = SEED_CATALOG
  } else {
    const loaded = await loadShared(db, kv, new Date(now))
    catalog = loaded.catalog
    catalogMemo = { at: now, ttl: loaded.ttl, catalog }
  }
  return als.run(catalog, fn)
}

/** The published snapshot if there is a usable one; otherwise D1 (publishing what was read); otherwise seed. */
async function loadShared(db: D1Database, kv: KVNamespace | undefined, now: Date): Promise<{ catalog: Catalog; ttl: number }> {
  if (kv) {
    const published = await readPublished(kv)
    if (published) {
      try {
        return { catalog: buildCatalog(published, now), ttl: SNAPSHOT_MEMO_TTL_MS }
      } catch {
        /* a snapshot this code cannot build from — fall through to D1 */
      }
    }
  }
  try {
    const snap = await readCatalogSnapshot(db, now)
    if (!snap) return { catalog: SEED_CATALOG, ttl: CATALOG_MEMO_TTL_MS } // empty database
    const catalog = buildCatalog(snap, now)
    const published = kv ? await putSnapshot(kv, snap) : false
    return { catalog, ttl: published ? SNAPSHOT_MEMO_TTL_MS : CATALOG_MEMO_TTL_MS }
  } catch {
    return { catalog: SEED_CATALOG, ttl: CATALOG_MEMO_TTL_MS } // any D1 hiccup → the app still serves, on seed data
  }
}

const isSnapshot = (v: unknown): v is CatalogSnapshot => {
  const s = v as Partial<CatalogSnapshot> | null
  return (
    !!s &&
    typeof s === 'object' &&
    s.v === 1 &&
    Array.isArray(s.health) &&
    s.health.length > 0 &&
    !!s.series &&
    typeof s.series === 'object' &&
    Array.isArray(s.native) &&
    Array.isArray(s.nativeEndpoints)
  )
}

async function readPublished(kv: KVNamespace): Promise<CatalogSnapshot | null> {
  try {
    const v = await kv.get<CatalogSnapshot>(CATALOG_SNAPSHOT_KEY, 'json')
    return isSnapshot(v) ? v : null
  } catch {
    return null // KV unreachable, or a value that is not JSON — the same as no snapshot
  }
}

async function putSnapshot(kv: KVNamespace, snap: CatalogSnapshot): Promise<boolean> {
  try {
    await kv.put(CATALOG_SNAPSHOT_KEY, JSON.stringify(snap))
    return true
  } catch {
    return false
  }
}

/**
 * Read the catalog rows from D1 and publish them to KV. Run by the cron after each job
 * (src/index.tsx) and by the admin console after an approval. Never throws: a failed publish
 * leaves the previous snapshot in place, which is what requests go on using.
 */
export async function publishCatalogSnapshot(env: { DB?: D1Database; CATALOG_KV?: KVNamespace }): Promise<boolean> {
  if (!env.DB || !env.CATALOG_KV) return false
  try {
    const snap = await readCatalogSnapshot(env.DB)
    return snap ? await putSnapshot(env.CATALOG_KV, snap) : false
  } catch {
    return false
  }
}

interface HealthRow {
  slug: string
  status: LifecycleStatus
  health_score: number | null
  monitored_since: string | null
  last_checked_at: string | null
  agent_access: 'ok' | 'blocked' | 'unknown'
  cors_verified: number | null
  https: number
  rate_limit_notes: string | null
  commercial_use: 'yes' | 'no' | 'unclear'
  free_tier_notes: string | null
  /** The day the checker first declared the API dead (YYYY-MM-DD). Absent in snapshots published before it was carried. */
  tombstoned_at?: string | null
}
interface DailyRow {
  slug: string
  day: string
  uptime_pct: number
  avg_ms: number | null
  p95_ms: number | null
}

const isoDay = (d: Date) => d.toISOString().slice(0, 10)
const percentile = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0

/** Parse a materialized health_series blob (written by the checker's nightly recompute). */
const parseSeries = (s: string): { u: number[]; l: number[]; p50: number; p95: number } => {
  try {
    const p = JSON.parse(s) as { u?: number[]; l?: number[]; p50?: number; p95?: number }
    return { u: Array.isArray(p.u) ? p.u : [], l: Array.isArray(p.l) ? p.l : [], p50: p.p50 ?? 0, p95: p.p95 ?? 0 }
  } catch {
    return { u: [], l: [], p50: 0, p95: 0 }
  }
}

/** Every D1 read the public catalog needs, as plain rows. Null for an empty database; throws if D1 does. */
export async function readCatalogSnapshot(db: D1Database, now: Date = new Date()): Promise<CatalogSnapshot | null> {
  const health = await db
    .prepare(
      'select slug, status, health_score, monitored_since, last_checked_at, agent_access, cors_verified, https, rate_limit_notes, commercial_use, free_tier_notes, tombstoned_at from apis',
    )
    .all<HealthRow>()
  const rows = health.results ?? []
  if (!rows.length) return null

  // Materialized per-API health series (uptime90/latency48/p50/p95), written nightly by
  // recomputeHealth. One guarded query; a pre-migration DB (no column) or a not-yet-backfilled DB
  // falls through to the live 90-day checks_daily join below — the expensive read this replaces.
  let seriesRows: { slug: string; health_series: string }[] = []
  try {
    const s = await db
      .prepare('select slug, health_series from apis where health_series is not null')
      .all<{ slug: string; health_series: string }>()
    seriesRows = s.results ?? []
  } catch {
    /* health_series column not present yet — fall through to the checks_daily path */
  }
  const series: Record<string, ParsedSeries> = {}
  for (const r of seriesRows) if (r.health_series) series[r.slug] = parseSeries(r.health_series)

  // Fallback path only: 90-day daily rollups (one grouped read). Skipped once the series is materialized.
  let daily: DailyRow[] | null = null
  if (!seriesRows.length) {
    const since = isoDay(new Date(now.getTime() - 89 * 86_400_000))
    const d = await db
      .prepare(
        `select a.slug as slug, d.day as day, d.uptime_pct as uptime_pct, d.avg_ms as avg_ms, d.p95_ms as p95_ms
           from checks_daily d join endpoints e on e.id = d.endpoint_id join apis a on a.id = e.api_id
           where d.day >= ?`,
      )
      .bind(since)
      .all<DailyRow>()
    daily = d.results ?? []
  }

  const { native, nativeEndpoints } = await readNativeRows(db)
  return { v: 1, at: now.toISOString(), health: rows, series, daily, native, nativeEndpoints }
}

/** The catalog from a snapshot of the D1 rows: seed metadata with live health laid over it. Pure. */
function buildCatalog(snap: CatalogSnapshot, now: Date): Catalog {
  const rows = snap.health
  const healthBySlug = new Map(rows.map((r) => [r.slug, r]))
  const seriesBySlug = new Map(Object.entries(snap.series))

  const bySlugDay = new Map<string, Map<string, { up: number[]; avg: number[]; p95: number[] }>>()
  for (const r of snap.daily ?? []) {
    let byDay = bySlugDay.get(r.slug)
    if (!byDay) bySlugDay.set(r.slug, (byDay = new Map()))
    let b = byDay.get(r.day)
    if (!b) byDay.set(r.day, (b = { up: [], avg: [], p95: [] }))
    b.up.push(r.uptime_pct)
    if (r.avg_ms != null) b.avg.push(r.avg_ms)
    if (r.p95_ms != null) b.p95.push(r.p95_ms)
  }

  const axis = Array.from({ length: 90 }, (_, i) => isoDay(new Date(now.getTime() - (89 - i) * 86_400_000)))
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null)

  const apisOut = seedApis.map((seed): ApiEntry => {
    const h = healthBySlug.get(seed.slug)
    if (!h) return seed // in seed but not D1 (shouldn't happen) — keep seed record
    let uptime90: number[]
    let latency48: number[]
    let p50: number
    let p95: number
    const s = seriesBySlug.get(seed.slug)
    if (s) {
      uptime90 = s.u
      latency48 = s.l
      p50 = s.p50
      p95 = s.p95
    } else {
      const byDay = bySlugDay.get(seed.slug)
      uptime90 = axis.map((day) => {
        const b = byDay?.get(day)
        return b ? Math.round(mean(b.up)! * 1000) / 1000 : -1
      })
      const latSeries = axis.map((day) => mean(byDay?.get(day)?.avg ?? [])).filter((v): v is number => v != null)
      latency48 = latSeries.slice(-48).map((v) => Math.round(v))
      const p95Series = axis.map((day) => mean(byDay?.get(day)?.p95 ?? [])).filter((v): v is number => v != null)
      const sortedLat = [...latency48].sort((a, b) => a - b)
      p50 = sortedLat.length ? percentile(sortedLat, 50) : 0
      p95 = p95Series.length ? Math.round(Math.max(...p95Series)) : p50
    }
    const lastCheckedMin = h.last_checked_at ? Math.max(0, Math.round((now.getTime() - Date.parse(h.last_checked_at)) / 60_000)) : seed.lastCheckedMin

    const corsProbed = h.cors_verified != null
    const cors = corsProbed ? corsFromVerified(h.cors_verified) : seed.cors
    const commercialUse = h.commercial_use
    const freeTier = h.free_tier_notes?.trim() || seed.freeTier
    const probed = h.monitored_since != null
    const rateLimit =
      h.rate_limit_notes && !isRatePlaceholder(h.rate_limit_notes) ? h.rate_limit_notes : seed.rateLimit
    const https = h.monitored_since ? Boolean(h.https) : seed.https
    const rateProbed = probed && !isRatePlaceholder(h.rate_limit_notes) && isRatePlaceholder(seed.rateLimit)

    return {
      ...seed,
      status: h.status,
      agentAccess: h.agent_access,
      cors,
      https,
      commercialUse,
      freeTier,
      rateLimit,
      metaProvenance: {
        auth: probed && seed.checkTier === 'reachability' ? 'probed' : 'documented',
        cors: corsProbed ? 'probed' : seed.cors === 'unknown' ? 'pending' : 'import',
        commercialUse: commercialUse === 'unclear' ? 'pending' : 'documented',
        https: probed ? 'probed' : 'documented',
        freeTier: freeTier && freeTier !== 'Unpublished' ? 'documented' : 'pending',
        rateLimit: rateProbed ? 'probed' : isRatePlaceholder(rateLimit) ? 'pending' : 'documented',
      },
      // real score when the rollup has computed one; -1 = not scored yet; dead pins to 0
      healthScore: h.status === 'dead' ? 0 : h.health_score ?? -1,
      uptime90,
      latency48,
      p50,
      p95,
      lastCheckedMin,
      monitoredSince: h.monitored_since,
      // An API the checker declared dead has its date in D1 only. Without it the feeds and the
      // graveyard had nothing to date the death by (/feed.xml sorted on it and answered 500). A
      // hand-curated date in the bundled data wins.
      ...(h.status === 'dead' && !seed.diedAt && h.tombstoned_at ? { diedAt: h.tombstoned_at.slice(0, 10) } : {}),
    }
  })


  // APIs approved in the admin console live only in D1 — they were never in the seed module, so
  // the seedApis.map above cannot see them. Append them here, or approving a submission would
  // write a row that never surfaces on the site.
  // Seed always wins a slug collision. approveSubmission rejects taken slugs, so this shouldn't
  // trigger — but appending blindly would let a stray D1 row silently replace a curated seed
  // entry (the map below is last-write-wins), and losing real catalog data to a duplicate is a
  // far worse failure than ignoring one row.
  const seedSlugs = new Set(apisOut.map((a) => a.slug))
  const native = buildNativeApis(snap.native, snap.nativeEndpoints, healthBySlug, seriesBySlug, now).filter(
    (a) => !seedSlugs.has(a.slug),
  )
  const apis = native.length ? [...apisOut, ...native] : apisOut

  const dataTier: Catalog['dataTier'] = rows.some((r) => r.monitored_since) ? 'monitored' : 'dev-seed'
  return { apis, bySlug: new Map(apis.map((a) => [a.slug, a])), dataTier }
}

interface NativeRow {
  id: number
  slug: string
  name: string
  emoji: string
  tagline: string
  description_md: string
  category_slug: string
  docs_url: string | null
  base_url: string | null
  auth_type: ApiEntry['auth']
  check_tier: ApiEntry['checkTier']
  https: number
  requires_card: number
  data_license: string | null
  added_at: string
  tombstoned_at: string | null
  epitaph: string | null
}
interface NativeEndpointRow {
  api_id: number
  method: string
  url_template: string
  description: string | null
  active: number
}

/**
 * Catalog rows that exist only in D1 — i.e. submissions approved in the admin console.
 *
 * Kept as a separate, `origin`-indexed query rather than widening the main health SELECT: that one
 * scans every API on every isolate refresh, and D1's free tier bills scanned rows. This one touches
 * only the handful of console-approved rows. A pre-migration database has no `origin` column, so the
 * whole thing is guarded — an older DB simply yields no native rows, exactly as before.
 */
async function readNativeRows(db: D1Database): Promise<{ native: NativeRow[]; nativeEndpoints: NativeEndpointRow[] }> {
  let rows: NativeRow[] = []
  try {
    const res = await db
      .prepare(
        `select a.id, a.slug, a.name, a.emoji, a.tagline, a.description_md, c.slug as category_slug,
                a.docs_url, a.base_url, a.auth_type, a.check_tier, a.https, a.requires_card,
                a.data_license, a.added_at, a.tombstoned_at, a.epitaph
         from apis a join categories c on c.id = a.category_id
         where a.origin = 'submission'`,
      )
      .all<NativeRow>()
    rows = res.results ?? []
  } catch {
    return { native: [], nativeEndpoints: [] } // no `origin` column yet — nothing was ever approved through the console
  }
  if (!rows.length) return { native: [], nativeEndpoints: [] }

  const eps = await db
    .prepare(
      `select e.api_id, e.method, e.url_template, e.description, e.active
       from endpoints e join apis a on a.id = e.api_id where a.origin = 'submission'`,
    )
    .all<NativeEndpointRow>()
  return { native: rows, nativeEndpoints: eps.results ?? [] }
}

/** Catalog entries for the console-approved rows. Pure. */
function buildNativeApis(
  rows: NativeRow[],
  endpointRows: NativeEndpointRow[],
  healthBySlug: Map<string, HealthRow>,
  seriesBySlug: Map<string, ParsedSeries>,
  now: Date,
): ApiEntry[] {
  const byApi = new Map<number, NativeEndpointRow[]>()
  for (const e of endpointRows) {
    const list = byApi.get(e.api_id)
    if (list) list.push(e)
    else byApi.set(e.api_id, [e])
  }

  return rows.map((r): ApiEntry => {
    const h = healthBySlug.get(r.slug)
    const s = seriesBySlug.get(r.slug) ?? null
    const base = (r.base_url ?? '').replace(/\/+$/, '')
    // Endpoint URLs are stored absolute; the UI wants a path relative to base_url.
    const toPath = (url: string) => (base && url.startsWith(base) ? url.slice(base.length) || '/' : url)
    const endpoints = (byApi.get(r.id) ?? []).map((e) => ({
      method: e.method as ApiEntry['endpoints'][number]['method'],
      path: toPath(e.url_template),
      description: e.description ?? '',
      monitored: e.active === 1,
    }))
    const monitoredEp = endpoints.find((e) => e.monitored) ?? endpoints[0]
    const status = h?.status ?? 'unmonitored'
    return {
      slug: r.slug,
      name: r.name,
      emoji: r.emoji || '🔌',
      tagline: r.tagline,
      description: r.description_md,
      category: r.category_slug,
      docsUrl: r.docs_url ?? '',
      baseUrl: r.base_url ?? '',
      sampleEndpoint: monitoredEp?.path ?? '/',
      endpoints,
      auth: r.auth_type,
      checkTier: r.check_tier,
      https: h?.monitored_since ? Boolean(h.https) : Boolean(r.https),
      cors: h?.cors_verified != null ? corsFromVerified(h.cors_verified) : 'unknown',
      agentAccess: h?.agent_access ?? 'unknown',
      commercialUse: h?.commercial_use ?? 'unclear',
      dataLicense: r.data_license ?? '',
      freeTier: h?.free_tier_notes?.trim() || '',
      rateLimit: h?.rate_limit_notes?.trim() || '',
      requiresCard: Boolean(r.requires_card),
      status,
      // -1 is the "not scored yet" sentinel every score surface guards on. A just-approved API has
      // no checks behind it, so it must render as — and not as a fabricated 0.
      healthScore: status === 'dead' ? 0 : h?.health_score ?? -1,
      monitoredSince: h?.monitored_since ?? null,
      uptime90: s?.u ?? [],
      latency48: s?.l ?? [],
      p50: s?.p50 ?? 0,
      p95: s?.p95 ?? 0,
      lastCheckedMin: h?.last_checked_at
        ? Math.max(0, Math.round((now.getTime() - Date.parse(h.last_checked_at)) / 60_000))
        : 0,
      addedAt: r.added_at,
      // No captured response yet — the detail page renders the sample block only when this is
      // non-null, so a fresh approval shows no fabricated payload.
      sample: null,
      shapeChanges: [],
      ...(r.tombstoned_at ? { diedAt: r.tombstoned_at } : {}),
      ...(r.epitaph ? { epitaph: r.epitaph } : {}),
      metaProvenance: {
        auth: 'documented',
        cors: h?.cors_verified != null ? 'probed' : 'pending',
        commercialUse: (h?.commercial_use ?? 'unclear') === 'unclear' ? 'pending' : 'documented',
        https: h?.monitored_since ? 'probed' : 'documented',
        freeTier: h?.free_tier_notes?.trim() ? 'documented' : 'pending',
        rateLimit: h?.rate_limit_notes?.trim() ? 'documented' : 'pending',
      },
    }
  })
}

// re-export the pure builder for callers that only need it (keeps import graph shallow)
export { build }
