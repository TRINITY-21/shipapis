// After each cron job the Worker publishes the catalog snapshot (tests/unit/catalog-snapshot.test.ts
// says why). The publish is chained onto the job in src/index.tsx, so the jobs themselves are untouched.
import { describe, expect, it } from 'vitest'
import worker from '../../src/index'
import { CATALOG_SNAPSHOT_KEY } from '../../src/data/catalog'

const HEALTH = [
  {
    slug: 'some-api',
    status: 'healthy',
    health_score: 90,
    monitored_since: '2026-06-01',
    last_checked_at: '2026-12-26T11:30:00.000Z',
    agent_access: 'ok',
    cors_verified: 1,
    https: 1,
    rate_limit_notes: null,
    commercial_use: 'yes',
    free_tier_notes: null,
  },
]
/** D1 stand-in: the catalog's health read gets one row, every other read gets nothing; writes succeed. */
function fakeEnv(opts: { failSweep?: boolean } = {}) {
  const prepare = (sql: string) => {
    if (opts.failSweep && sql.includes('e.active = 1')) throw new Error('sweep failed')
    const stmt: Record<string, unknown> = {
      bind: () => stmt,
      all: async () => ({
        results: sql.includes('from apis') && !sql.includes('health_series') && !sql.includes('origin') && !sql.includes('join') ? HEALTH : [],
      }),
      first: async () => null,
      run: async () => ({ success: true }),
    }
    return stmt
  }
  const puts: { key: string; value: string }[] = []
  const env = {
    DB: { prepare, batch: async (s: unknown[]) => s.map(() => ({ success: true })) },
    CATALOG_KV: {
      get: async () => null,
      put: async (key: string, value: string) => {
        puts.push({ key, value })
      },
    },
  }
  return { env: env as never, puts }
}
async function runCron(cron: string, env: never) {
  const waits: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException: () => {} } as never
  await worker.scheduled!({ cron, scheduledTime: Date.now(), noRetry: () => {} } as never, env, ctx)
  return Promise.allSettled(waits)
}

describe('scheduled: the snapshot is published after each job', () => {
  it('after the 15-minute sweep', async () => {
    const { env, puts } = fakeEnv()
    const settled = await runCron('*/15 * * * *', env)
    expect(settled.map((s) => s.status)).toEqual(['fulfilled'])
    expect(puts).toHaveLength(1)
    expect(puts[0].key).toBe(CATALOG_SNAPSHOT_KEY)
    expect(JSON.parse(puts[0].value).health[0].slug).toBe('some-api')
  })

  it('after the 6-hour rollup', async () => {
    const { env, puts } = fakeEnv()
    await runCron('0 */6 * * *', env)
    expect(puts).toHaveLength(1)
  })

  it('also when the job itself fails, and the failure is still reported', async () => {
    const { env, puts } = fakeEnv({ failSweep: true })
    const settled = await runCron('*/15 * * * *', env)
    expect(settled.map((s) => s.status)).toEqual(['rejected'])
    expect(puts).toHaveLength(1)
  })

  it('does nothing for a cron it does not know', async () => {
    const { env, puts } = fakeEnv()
    await runCron('0 0 1 1 *', env)
    expect(puts).toHaveLength(0)
  })
})
