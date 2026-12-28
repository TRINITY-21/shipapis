import { app } from './app'
import { publishCatalogSnapshot } from './data/catalog'
import { runRollup, runSweep } from './workers/checker'
import type { Env } from './workers/env'

/* After each job, publish the catalog rows to KV so requests build the catalog from that one value
   instead of scanning D1 (src/data/catalog.ts says why). `finally`, so a job that failed halfway still
   publishes what the database holds, and its failure is still the outcome the cron reports. The
   publish itself never throws. */
const thenPublish = (job: Promise<unknown>, env: Env) =>
  job.finally(async () => {
    await publishCatalogSnapshot(env)
  })

export default {
  fetch: app.fetch,
  scheduled: async (controller: ScheduledController, env: Env, ctx: ExecutionContext) => {
    if (controller.cron === '*/15 * * * *') ctx.waitUntil(thenPublish(runSweep(env), env))
    else if (controller.cron === '0 */6 * * *') ctx.waitUntil(thenPublish(runRollup(env), env))
  },
} satisfies ExportedHandler<Env>
