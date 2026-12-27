// Every 30 minutes, next to the SMS sweep but independent of it (index.ts).
// The safety net of spec 0006: picks up setups that a crash or a lost queue
// message left behind, sends alerts that did not go out, and reminds you of
// databases that are due for deletion. It never deletes anything.

import { getCatalogDb } from '../db/catalog'
import { sendAlert, sendDeletionReminder } from '../lib/operator-alerts'
import { listDueDeletionsToRemind, listMissingAlerts, listStuckOrgIds } from '../lib/tenant-lifecycle'
import type { Env } from '../types'

// Queue.sendBatch takes at most 100 messages per call.
const STUCK_LIMIT = 100
// Two outside requests each, and the free plan allows 50 per run. The rest
// follow in the next sweep.
const ALERT_LIMIT = 10

export async function runTenantLifecycleSweep(env: Env): Promise<void> {
  const db = getCatalogDb(env.CATALOG_DATABASE_URL)

  const steps: Array<[string, () => Promise<void>]> = [
    [
      'requeue',
      async () => {
        const orgIds = await listStuckOrgIds(db, STUCK_LIMIT)
        if (orgIds.length === 0) return
        await env.TENANT_PROVISION_QUEUE.sendBatch(orgIds.map((clerkOrgId) => ({ body: { clerkOrgId } })))
        console.log(`[tenant-lifecycle-sweep] requeued ${orgIds.length} setup(s)`)
      },
    ],
    [
      'alerts',
      async () => {
        for (const { kind, subject } of await listMissingAlerts(db, ALERT_LIMIT)) await sendAlert(env, db, kind, subject)
      },
    ],
    ['reminders', async () => sendDeletionReminder(env, db, await listDueDeletionsToRemind(db))],
  ]

  // One broken step must not stop the others.
  for (const [name, run] of steps) {
    try {
      await run()
    } catch (err) {
      console.error(`[tenant-lifecycle-sweep] ${name} failed: ${err instanceof Error ? err.name : 'error'}`)
    }
  }
}
