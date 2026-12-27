// One attempt at setting up a tenant's database, shared by the queue consumer
// and the operator command (spec 0006, "One setup attempt"). Every step can be
// repeated: the next attempt picks up from what the catalog and Neon already
// hold, so one organization never ends with two projects.
//
// Plain fetch and Drizzle only, no Workers APIs, so scripts can run it too.

import { neon } from '@neondatabase/serverless'
import { encryptConnectionString, KeyringError, parseKeyring } from './crypto'
import {
  createNeonProject,
  findProjectsByName,
  getConnectionUri,
  getDefaultBranchId,
  getTenantDatabase,
  NeonApiError,
} from './neon-api'
import { applyPendingMigrations, type TenantMigrationFile } from './run-migration'
import {
  type CatalogDb,
  claimSetup,
  failExhaustedSetup,
  finishSetup,
  getTenant,
  leaseIsLive,
  logEvent,
  MAX_ATTEMPTS,
  projectNameFor,
  recordFailedAttempt,
  saveProjectId,
  type TenantRow,
} from './tenant-lifecycle'

// No step starts after this long. With the longest single step at about a
// minute, an attempt always ends before its 10 minute lease.
const LAST_STEP_START_MS = 5 * 60_000
const MIGRATION_TIMEOUT_MS = 60_000
const CONNECT_TRIES = 5
const CONNECT_GAP_MS = 3_000
const CONNECT_TIMEOUT_MS = 10_000
// A message that arrives slightly early waits for its turn instead of being dropped.
const EARLY_MESSAGE_WINDOW_MS = 60_000

// The most outside requests one attempt makes besides one per migration: claim
// (1), event (1), find the project (1), its connection details (3), save the id
// (1), wait for the database (5), the migrations table (2), finish or fail (1),
// event (1), and an alert with its lookup and its event (3). The Workers free
// plan allows 50 per run. tenant-setup.test.ts fails when the migrations bring
// the total past 45.
export const SETUP_REQUEST_OVERHEAD = 19

export interface SetupDeps {
  catalogDb: CatalogDb
  neonApiKey: string
  // Raw TENANT_CONN_KEYRING. Checked before Neon is touched.
  keyring: string | undefined
  region: string
  migrations: TenantMigrationFile[]
  sleep?: (ms: number) => Promise<void>
}

export type SetupOutcome =
  | { kind: 'active' }
  // This attempt failed. `code` is the stored error code.
  | { kind: 'retry'; delaySeconds: number; code: string }
  | { kind: 'failed'; code: string }
  // Nothing was attempted, but the attempt is due in a moment.
  | { kind: 'early'; delaySeconds: number }
  // Nothing to do: not due, someone else is on it, already done, or deleted meanwhile.
  | { kind: 'skipped' }

class SetupError extends Error {
  readonly code: string
  constructor(code: string, options?: { cause?: unknown }) {
    super(code, options)
    this.name = 'SetupError'
    this.code = code
  }
}

// A fixed code. Never the message of an unknown error, which could quote a
// connection string.
function codeOf(err: unknown): string {
  if (err instanceof SetupError || err instanceof NeonApiError) return err.code
  if (err instanceof KeyringError) return 'keyring_invalid'
  return 'unexpected_error'
}

export async function runSetupAttempt(deps: SetupDeps, orgId: string): Promise<SetupOutcome> {
  const { catalogDb } = deps
  const claimed = await claimSetup(catalogDb, orgId)
  if (!claimed?.leaseToken) return explainMissedClaim(catalogDb, orgId)

  const { leaseToken, attempts: attempt } = claimed
  await logEvent(catalogDb, orgId, 'provisioning_started', `attempt ${attempt}`)

  let code: string
  try {
    const finished = await setUp(deps, claimed, leaseToken)
    if (!finished) return { kind: 'skipped' }
    await logEvent(catalogDb, orgId, 'provisioning_completed')
    return { kind: 'active' }
  } catch (err) {
    code = codeOf(err)
    // Name only: a driver message could carry connection details.
    console.error(`[tenant-setup] ${orgId} attempt ${attempt}: ${code} (${err instanceof Error ? err.name : 'error'})`)
  }

  const recorded = await recordFailedAttempt(catalogDb, orgId, leaseToken, attempt, code)
  if (recorded.kind === 'lost') return { kind: 'skipped' }
  await logEvent(catalogDb, orgId, 'provisioning_failed', code)
  return recorded.kind === 'failed'
    ? { kind: 'failed', code }
    : { kind: 'retry', delaySeconds: recorded.delaySeconds, code }
}

async function explainMissedClaim(catalogDb: CatalogDb, orgId: string): Promise<SetupOutcome> {
  const row = await getTenant(catalogDb, orgId)
  if (!row || (row.status !== 'pending' && row.status !== 'provisioning')) return { kind: 'skipped' }

  if (row.attempts >= MAX_ATTEMPTS && !leaseIsLive(row)) {
    const failed = await failExhaustedSetup(catalogDb, orgId)
    if (!failed) return { kind: 'skipped' }
    await logEvent(catalogDb, orgId, 'provisioning_failed', row.lastError ?? 'attempt_crashed')
    return { kind: 'failed', code: row.lastError ?? 'attempt_crashed' }
  }

  if (row.status === 'pending' && !leaseIsLive(row) && row.nextAttemptAt) {
    const waitMs = row.nextAttemptAt.getTime() - Date.now()
    if (waitMs <= EARLY_MESSAGE_WINDOW_MS) {
      return { kind: 'early', delaySeconds: Math.max(1, Math.ceil(waitMs / 1000)) }
    }
  }
  return { kind: 'skipped' }
}

// Returns false when the tenant was deleted, or the lease lost, on the way.
async function setUp(deps: SetupDeps, row: TenantRow, leaseToken: string): Promise<boolean> {
  const { catalogDb, neonApiKey } = deps
  const { orgId } = row
  const startedAt = Date.now()
  const checkTime = () => {
    if (Date.now() - startedAt > LAST_STEP_START_MS) throw new SetupError('attempt_out_of_time')
  }

  // Before Neon, so a bad keyring can never leave a project behind.
  const keyring = parseKeyring(deps.keyring)

  let projectId = row.neonProjectId
  let connectionUri: string | null = null
  if (!projectId) {
    const name = projectNameFor(orgId)
    const matches = await findProjectsByName(neonApiKey, name)
    if (matches.length > 1) throw new SetupError('duplicate_projects')

    if (matches.length === 1) {
      projectId = matches[0].id
    } else {
      checkTime()
      const created = await createNeonProject(neonApiKey, name, deps.region)
      projectId = created.projectId
      connectionUri = created.connectionUri
    }
    const status = await saveProjectId(catalogDb, orgId, leaseToken, {
      id: projectId,
      region: matches.length === 0 ? deps.region : undefined,
    })
    if (status !== 'provisioning') return false
  }

  if (!connectionUri) {
    checkTime()
    const branchId = await getDefaultBranchId(neonApiKey, projectId)
    checkTime()
    const database = await getTenantDatabase(neonApiKey, projectId, branchId)
    checkTime()
    connectionUri = await getConnectionUri(neonApiKey, projectId, {
      branchId,
      databaseName: database.name,
      roleName: database.ownerName,
    })
  }

  await waitForDatabase(connectionUri, deps.sleep ?? defaultSleep, checkTime)

  try {
    await applyPendingMigrations(connectionUri, deps.migrations, {
      timeoutMs: MIGRATION_TIMEOUT_MS,
      beforeEach: checkTime,
    })
  } catch (err) {
    if (err instanceof SetupError) throw err
    throw new SetupError('migration_failed', { cause: err })
  }

  checkTime()
  return finishSetup(catalogDb, orgId, leaseToken, {
    encryptedConnectionString: await encryptConnectionString(connectionUri, keyring, orgId),
    schemaVersion: deps.migrations.length,
  })
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// A new project's compute can refuse its first connections.
async function waitForDatabase(
  connectionUri: string,
  sleep: (ms: number) => Promise<void>,
  checkTime: () => void,
): Promise<void> {
  for (let tryNumber = 1; ; tryNumber++) {
    checkTime()
    try {
      await neon(connectionUri, { fetchOptions: { signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS) } }).query('select 1')
      return
    } catch (err) {
      if (tryNumber === CONNECT_TRIES) throw new SetupError('database_unreachable', { cause: err })
      await sleep(CONNECT_GAP_MS)
    }
  }
}
