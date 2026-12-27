// What each `tenant:admin` action does (docs/specs/0006, "Operator command").
//
// Every change to a tenant's row goes through src/worker/lib/tenant-lifecycle.ts,
// the same functions the Worker uses. Everything outside (Clerk, the question to
// the operator, the clock) comes in through `AdminDeps`, so the tests can run
// these against a real Postgres. See docs/runbooks/tenant-lifecycle.md.

import { neon } from '@neondatabase/serverless'
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/neon-http'
import { smsSettings } from '../../drizzle/tenant/schema'
import {
  decryptConnectionString,
  decryptSecret,
  encryptConnectionString,
  encryptSecret,
  type Keyring,
  parseKeyring,
  SecretDecryptError,
  type SecretPurpose,
} from '../../src/worker/lib/crypto'
import { deleteNeonProject, findProjectsByName } from '../../src/worker/lib/neon-api'
import { applyPendingMigrations, type TenantMigrationFile } from '../../src/worker/lib/run-migration'
import {
  admitOrganization,
  approveOrganization,
  type CatalogDb,
  claimLease,
  endRestorePause,
  fillCreator,
  getOrgName,
  getTenant,
  leaseIsLive,
  listAllTenants,
  listNeedingAttention,
  lockTenant,
  logEvent,
  markPurged,
  pauseForRestore,
  projectNameFor,
  projectsOwnedByOthers,
  refuseOrganization,
  releaseLease,
  renameOrganization,
  renewLease,
  retryFailedSetup,
  setSchemaVersion,
  swapDatabasesForRestore,
  type TenantRow,
  type TenantStatus,
  unlockTenant,
} from '../../src/worker/lib/tenant-lifecycle'
import { runSetupAttempt } from '../../src/worker/lib/tenant-setup'

// Much longer than the 60 seconds the Worker remembers a connection, so by then no request can still
// be writing to the database that is about to be swapped out.
const PAUSE_BEFORE_SWAP_MS = 6 * 60_000
const LEASE_RENEW_MS = 2 * 60_000

type SwapTransaction = Parameters<typeof swapDatabasesForRestore>[0]

export interface ClerkOrganization {
  name: string
  createdBy: string | null
}

export interface AdminDeps {
  catalogDb: CatalogDb
  // Runs `work` in one interactive transaction on the catalog.
  transaction: <T>(work: (tx: SwapTransaction) => Promise<T>) => Promise<T>
  neonApiKey: string
  // Raw TENANT_CONN_KEYRING.
  keyring: string | undefined
  region: string
  migrations: TenantMigrationFile[]
  // Null when Clerk says the organization does not exist. Any other problem throws.
  getOrganization: (orgId: string) => Promise<ClerkOrganization | null>
  // Shows the question and returns what was typed.
  ask: (question: string) => Promise<string>
  log: (line: string) => void
  sleep: (ms: number) => Promise<void>
}

// The action stopped on purpose. The message is safe to print.
export class AdminStop extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AdminStop'
  }
}

async function requireTenant(deps: AdminDeps, orgId: string): Promise<TenantRow> {
  const row = await getTenant(deps.catalogDb, orgId)
  if (!row) throw new AdminStop(`There is no tenant for ${orgId}.`)
  return row
}

async function confirmByName(deps: AdminDeps, orgId: string, what: string): Promise<void> {
  const name = (await getOrgName(deps.catalogDb, orgId)) ?? orgId
  const typed = await deps.ask(`${what}\nType ${JSON.stringify(name)} to go on: `)
  if (typed.trim() !== name.trim()) throw new AdminStop('That does not match. Nothing was changed.')
}

// ── setup ───────────────────────────────────────────────────────────────────

async function runSetup(deps: AdminDeps, orgId: string): Promise<void> {
  deps.log(`Setting up the database for ${orgId}. This can take a few minutes.`)
  const outcome = await runSetupAttempt(deps, orgId)
  switch (outcome.kind) {
    case 'active':
      return deps.log(`Done. ${orgId} is active.`)
    case 'retry':
      throw new AdminStop(`This attempt failed (${outcome.code}). The Worker tries again within the next hour.`)
    case 'failed':
      throw new AdminStop(`Setup failed for good (${outcome.code}). Fix the cause, then run \`retry\`.`)
    default: {
      const row = await getTenant(deps.catalogDb, orgId)
      return deps.log(`Nothing to run. ${orgId} is ${row?.status ?? 'gone'}, perhaps the Worker is already on it.`)
    }
  }
}

export async function start(deps: AdminDeps, orgId: string): Promise<void> {
  const existing = await getTenant(deps.catalogDb, orgId)
  if (existing) throw new AdminStop(`${orgId} already has a tenant, with status ${existing.status}.`)
  const organization = await deps.getOrganization(orgId)
  if (!organization) throw new AdminStop(`Clerk has no organization ${orgId}.`)

  const row = await admitOrganization(deps.catalogDb, {
    orgId,
    name: organization.name,
    createdByUserId: organization.createdBy,
    region: deps.region,
  })
  if (row.status === 'held') return deps.log(`${orgId} is held (${row.heldReason}). Run \`approve\` or \`refuse\`.`)
  await runSetup(deps, orgId)
}

export async function approve(deps: AdminDeps, orgId: string): Promise<void> {
  if (!(await approveOrganization(deps.catalogDb, orgId))) {
    throw new AdminStop(`${orgId} is ${(await requireTenant(deps, orgId)).status}, so there is nothing to approve.`)
  }
  await logEvent(deps.catalogDb, orgId, 'approved')
  await runSetup(deps, orgId)
}

export async function refuse(deps: AdminDeps, orgId: string): Promise<void> {
  if (!(await refuseOrganization(deps.catalogDb, orgId))) {
    throw new AdminStop(`${orgId} is ${(await requireTenant(deps, orgId)).status}, not held.`)
  }
  await logEvent(deps.catalogDb, orgId, 'refused')
  deps.log(`${orgId} is refused. You can still \`approve\` it later.`)
}

export async function retry(deps: AdminDeps, orgId: string): Promise<void> {
  if (!(await retryFailedSetup(deps.catalogDb, orgId, 'operator'))) {
    throw new AdminStop(`${orgId} is ${(await requireTenant(deps, orgId)).status}, not failed.`)
  }
  await runSetup(deps, orgId)
}

// ── lists ───────────────────────────────────────────────────────────────────

export const list = (deps: AdminDeps) => listNeedingAttention(deps.catalogDb)

export async function sync(deps: AdminDeps): Promise<void> {
  let changed = 0
  for (const tenant of await listAllTenants(deps.catalogDb)) {
    const organization = await deps.getOrganization(tenant.orgId)
    if (!organization) {
      deps.log(`${tenant.orgId} (${tenant.name ?? 'no name'}) is gone from Clerk. Run \`lock\` if that is right.`)
      continue
    }
    const filled =
      !!organization.createdBy && (await fillCreator(deps.catalogDb, tenant.orgId, organization.createdBy))
    const renamed = await renameOrganization(deps.catalogDb, tenant.orgId, organization.name)
    if (filled) deps.log(`${tenant.orgId}: creator filled in.`)
    if (renamed) deps.log(`${tenant.orgId}: renamed to ${organization.name}.`)
    if (filled || renamed) changed++
  }
  deps.log(`Done. ${changed} tenant(s) changed.`)
}

// ── lock and unlock ─────────────────────────────────────────────────────────

export async function lock(deps: AdminDeps, orgId: string, options: { force: boolean }): Promise<void> {
  // Unlike the webhook, an unknown id here is most likely a typing mistake.
  const { status } = await requireTenant(deps, orgId)
  if (status === 'pending_deletion' || status === 'deleted') throw new AdminStop(`${orgId} is already ${status}.`)
  if (!options.force && (await deps.getOrganization(orgId))) {
    throw new AdminStop(`${orgId} still exists in Clerk. Delete it there, or add --force to lock it anyway.`)
  }
  await confirmByName(deps, orgId, `This locks everyone out of ${orgId}. Its database is kept for 30 days.`)

  const { row, changed } = await lockTenant(deps.catalogDb, orgId)
  if (changed) await logEvent(deps.catalogDb, orgId, 'operator_locked', row.status)
  deps.log(
    row.status === 'deleted'
      ? `${orgId} had no database, so it is marked deleted.`
      : `${orgId} is locked. You can delete its database after ${row.deleteAfter?.toISOString()}.`,
  )
  deps.log('Anyone still signed in loses access within 60 seconds.')
}

const tenantDbFor = (connectionUri: string) => drizzle(neon(connectionUri))

async function connectionOf(row: TenantRow, keyring: Keyring): Promise<string | null> {
  if (!row.encryptedConnectionString) return null
  return (await decryptConnectionString(row.encryptedConnectionString, keyring, row.orgId)).plaintext
}

export async function unlock(deps: AdminDeps, orgId: string): Promise<void> {
  const { catalogDb } = deps
  const keyring = parseKeyring(deps.keyring)
  const { status } = await requireTenant(deps, orgId)
  if (status !== 'pending_deletion') throw new AdminStop(`${orgId} is ${status}, not locked.`)
  if (!(await deps.getOrganization(orgId))) {
    throw new AdminStop(`Clerk has no organization ${orgId}. Create a new one and use \`restore\` instead.`)
  }

  const row = await claimLease(catalogDb, orgId, { statuses: ['pending_deletion'] })
  if (!row?.leaseToken) throw new AdminStop(`Something else is working on ${orgId}. Try again in 10 minutes.`)
  let unlocked: TenantStatus | null
  try {
    const connectionUri = await connectionOf(row, keyring)
    if (connectionUri) {
      // Locked tenants are skipped when migrations go out to everyone.
      await applyPendingMigrations(connectionUri, deps.migrations)
      await setSchemaVersion(catalogDb, orgId, deps.migrations.length)
      await checkSmsSecretsOpen(connectionUri, keyring, orgId)
    }
    unlocked = await unlockTenant(catalogDb, orgId, row.leaseToken)
  } finally {
    await releaseLease(catalogDb, orgId, row.leaseToken)
  }
  if (!unlocked) throw new AdminStop(`${orgId} changed meanwhile. Nothing was unlocked.`)
  await logEvent(catalogDb, orgId, 'operator_unlocked', unlocked)
  if (unlocked === 'pending') return runSetup(deps, orgId)
  deps.log(`${orgId} is active again.`)
}

async function checkSmsSecretsOpen(connectionUri: string, keyring: Keyring, orgId: string): Promise<void> {
  const [settings] = await tenantDbFor(connectionUri).select().from(smsSettings).limit(1)
  if (!settings) return
  try {
    await decryptSecret(settings.apiTokenEncrypted, keyring, orgId, 'sms_api_token')
    await decryptSecret(settings.webhookVerifyTokenEncrypted, keyring, orgId, 'sms_verify_token')
  } catch (err) {
    if (!(err instanceof SecretDecryptError)) throw err
    throw new AdminStop(
      `The SMS settings of ${orgId} do not open for it (${err.code}). ` +
        'A restore probably stopped halfway. Run that `restore` again to finish it.',
    )
  }
}

// ── purge ───────────────────────────────────────────────────────────────────

export async function purge(deps: AdminDeps, orgId: string): Promise<void> {
  const { catalogDb, neonApiKey } = deps
  const { status, deleteAfter } = await requireTenant(deps, orgId)
  if (status !== 'pending_deletion') throw new AdminStop(`${orgId} is ${status}, not waiting for deletion.`)
  if (!deleteAfter || deleteAfter.getTime() > Date.now()) {
    throw new AdminStop(`${orgId} is kept until ${deleteAfter?.toISOString() ?? 'an unknown date'}. Nothing was deleted.`)
  }
  await confirmByName(deps, orgId, `This deletes the database of ${orgId}, with every record in it.`)

  // Checks the status and the date once more, by the database's own clock.
  const row = await claimLease(catalogDb, orgId, { statuses: ['pending_deletion'], onlyDue: true })
  if (!row?.leaseToken) throw new AdminStop(`${orgId} changed, or something else is working on it. Nothing was deleted.`)
  try {
    // By name as well, to find a project whose id was lost in a crash.
    const matches = await findProjectsByName(neonApiKey, projectNameFor(orgId))
    const names = new Map(matches.map(({ id, name }) => [id, name]))
    if (row.neonProjectId && !names.has(row.neonProjectId)) names.set(row.neonProjectId, row.neonProjectName)
    const owned = await projectsOwnedByOthers(catalogDb, orgId, [...names.keys()])

    if (names.size === 0) deps.log('Neon has no project for this tenant.')
    for (const [id, name] of names) {
      if (owned.has(id)) {
        deps.log(`Kept ${name} (${id}): another tenant uses it.`)
        continue
      }
      // The lease must still be ours right before something is lost for good.
      if (!(await renewLease(catalogDb, orgId, row.leaseToken))) throw new AdminStop('The lease was lost. Run it again.')
      deps.log((await deleteNeonProject(neonApiKey, id)) ? `Deleted ${name} (${id}).` : `${name} (${id}) was already gone.`)
      await logEvent(catalogDb, orgId, 'project_deleted', id)
    }
    if (!(await markPurged(catalogDb, orgId, row.leaseToken))) throw new AdminStop('The lease was lost. Run it again.')
  } finally {
    await releaseLease(catalogDb, orgId, row.leaseToken)
  }
  await logEvent(catalogDb, orgId, 'purged')
  deps.log(`${orgId} is deleted. Neon can still recover a project for 7 days.`)
}

// ── restore ─────────────────────────────────────────────────────────────────

const RESTORE_TARGETS: TenantStatus[] = ['held', 'failed', 'pending', 'active', 'suspended']

export async function restore(deps: AdminDeps, fromOrgId: string, toOrgId: string): Promise<void> {
  const { catalogDb, log } = deps
  if (fromOrgId === toOrgId) throw new AdminStop('--from and --to are the same organization.')
  const keyring = parseKeyring(deps.keyring)
  checkRestoreSource(await requireTenant(deps, fromOrgId))
  if (!(await deps.getOrganization(toOrgId))) throw new AdminStop(`Clerk has no organization ${toOrgId}.`)
  const target = await requireTenant(deps, toOrgId)
  checkRestoreTarget(target)
  // An early look, so an obvious mistake does not lock anyone out for 6 minutes.
  if (target.status === 'active') await checkIsEmpty(target, keyring)

  const leases = new Leases(catalogDb)
  try {
    const from = await claimOrWait(deps, leases, fromOrgId, ['pending_deletion'])
    checkRestoreSource(from)
    const to = await claimOrWait(deps, leases, toOrgId, RESTORE_TARGETS)
    checkRestoreTarget(to)

    let pausedAt = to.restorePausedAt
    let expectedStatus = to.status
    if (to.status === 'active') {
      pausedAt = await pauseForRestore(catalogDb, toOrgId, to.leaseToken!)
      if (!pausedAt) throw new AdminStop(`${toOrgId} changed meanwhile. Nothing was moved.`)
      expectedStatus = 'suspended'
    }
    if (pausedAt) {
      const waitMs = pausedAt.getTime() + PAUSE_BEFORE_SWAP_MS - Date.now()
      if (waitMs > 0) {
        log(`${toOrgId} is paused. Waiting ${Math.ceil(waitMs / 60_000)} minute(s) for open sessions to end.`)
        await deps.sleep(waitMs)
      }
    }
    await checkIsEmpty(to, keyring)

    log(`Preparing the database kept from ${fromOrgId}.`)
    const keptUri = (await connectionOf(from, keyring))!
    await applyPendingMigrations(keptUri, deps.migrations)
    await setSchemaVersion(catalogDb, fromOrgId, deps.migrations.length)
    await moveSmsSecrets(keptUri, keyring, fromOrgId, toOrgId)

    const { replacedDatabase } = await deps.transaction((tx) =>
      swapDatabasesForRestore(tx, {
        from: { orgId: fromOrgId, leaseToken: from.leaseToken! },
        to: { orgId: toOrgId, leaseToken: to.leaseToken!, expectedStatus },
        reencrypt: async (stored, ownerId, newOwnerId) =>
          encryptConnectionString((await decryptConnectionString(stored, keyring, ownerId)).plaintext, keyring, newOwnerId),
      }),
    )
    log(`Done. ${toOrgId} now has the data of ${fromOrgId}.`)
    log(
      replacedDatabase
        ? `Its earlier empty database is kept under ${fromOrgId} for 30 days.`
        : `${fromOrgId} is marked deleted.`,
    )
  } finally {
    // Does nothing after a swap, which already cleared the pause and the leases.
    await leases.releaseAll(toOrgId)
  }
}

function checkRestoreSource(row: TenantRow): void {
  if (row.status !== 'pending_deletion') throw new AdminStop(`${row.orgId} is ${row.status}, not locked.`)
  if (!row.neonProjectId || !row.encryptedConnectionString) throw new AdminStop(`${row.orgId} has no kept database.`)
}

function checkRestoreTarget(row: TenantRow): void {
  if (!RESTORE_TARGETS.includes(row.status)) {
    throw new AdminStop(`${row.orgId} is ${row.status}, so nothing can be restored into it now.`)
  }
  if (row.status === 'suspended' && !row.restorePausedAt) throw new AdminStop(`${row.orgId} was suspended by hand.`)
}

// Leases the restore holds, renewed while it runs.
class Leases {
  private readonly held = new Map<string, string>()
  private readonly timer: ReturnType<typeof setInterval>
  private readonly db: CatalogDb

  constructor(db: CatalogDb) {
    this.db = db
    this.timer = setInterval(() => {
      // A missed renewal is fine. The swap checks that both leases are ours.
      for (const [orgId, token] of this.held) void renewLease(db, orgId, token).catch(() => undefined)
    }, LEASE_RENEW_MS)
  }

  async claim(orgId: string, statuses: TenantStatus[]): Promise<TenantRow | null> {
    const row = await claimLease(this.db, orgId, { statuses })
    if (row?.leaseToken) this.held.set(orgId, row.leaseToken)
    return row
  }

  async releaseAll(pausedOrgId: string): Promise<void> {
    clearInterval(this.timer)
    const token = this.held.get(pausedOrgId)
    if (token) await endRestorePause(this.db, pausedOrgId, token)
    for (const [orgId, token] of this.held) await releaseLease(this.db, orgId, token)
  }
}

// After a crash the old lease has to run out first, which takes up to 10 minutes.
async function claimOrWait(
  deps: AdminDeps,
  leases: Leases,
  orgId: string,
  statuses: TenantStatus[],
): Promise<TenantRow> {
  for (let tryNumber = 1; tryNumber <= 3; tryNumber++) {
    const claimed = await leases.claim(orgId, statuses)
    if (claimed) return claimed
    const row = await requireTenant(deps, orgId)
    if (!statuses.includes(row.status)) throw new AdminStop(`${orgId} is now ${row.status}. Nothing was moved.`)
    if (leaseIsLive(row)) {
      const waitMs = row.leaseExpiresAt!.getTime() - Date.now() + 1_000
      deps.log(`Something else holds ${orgId}. Waiting ${Math.ceil(waitMs / 60_000)} minute(s) for it to end.`)
      await deps.sleep(waitMs)
    }
  }
  throw new AdminStop(`Something else keeps working on ${orgId}. Try again later.`)
}

// Soft deleted rows count too. No stored connection means it was never active,
// so nobody can have written anything.
async function checkIsEmpty(row: TenantRow, keyring: Keyring): Promise<void> {
  const connectionUri = await connectionOf(row, keyring)
  if (!connectionUri) return
  const query = neon(connectionUri)
  for (const table of ['contacts', 'projects', 'accounts']) {
    const [exists] = await query.query('select to_regclass($1) is not null as yes', [`public.${table}`])
    if (!exists.yes) continue
    const [{ count }] = await query.query(`select count(*)::int as count from "${table}"`)
    if (count > 0) {
      throw new AdminStop(`${row.orgId} already holds ${count} row(s) in ${table}. Nothing was moved.`)
    }
  }
}

// The secrets are tied to an organization id. Accepts values an earlier run
// already moved, so a restore that stopped here can be run again.
async function moveSmsSecrets(connectionUri: string, keyring: Keyring, from: string, to: string): Promise<void> {
  const db = tenantDbFor(connectionUri)
  const [settings] = await db.select().from(smsSettings).limit(1)
  if (!settings) return

  const move = async (stored: string, purpose: SecretPurpose) => {
    const opened = await decryptSecret(stored, keyring, from, purpose).catch((err: unknown) => {
      if (err instanceof SecretDecryptError && err.code === 'auth_failed') return null
      throw err
    })
    if (opened) return encryptSecret(opened.plaintext, keyring, to, purpose)
    try {
      await decryptSecret(stored, keyring, to, purpose)
      return stored
    } catch (err) {
      if (!(err instanceof SecretDecryptError)) throw err
      throw new AdminStop(
        `The SMS settings open for neither ${from} nor ${to}. An earlier restore probably went to another organization.`,
      )
    }
  }
  const updated = await db
    .update(smsSettings)
    .set({
      apiTokenEncrypted: await move(settings.apiTokenEncrypted, 'sms_api_token'),
      webhookVerifyTokenEncrypted: await move(settings.webhookVerifyTokenEncrypted, 'sms_verify_token'),
    })
    .where(
      and(
        eq(smsSettings.id, settings.id),
        eq(smsSettings.apiTokenEncrypted, settings.apiTokenEncrypted),
        eq(smsSettings.webhookVerifyTokenEncrypted, settings.webhookVerifyTokenEncrypted),
      ),
    )
    .returning({ id: smsSettings.id })
  if (updated.length === 0) throw new AdminStop('The SMS settings changed meanwhile. Run it again.')
}
