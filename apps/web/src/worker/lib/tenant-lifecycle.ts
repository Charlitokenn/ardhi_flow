// The tenant state machine (docs/specs/0006-tenant-provisioning-lifecycle).
//
// Every change to tenant_projects.status goes through this file, always as one
// conditional update that names the status (and, where a worker holds one, the
// lease) it expects. Two callers can therefore run at the same moment and only
// one of them wins. The Worker, the operator command (scripts/tenant-admin.ts)
// and the later admin portal all call these same functions.
//
// This is one of the few files allowed to touch the catalog outside
// tenant-db.ts. It never opens a tenant database and never calls Neon.

import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, notInArray, or, sql, type SQL } from 'drizzle-orm'
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core'
import type { getCatalogDb } from '../db/catalog'
import { orgs, provisioningEvents, tenantProjects } from '../../../drizzle/catalog/schema'

export type CatalogDb = ReturnType<typeof getCatalogDb>
export type TenantRow = typeof tenantProjects.$inferSelect
export type TenantStatus = TenantRow['status']

export const MAX_ATTEMPTS = 6
// The wait after attempt 1, 2, 3, 4 and 5. The sixth failure is final.
export const RETRY_DELAYS_SECONDS = [30, 60, 240, 600, 900] as const
export const DAILY_ADMISSION_LIMIT = 10
export const MANUAL_RETRY_LIMIT = 3
const MANUAL_RETRY_GAP_MS = 10 * 60_000
const DAY_MS = 24 * 60 * 60_000

// Any fixed number works, as long as nothing else in the catalog uses it.
// Admissions and deletions take it, so they run one after another.
const ADMISSION_LOCK_KEY = 60006

const t = tenantProjects
const now = sql`now()`
const minutesAgo = (minutes: number) => sql`now() - make_interval(mins => ${minutes})`

export const projectNameFor = (orgId: string) => `tenant-${orgId}`
const r2PrefixFor = (orgId: string) => `tenants/${orgId}/`

const leaseIsFree = or(isNull(t.leaseExpiresAt), lt(t.leaseExpiresAt, now))!
const releaseLeaseFields = { leaseToken: null, leaseExpiresAt: null }
const moveTo = (status: TenantStatus) => ({ status, statusChangedAt: now, updatedAt: now })

// ── events ──────────────────────────────────────────────────────────────────

// Must succeed: counts and reminders read these back.
export async function recordEvent(
  db: CatalogDb,
  orgId: string,
  event: 'manual_retry' | 'alert_sent' | 'deletion_reminder_sent',
  detail?: string,
): Promise<void> {
  await db.insert(provisioningEvents).values({ orgId, event, detail })
}

// Best effort history. A logging failure must not mask the real outcome.
export async function logEvent(db: CatalogDb, orgId: string, event: string, detail?: string): Promise<void> {
  try {
    await db.insert(provisioningEvents).values({ orgId, event, detail })
  } catch {
    console.error(`[tenant-lifecycle] could not log ${event} for ${orgId}`)
  }
}

// ── reads ───────────────────────────────────────────────────────────────────

export async function getTenant(db: CatalogDb, orgId: string): Promise<TenantRow | null> {
  const [row] = await db.select().from(t).where(eq(t.orgId, orgId)).limit(1)
  return row ?? null
}

export async function getTenantStatus(db: CatalogDb, orgId: string): Promise<TenantStatus | null> {
  const [row] = await db.select({ status: t.status }).from(t).where(eq(t.orgId, orgId)).limit(1)
  return row?.status ?? null
}

export async function getOrgName(db: CatalogDb, orgId: string): Promise<string | null> {
  const [row] = await db.select({ name: orgs.name }).from(orgs).where(eq(orgs.clerkOrgId, orgId)).limit(1)
  return row?.name ?? null
}

export function leaseIsLive(row: Pick<TenantRow, 'leaseExpiresAt'>): boolean {
  return row.leaseExpiresAt !== null && row.leaseExpiresAt.getTime() > Date.now()
}

// Due now and nobody is working on it, so a queue message would do something.
export function isReadyToSetUp(row: TenantRow): boolean {
  return (
    row.status === 'pending' && !leaseIsLive(row) && row.nextAttemptAt !== null && row.nextAttemptAt.getTime() <= Date.now()
  )
}

// ── admission ───────────────────────────────────────────────────────────────

export interface Admission {
  orgId: string
  name: string
  createdByUserId: string | null
  region: string
}

// Creates the tenant's row the first time we hear of an organization, as
// `pending` or `held`. Safe to call again: an existing row, including a
// `deleted` marker, is left exactly as it is. Returns the row that is stored.
export async function admitOrganization(db: CatalogDb, input: Admission): Promise<TenantRow> {
  const { orgId, name, createdByUserId, region } = input
  await db.batch([
    // A separate statement, so the insert below reads what the admission
    // before it committed.
    db.execute(sql`select pg_advisory_xact_lock(${ADMISSION_LOCK_KEY})`),
    db.execute(sql`
      insert into tenant_projects
        (org_id, neon_project_name, region, r2_prefix, created_by_user_id, status, held_reason, next_attempt_at)
      select
        ${orgId}, ${projectNameFor(orgId)}, ${region}, ${r2PrefixFor(orgId)}, ${createdByUserId}::text,
        (case when d.reason is null then 'pending' else 'held' end)::provisioning_status,
        d.reason,
        case when d.reason is null then now() end
      from (
        select case
          when ${createdByUserId}::text is null then 'creator_unknown'
          when exists (
            select 1 from tenant_projects
            where created_by_user_id = ${createdByUserId}::text and status not in ('refused', 'deleted')
          ) then 'person_limit'
          when (
            select count(*) from tenant_projects
            where created_at > now() - interval '24 hours' and held_reason is null
          ) >= ${DAILY_ADMISSION_LIMIT} then 'daily_limit'
        end as reason
      ) d
      on conflict (org_id) do nothing`),
    // now() is fixed for the whole transaction, so the last condition is true
    // only when the insert above created the row. A late repeat of an old
    // message therefore cannot undo a rename.
    db.execute(sql`
      insert into orgs (clerk_org_id, name) values (${orgId}, ${name})
      on conflict (clerk_org_id) do update set name = excluded.name
      where exists (select 1 from tenant_projects where org_id = ${orgId} and created_at = now())`),
  ])

  const row = await getTenant(db, orgId)
  if (!row) throw new Error(`Admission left no tenant row for ${orgId}`)
  return row
}

// Operator decision on a held (or earlier refused) organization.
export async function approveOrganization(db: CatalogDb, orgId: string): Promise<boolean> {
  const updated = await db
    .update(t)
    .set({ ...moveTo('pending'), attempts: 0, nextAttemptAt: now })
    .where(and(eq(t.orgId, orgId), inArray(t.status, ['held', 'refused']), leaseIsFree))
    .returning({ id: t.id })
  return updated.length === 1
}

export async function refuseOrganization(db: CatalogDb, orgId: string): Promise<boolean> {
  const updated = await db
    .update(t)
    .set(moveTo('refused'))
    .where(and(eq(t.orgId, orgId), eq(t.status, 'held'), leaseIsFree))
    .returning({ id: t.id })
  return updated.length === 1
}

// ── setup attempts ──────────────────────────────────────────────────────────

const LEASE_MINUTES = 10
const leaseExpiry = sql`now() + make_interval(mins => ${LEASE_MINUTES})`

// Takes the lease and counts the attempt. Null means someone else has it, it
// is not due, or there is nothing to do.
export async function claimSetup(db: CatalogDb, orgId: string): Promise<TenantRow | null> {
  const [row] = await db
    .update(t)
    .set({
      status: 'provisioning',
      statusChangedAt: sql`case when ${t.status} = 'provisioning' then ${t.statusChangedAt} else now() end`,
      attempts: sql`${t.attempts} + 1`,
      leaseToken: crypto.randomUUID(),
      leaseExpiresAt: leaseExpiry,
      updatedAt: now,
    })
    .where(
      and(
        eq(t.orgId, orgId),
        inArray(t.status, ['pending', 'provisioning']),
        lt(t.attempts, MAX_ATTEMPTS),
        or(isNull(t.nextAttemptAt), lte(t.nextAttemptAt, now)),
        leaseIsFree,
      ),
    )
    .returning()
  return row ?? null
}

// Matched on the lease only, whatever the status, so a delete that lands in
// the middle still knows which project to remove later. Returns the status
// now stored, or null when the lease has been lost.
export async function saveProjectId(
  db: CatalogDb,
  orgId: string,
  leaseToken: string,
  project: { id: string; region?: string },
): Promise<TenantStatus | null> {
  const [row] = await db
    .update(t)
    .set({ neonProjectId: project.id, ...(project.region ? { region: project.region } : {}), updatedAt: now })
    .where(and(eq(t.orgId, orgId), eq(t.leaseToken, leaseToken)))
    .returning({ status: t.status })
  return row?.status ?? null
}

const heldSetup = (orgId: string, leaseToken: string) =>
  and(eq(t.orgId, orgId), eq(t.leaseToken, leaseToken), eq(t.status, 'provisioning'))

export async function finishSetup(
  db: CatalogDb,
  orgId: string,
  leaseToken: string,
  result: { encryptedConnectionString: string; schemaVersion: number },
): Promise<boolean> {
  const updated = await db
    .update(t)
    .set({ ...moveTo('active'), ...releaseLeaseFields, ...result, lastError: null, nextAttemptAt: null })
    .where(heldSetup(orgId, leaseToken))
    .returning({ id: t.id })
  return updated.length === 1
}

export type FailedAttempt = { kind: 'retry'; delaySeconds: number } | { kind: 'failed' } | { kind: 'lost' }

// Records a failed attempt. The count in the database decides what is next,
// never the queue's own count. `lost` means the tenant was deleted or the
// lease taken over meanwhile, so there is nothing left to record.
export async function recordFailedAttempt(
  db: CatalogDb,
  orgId: string,
  leaseToken: string,
  attempt: number,
  code: string,
): Promise<FailedAttempt> {
  const delaySeconds = attempt < MAX_ATTEMPTS ? RETRY_DELAYS_SECONDS[attempt - 1] : null
  const updated = await db
    .update(t)
    .set({
      ...moveTo(delaySeconds === null ? 'failed' : 'pending'),
      ...releaseLeaseFields,
      lastError: code,
      nextAttemptAt: delaySeconds === null ? null : sql`now() + make_interval(secs => ${delaySeconds})`,
    })
    .where(heldSetup(orgId, leaseToken))
    .returning({ id: t.id })
  if (updated.length === 0) return { kind: 'lost' }
  return delaySeconds === null ? { kind: 'failed' } : { kind: 'retry', delaySeconds }
}

// For a setup that crashed on its last attempt, so nobody recorded a failure.
export async function failExhaustedSetup(db: CatalogDb, orgId: string): Promise<boolean> {
  const updated = await db
    .update(t)
    .set({
      ...moveTo('failed'),
      ...releaseLeaseFields,
      nextAttemptAt: null,
      lastError: sql`coalesce(${t.lastError}, 'attempt_crashed')`,
    })
    .where(
      and(
        eq(t.orgId, orgId),
        inArray(t.status, ['pending', 'provisioning']),
        sql`${t.attempts} >= ${MAX_ATTEMPTS}`,
        leaseIsFree,
      ),
    )
    .returning({ id: t.id })
  return updated.length === 1
}

// ── Try again ───────────────────────────────────────────────────────────────

// When the next customer retry is allowed, or null when it is allowed now.
export async function getRetryAvailableAt(db: CatalogDb, orgId: string): Promise<Date | null> {
  const events = await db
    .select({ createdAt: provisioningEvents.createdAt })
    .from(provisioningEvents)
    .where(
      and(
        eq(provisioningEvents.orgId, orgId),
        eq(provisioningEvents.event, 'manual_retry'),
        gt(provisioningEvents.createdAt, minutesAgo(24 * 60)),
      ),
    )
    .orderBy(desc(provisioningEvents.createdAt))
    .limit(MANUAL_RETRY_LIMIT)
  if (events.length === 0) return null

  let availableAt = events[0].createdAt.getTime() + MANUAL_RETRY_GAP_MS
  if (events.length === MANUAL_RETRY_LIMIT) {
    availableAt = Math.max(availableAt, events[MANUAL_RETRY_LIMIT - 1].createdAt.getTime() + DAY_MS)
  }
  return availableAt > Date.now() ? new Date(availableAt) : null
}

// Moves `failed` to `pending` and writes the event in one statement, so two
// presses together count once: the second waits for the first one's row lock,
// then sees the status is no longer `failed`.
export async function retryFailedSetup(db: CatalogDb, orgId: string, by: 'customer' | 'operator'): Promise<boolean> {
  const withinLimits: SQL =
    by === 'operator'
      ? sql`true`
      : sql`(
          select count(*) < ${MANUAL_RETRY_LIMIT}
            and coalesce(max(created_at) <= now() - interval '10 minutes', true)
          from provisioning_events
          where org_id = ${orgId} and event = 'manual_retry' and created_at > now() - interval '24 hours'
        )`
  const result = await db.execute(sql`
    with moved as (
      update tenant_projects
      set status = 'pending', status_changed_at = now(), attempts = 0, next_attempt_at = now(), updated_at = now()
      where org_id = ${orgId} and status = 'failed'
        and (lease_expires_at is null or lease_expires_at < now())
        and ${withinLimits}
      returning org_id
    )
    insert into provisioning_events (org_id, event)
    select org_id, ${by === 'operator' ? 'operator_retry' : 'manual_retry'} from moved
    returning org_id`)
  return result.rows.length === 1
}

// ── Clerk changes ───────────────────────────────────────────────────────────

export async function renameOrganization(db: CatalogDb, orgId: string, name: string): Promise<boolean> {
  const updated = await db
    .update(orgs)
    .set({ name })
    .where(and(eq(orgs.clerkOrgId, orgId), sql`${orgs.name} <> ${name}`))
    .returning({ id: orgs.id })
  return updated.length === 1
}

export async function fillCreator(db: CatalogDb, orgId: string, userId: string): Promise<boolean> {
  const updated = await db
    .update(t)
    .set({ createdByUserId: userId, updatedAt: now })
    .where(and(eq(t.orgId, orgId), isNull(t.createdByUserId)))
    .returning({ id: t.id })
  return updated.length === 1
}

// Locks a tenant because its organization is gone from Clerk. One that never
// got as far as a setup attempt has nothing to keep, so it goes straight to
// the `deleted` marker, as does an organization we never saw (its late
// `organization.created` then finds the marker and creates nothing). The lease
// fields stay, so a setup in progress can still save the project id it made.
// Safe to repeat: `delete_after` never moves once set.
export async function lockTenant(db: CatalogDb, orgId: string): Promise<{ row: TenantRow; changed: boolean }> {
  const nothingToKeep = sql`${t.neonProjectId} is null and ${t.attempts} = 0`
  const [, inserted, updated] = await db.batch([
    db.execute(sql`select pg_advisory_xact_lock(${ADMISSION_LOCK_KEY})`),
    db
      .insert(t)
      .values({ orgId, neonProjectName: projectNameFor(orgId), r2Prefix: r2PrefixFor(orgId), status: 'deleted' })
      .onConflictDoNothing({ target: t.orgId })
      .returning({ id: t.id }),
    db
      .update(t)
      .set({
        status: sql`(case when ${nothingToKeep} then 'deleted' else 'pending_deletion' end)::provisioning_status`,
        deleteAfter: sql`case when ${nothingToKeep} then null else now() + interval '30 days' end`,
        statusChangedAt: now,
        restorePausedAt: null,
        updatedAt: now,
      })
      .where(and(eq(t.orgId, orgId), notInArray(t.status, ['pending_deletion', 'deleted'])))
      .returning({ id: t.id }),
  ])
  const row = await getTenant(db, orgId)
  if (!row) throw new Error(`Lock left no tenant row for ${orgId}`)
  return { row, changed: inserted.length + updated.length > 0 }
}

// ── operator lease: unlock, purge, restore ──────────────────────────────────

export async function claimLease(
  db: CatalogDb,
  orgId: string,
  expected: { statuses: TenantStatus[]; onlyDue?: boolean },
): Promise<TenantRow | null> {
  const [row] = await db
    .update(t)
    .set({ leaseToken: crypto.randomUUID(), leaseExpiresAt: leaseExpiry, updatedAt: now })
    .where(
      and(
        eq(t.orgId, orgId),
        inArray(t.status, expected.statuses),
        leaseIsFree,
        expected.onlyDue ? lte(t.deleteAfter, now) : undefined,
      ),
    )
    .returning()
  return row ?? null
}

export async function renewLease(db: CatalogDb, orgId: string, leaseToken: string): Promise<boolean> {
  const updated = await db
    .update(t)
    .set({ leaseExpiresAt: leaseExpiry })
    .where(and(eq(t.orgId, orgId), eq(t.leaseToken, leaseToken)))
    .returning({ id: t.id })
  return updated.length === 1
}

export async function releaseLease(db: CatalogDb, orgId: string, leaseToken: string): Promise<void> {
  await db
    .update(t)
    .set({ ...releaseLeaseFields, updatedAt: now })
    .where(and(eq(t.orgId, orgId), eq(t.leaseToken, leaseToken)))
}

// Undoes a lock. A tenant whose setup never finished goes back to `pending`.
export async function unlockTenant(db: CatalogDb, orgId: string, leaseToken: string): Promise<TenantStatus | null> {
  const finished = sql`(${t.neonProjectId} is not null and ${t.encryptedConnectionString} is not null)`
  const [row] = await db
    .update(t)
    .set({
      status: sql`(case when ${finished} then 'active' else 'pending' end)::provisioning_status`,
      attempts: sql`case when ${finished} then ${t.attempts} else 0 end`,
      nextAttemptAt: sql`case when ${finished} then null else now() end`,
      statusChangedAt: now,
      deleteAfter: null,
      updatedAt: now,
      ...releaseLeaseFields,
    })
    .where(and(eq(t.orgId, orgId), eq(t.leaseToken, leaseToken), eq(t.status, 'pending_deletion')))
    .returning({ status: t.status })
  return row?.status ?? null
}

// The last step of a purge: the row stays as a marker, with nothing in it that
// could reach a database.
export async function markPurged(db: CatalogDb, orgId: string, leaseToken: string): Promise<boolean> {
  const updated = await db
    .update(t)
    .set({
      ...moveTo('deleted'),
      ...releaseLeaseFields,
      neonProjectId: null,
      encryptedConnectionString: null,
      smsWebhookKey: null,
      nextAttemptAt: null,
      deleteAfter: null,
    })
    .where(and(eq(t.orgId, orgId), eq(t.leaseToken, leaseToken), eq(t.status, 'pending_deletion')))
    .returning({ id: t.id })
  return updated.length === 1
}

// Which of these Neon projects belong to a different organization's row.
export async function projectsOwnedByOthers(db: CatalogDb, orgId: string, projectIds: string[]): Promise<Set<string>> {
  if (projectIds.length === 0) return new Set()
  const rows = await db
    .select({ id: t.neonProjectId })
    .from(t)
    .where(and(inArray(t.neonProjectId, projectIds), sql`${t.orgId} <> ${orgId}`))
  return new Set(rows.flatMap((row) => (row.id ? [row.id] : [])))
}

export async function setSchemaVersion(db: CatalogDb, orgId: string, schemaVersion: number): Promise<void> {
  await db.update(t).set({ schemaVersion, updatedAt: now }).where(eq(t.orgId, orgId))
}

// ── restore ─────────────────────────────────────────────────────────────────

export async function pauseForRestore(db: CatalogDb, orgId: string, leaseToken: string): Promise<Date | null> {
  const [row] = await db
    .update(t)
    .set({ ...moveTo('suspended'), restorePausedAt: now })
    .where(and(eq(t.orgId, orgId), eq(t.leaseToken, leaseToken), eq(t.status, 'active')))
    .returning({ pausedAt: t.restorePausedAt })
  return row?.pausedAt ?? null
}

// Only ever ends a pause that a restore started.
export async function endRestorePause(db: CatalogDb, orgId: string, leaseToken: string): Promise<boolean> {
  const updated = await db
    .update(t)
    .set({ ...moveTo('active'), restorePausedAt: null })
    .where(
      and(
        eq(t.orgId, orgId),
        eq(t.leaseToken, leaseToken),
        eq(t.status, 'suspended'),
        isNotNull(t.restorePausedAt),
      ),
    )
    .returning({ id: t.id })
  return updated.length === 1
}

export class RestoreConflictError extends Error {
  constructor(detail: string) {
    super(`Restore stopped, nothing was moved: ${detail}`)
    this.name = 'RestoreConflictError'
  }
}

type RestoreSide = { orgId: string; leaseToken: string }
type InteractiveTx = Pick<PgDatabase<PgQueryResultHKT>, 'select' | 'update' | 'insert'>

// Swaps the databases of two tenants. Must run inside one interactive
// transaction (the caller opens it): the rows are locked, checked again, and
// any surprise throws, which rolls everything back. A delete that arrived
// during the pause therefore wins.
export async function swapDatabasesForRestore(
  tx: InteractiveTx,
  input: {
    from: RestoreSide
    to: RestoreSide & { expectedStatus: TenantStatus }
    // Connection strings are tied to their organization id, so each one is
    // encrypted again for the row it moves to.
    reencrypt: (stored: string, fromOrgId: string, toOrgId: string) => Promise<string>
  },
): Promise<{ replacedDatabase: boolean }> {
  const rows = await tx
    .select()
    .from(t)
    .where(inArray(t.orgId, [input.from.orgId, input.to.orgId]))
    .orderBy(asc(t.orgId))
    .for('update')
  const from = rows.find((row) => row.orgId === input.from.orgId)
  const to = rows.find((row) => row.orgId === input.to.orgId)

  if (!from || !to) throw new RestoreConflictError('a tenant row is missing')
  if (from.leaseToken !== input.from.leaseToken || to.leaseToken !== input.to.leaseToken) {
    throw new RestoreConflictError('the lease was lost')
  }
  if (from.status !== 'pending_deletion') throw new RestoreConflictError(`${from.orgId} is now ${from.status}`)
  if (to.status !== input.to.expectedStatus) throw new RestoreConflictError(`${to.orgId} is now ${to.status}`)
  if (to.status === 'suspended' && to.restorePausedAt === null) {
    throw new RestoreConflictError(`${to.orgId} was suspended by hand`)
  }
  if (!from.neonProjectId || !from.encryptedConnectionString) {
    throw new RestoreConflictError(`${from.orgId} has no stored database`)
  }

  const keptConnection = await input.reencrypt(from.encryptedConnectionString, from.orgId, to.orgId)
  const otherConnection = to.encryptedConnectionString
    ? await input.reencrypt(to.encryptedConnectionString, to.orgId, from.orgId)
    : null
  const replacedDatabase = to.neonProjectId !== null

  // Unique columns first, or the swap would collide with itself.
  await tx
    .update(t)
    .set({ neonProjectId: null, encryptedConnectionString: null, smsWebhookKey: null })
    .where(inArray(t.orgId, [from.orgId, to.orgId]))

  await tx
    .update(t)
    .set({
      ...moveTo('active'),
      ...releaseLeaseFields,
      neonProjectId: from.neonProjectId,
      neonProjectName: from.neonProjectName,
      region: from.region,
      encryptedConnectionString: keptConnection,
      schemaVersion: from.schemaVersion,
      r2Prefix: from.r2Prefix,
      smsWebhookKey: from.smsWebhookKey,
      restorePausedAt: null,
      nextAttemptAt: null,
      lastError: null,
    })
    .where(eq(t.orgId, to.orgId))

  await tx
    .update(t)
    .set({
      ...moveTo(replacedDatabase ? 'pending_deletion' : 'deleted'),
      ...releaseLeaseFields,
      neonProjectId: to.neonProjectId,
      neonProjectName: to.neonProjectName,
      region: to.region,
      encryptedConnectionString: otherConnection,
      schemaVersion: to.schemaVersion,
      r2Prefix: to.r2Prefix,
      smsWebhookKey: to.smsWebhookKey,
      deleteAfter: replacedDatabase ? sql`now() + interval '30 days'` : null,
    })
    .where(eq(t.orgId, from.orgId))

  await tx.insert(provisioningEvents).values([
    { orgId: to.orgId, event: 'restored', detail: `from ${from.orgId}` },
    { orgId: from.orgId, event: 'database_moved', detail: `to ${to.orgId}` },
  ])
  return { replacedDatabase }
}

// ── lists for the sweep and the operator ────────────────────────────────────

// A lost queue message (pending long after it was due) or a crash (the lease
// ran out while provisioning).
const isStuck = or(
  and(eq(t.status, 'pending'), leaseIsFree, or(isNull(t.nextAttemptAt), lt(t.nextAttemptAt, minutesAgo(5)))),
  and(eq(t.status, 'provisioning'), leaseIsFree),
)!

export async function listStuckOrgIds(db: CatalogDb, limit: number): Promise<string[]> {
  const rows = await db.select({ orgId: t.orgId }).from(t).where(isStuck).orderBy(asc(t.updatedAt)).limit(limit)
  return rows.map((row) => row.orgId)
}

export type AlertKind = 'failed' | 'held' | 'auth_rejected' | 'dead_letter'

export interface AlertSubject {
  orgId: string
  name: string | null
  status: TenantStatus
  lastError: string | null
  heldReason: string | null
}

const alertSubject = {
  orgId: t.orgId,
  name: orgs.name,
  status: t.status,
  lastError: t.lastError,
  heldReason: t.heldReason,
}

const wasRejectedByNeon = sql`${t.lastError} ~ '^neon_.*_(401|403)$'`
export const isRejectedByNeon = (code: string | null) => /^neon_.*_(401|403)$/.test(code ?? '')

// `failed` and `held` are told once per change of status, the other two at
// most once a day.
function alertIsMissing(kind: AlertKind): SQL {
  const since = kind === 'failed' || kind === 'held' ? sql`${t.statusChangedAt}` : sql`now() - interval '24 hours'`
  return sql`not exists (
    select 1 from ${provisioningEvents}
    where ${provisioningEvents.orgId} = ${t.orgId} and ${provisioningEvents.event} = 'alert_sent'
      and ${provisioningEvents.detail} = ${kind} and ${provisioningEvents.createdAt} >= ${since}
  )`
}

// The tenant to alert about, or null when that alert has already been sent.
export async function findAlertSubject(db: CatalogDb, orgId: string, kind: AlertKind): Promise<AlertSubject | null> {
  const [row] = await db
    .select(alertSubject)
    .from(t)
    .leftJoin(orgs, eq(orgs.clerkOrgId, t.orgId))
    .where(and(eq(t.orgId, orgId), alertIsMissing(kind)))
    .limit(1)
  return row ?? null
}

export async function listMissingAlerts(
  db: CatalogDb,
  limit: number,
): Promise<Array<{ kind: AlertKind; subject: AlertSubject }>> {
  // Leaves a few minutes for whoever changed the status to send its own alert,
  // so the two never send the same email twice.
  const settled = lt(t.updatedAt, minutesAgo(5))
  const load = (kind: AlertKind, where: SQL | undefined) =>
    db
      .select(alertSubject)
      .from(t)
      .leftJoin(orgs, eq(orgs.clerkOrgId, t.orgId))
      .where(and(where, settled, alertIsMissing(kind)))
      .orderBy(asc(t.statusChangedAt))
      .limit(limit)

  const [failed, held, rejected] = await db.batch([
    load('failed', eq(t.status, 'failed')),
    load('held', eq(t.status, 'held')),
    load('auth_rejected', and(inArray(t.status, ['pending', 'provisioning']), wasRejectedByNeon)),
  ])
  return [
    ...failed.map((subject) => ({ kind: 'failed' as const, subject })),
    ...held.map((subject) => ({ kind: 'held' as const, subject })),
    ...rejected.map((subject) => ({ kind: 'auth_rejected' as const, subject })),
  ].slice(0, limit)
}

const isDue = and(eq(t.status, 'pending_deletion'), lte(t.deleteAfter, now))!

export interface DueDeletion {
  orgId: string
  name: string | null
  deleteAfter: Date | null
}

// Every tenant due for deletion, but only when at least one of them has had no
// reminder in the last 7 days. Otherwise an empty list.
export async function listDueDeletionsToRemind(db: CatalogDb): Promise<DueDeletion[]> {
  const rows = await db
    .select({
      orgId: t.orgId,
      name: orgs.name,
      deleteAfter: t.deleteAfter,
      reminded: sql<boolean>`exists (
        select 1 from ${provisioningEvents}
        where ${provisioningEvents.orgId} = ${t.orgId} and ${provisioningEvents.event} = 'deletion_reminder_sent'
          and ${provisioningEvents.createdAt} > now() - interval '7 days'
      )`,
    })
    .from(t)
    .leftJoin(orgs, eq(orgs.clerkOrgId, t.orgId))
    .where(isDue)
    .orderBy(asc(t.deleteAfter))
  if (rows.every((row) => row.reminded)) return []
  return rows.map(({ orgId, name, deleteAfter }) => ({ orgId, name, deleteAfter }))
}

export async function recordDeletionReminders(db: CatalogDb, orgIds: string[]): Promise<void> {
  await db.insert(provisioningEvents).values(orgIds.map((orgId) => ({ orgId, event: 'deletion_reminder_sent' })))
}

export interface AttentionRow extends AlertSubject {
  attempts: number
  statusChangedAt: Date
  deleteAfter: Date | null
}

// What the operator command's `list` shows: held, failed, stuck, due, and a
// tenant left paused by a restore that stopped.
export async function listNeedingAttention(db: CatalogDb): Promise<AttentionRow[]> {
  return db
    .select({ ...alertSubject, attempts: t.attempts, statusChangedAt: t.statusChangedAt, deleteAfter: t.deleteAfter })
    .from(t)
    .leftJoin(orgs, eq(orgs.clerkOrgId, t.orgId))
    .where(or(inArray(t.status, ['held', 'failed']), isStuck, isDue, isNotNull(t.restorePausedAt)))
    .orderBy(asc(t.statusChangedAt))
}

export async function listAllTenants(
  db: CatalogDb,
): Promise<Array<{ orgId: string; createdByUserId: string | null; name: string | null }>> {
  return db
    .select({ orgId: t.orgId, createdByUserId: t.createdByUserId, name: orgs.name })
    .from(t)
    .leftJoin(orgs, eq(orgs.clerkOrgId, t.orgId))
    .where(sql`${t.status} <> 'deleted'`)
    .orderBy(asc(t.createdAt))
}
