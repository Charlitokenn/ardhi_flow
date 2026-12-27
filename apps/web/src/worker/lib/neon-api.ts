// Minimal wrapper around the Neon Management API — what provisioning, key
// rotation and the operator command need. Full reference: https://api-docs.neon.tech/reference/createproject
//
// Deliberately framework-agnostic (plain fetch, no Workers-only APIs) so the
// same function runs both inside the Worker's queue consumer and in the
// standalone Node CLI scripts (scripts/tenant-admin.ts, scripts/rotate-keys.ts).

const NEON_API_BASE = 'https://console.neon.tech/api/v2'

// Every call gives up after this long, so a setup attempt always ends before
// its lease does (spec 0006).
const NEON_TIMEOUT_MS = 20_000

export type NeonStep =
  | 'find_project'
  | 'create_project'
  | 'delete_project'
  | 'list_branches'
  | 'list_databases'
  | 'reset_password'
  | 'connection_uri'

// These errors never carry the response body: a create or reset-password
// response can contain a password. Only the step name and the HTTP status are
// kept, and `code` is what lands in tenant_projects.last_error and in events.
export class NeonApiError extends Error {
  readonly step: NeonStep
  readonly status: number | null
  readonly code: string

  constructor(step: NeonStep, status: number | null, detail?: string, options?: { cause?: unknown; reason?: string }) {
    super(`Neon ${step} failed${status ? ` (HTTP ${status})` : ''}${detail ? `: ${detail}` : ''}`, {
      cause: options?.cause,
    })
    this.name = 'NeonApiError'
    this.step = step
    this.status = status
    this.code = `neon_${step}_${status ?? options?.reason ?? 'invalid_response'}`
  }
}

// One JSON call to Neon. A timeout, a network failure and an unreadable body
// all become a NeonApiError too, so callers only ever see fixed codes.
async function neonRequest<T>(apiKey: string, step: NeonStep, path: string, init: RequestInit = {}): Promise<T> {
  const wrap = (err: unknown) => {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
    const reason = timedOut ? 'timeout' : err instanceof SyntaxError ? 'invalid_response' : 'network'
    return new NeonApiError(step, null, reason, { cause: err, reason })
  }

  let res: Response
  try {
    res = await fetch(`${NEON_API_BASE}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      },
      signal: AbortSignal.timeout(NEON_TIMEOUT_MS),
    })
  } catch (err) {
    throw wrap(err)
  }
  if (!res.ok) throw new NeonApiError(step, res.status)
  try {
    return (await res.json()) as T
  } catch (err) {
    throw wrap(err)
  }
}

export interface NeonProjectResult {
  projectId: string
  // Null when Neon created the project but sent no URI back. The caller has
  // the id to save, and can ask for the URI separately.
  connectionUri: string | null
}

// Neon's own docs flag POST as unsafe to retry — a network blip or a
// Cloudflare Queues redelivery must not blindly call createNeonProject()
// again, or you end up with orphaned duplicate projects. Look by exact name
// first (names are predictable: `tenant-{orgId}`). Returns every match,
// because Neon does not require names to be unique.
export async function findProjectsByName(apiKey: string, name: string): Promise<Array<{ id: string; name: string }>> {
  const data = await neonRequest<{ projects?: Array<{ id: string; name: string }> }>(
    apiKey,
    'find_project',
    `/projects?search=${encodeURIComponent(name)}&limit=100`,
  )
  // `search` matches partial name/id — narrow to an exact name match.
  return (data.projects ?? []).filter((p) => p.name === name).map(({ id, name }) => ({ id, name }))
}

export async function createNeonProject(apiKey: string, name: string, region: string): Promise<NeonProjectResult> {
  const data = await neonRequest<{
    project?: { id: string }
    connection_uris?: Array<{ connection_uri: string }>
  }>(apiKey, 'create_project', '/projects', {
    method: 'POST',
    body: JSON.stringify({ project: { name, region_id: region, pg_version: 17 } }),
  })
  if (!data.project?.id) throw new NeonApiError('create_project', null, 'response had no project id')
  return { projectId: data.project.id, connectionUri: data.connection_uris?.[0]?.connection_uri ?? null }
}

// Never call this from code the Worker runs: deleting a customer's database is
// an operator action only (spec 0006, AC-19). tenant-setup.test.ts checks it.
// Returns false when the project was already gone.
export async function deleteNeonProject(apiKey: string, projectId: string): Promise<boolean> {
  try {
    await neonRequest(apiKey, 'delete_project', `/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' })
    return true
  } catch (err) {
    if (err instanceof NeonApiError && err.status === 404) return false
    throw err
  }
}

// ── connection details for an existing project ──────────────────────────────
// Used when a setup resumes on a project it already created (spec 0006, AC-2)
// and by scripts/rotate-keys.ts --emergency (spec 0003, AC-9, AC-11). They
// rebuild a tenant's connection string from Neon alone.

// The branch Neon marks `default: true`. (`primary` is the older name for the
// same flag and is deprecated, so it is only read when `default` is absent.)
export async function getDefaultBranchId(apiKey: string, projectId: string): Promise<string> {
  const data = await neonRequest<{ branches?: Array<{ id: string; default?: boolean; primary?: boolean }> }>(
    apiKey,
    'list_branches',
    `/projects/${encodeURIComponent(projectId)}/branches?limit=100`,
  )
  const branches = data.branches ?? []
  const match = branches.find((b) => b.default ?? b.primary)
  if (!match) throw new NeonApiError('list_branches', null, 'no default branch')
  return match.id
}

// Each tenant project has exactly one application database. More or fewer than
// one is a failure, not a guess: the caller records it and skips the tenant.
export async function getTenantDatabase(
  apiKey: string,
  projectId: string,
  branchId: string,
): Promise<{ name: string; ownerName: string }> {
  const data = await neonRequest<{ databases?: Array<{ name: string; owner_name: string }> }>(
    apiKey,
    'list_databases',
    `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}/databases`,
  )
  const databases = data.databases ?? []
  if (databases.length !== 1) {
    throw new NeonApiError('list_databases', null, `expected 1 database, found ${databases.length}`)
  }
  return { name: databases[0].name, ownerName: databases[0].owner_name }
}

// POST .../roles/{role}/reset_password. The old password stops working once
// Neon applies the change to the compute, which is asynchronous, so callers
// should retry their first connection. Returns the new password. The caller
// must never log it.
export async function resetRolePassword(
  apiKey: string,
  projectId: string,
  branchId: string,
  roleName: string,
): Promise<string> {
  const data = await neonRequest<{ role?: { password?: string } }>(
    apiKey,
    'reset_password',
    `/projects/${encodeURIComponent(projectId)}/branches/${encodeURIComponent(branchId)}` +
      `/roles/${encodeURIComponent(roleName)}/reset_password`,
    { method: 'POST' },
  )
  const password = data.role?.password
  if (!password) throw new NeonApiError('reset_password', null, 'response had no password')
  return password
}

// Direct (not pooled) connection URI, the same form createNeonProject stores
// from `connection_uris[0].connection_uri`.
export async function getConnectionUri(
  apiKey: string,
  projectId: string,
  target: { branchId: string; databaseName: string; roleName: string },
): Promise<string> {
  const query = new URLSearchParams({
    branch_id: target.branchId,
    database_name: target.databaseName,
    role_name: target.roleName,
  })
  const data = await neonRequest<{ uri?: string }>(
    apiKey,
    'connection_uri',
    `/projects/${encodeURIComponent(projectId)}/connection_uri?${query}`,
  )
  if (!data.uri) throw new NeonApiError('connection_uri', null, 'response had no uri')
  return data.uri
}
