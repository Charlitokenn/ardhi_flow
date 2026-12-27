#!/usr/bin/env -S npx tsx
// The operator command for tenants. What each action does, and when to use it:
// docs/runbooks/tenant-lifecycle.md.
//
// Needs a .env with CATALOG_DATABASE_URL, NEON_API_KEY, TENANT_CONN_KEYRING and
// CLERK_SECRET_KEY (the same values as the Worker's secrets).
// DEFAULT_TENANT_REGION is optional.
//
// Usage:
//   npm run tenant:admin -- list
//   npm run tenant:admin -- approve --org-id org_2abc123
//   npm run tenant:admin -- restore --from org_old --to org_new

import 'dotenv/config'
import dns from 'node:dns'
import { createInterface } from 'node:readline/promises'
import { createClerkClient } from '@clerk/backend'
import { isClerkAPIResponseError } from '@clerk/backend/errors'
import { Command } from 'commander'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { getCatalogDb } from '../src/worker/db/catalog'
import { ConnectionStringDecryptError, KeyringError, SecretDecryptError } from '../src/worker/lib/crypto'
import { NeonApiError } from '../src/worker/lib/neon-api'
import { RestoreConflictError } from '../src/worker/lib/tenant-lifecycle'
import { isFetchNetworkError } from './lib/network-error-hint'
import * as actions from './lib/tenant-admin-actions'
import { loadTenantMigrationsFromDisk } from './lib/tenant-migration-files'

// See scripts/seed-tenant.ts for why this is needed.
dns.setDefaultResultOrder('ipv4first')

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new actions.AdminStop(`Missing required env var: ${name}`)
  return value
}

function buildDeps(): actions.AdminDeps {
  const catalogUrl = required('CATALOG_DATABASE_URL')
  const clerk = createClerkClient({ secretKey: required('CLERK_SECRET_KEY') })
  return {
    catalogDb: getCatalogDb(catalogUrl),
    transaction: async (work) => {
      const pool = new Pool({ connectionString: catalogUrl, max: 1 })
      try {
        return await drizzle(pool).transaction(work)
      } finally {
        await pool.end()
      }
    },
    neonApiKey: required('NEON_API_KEY'),
    keyring: required('TENANT_CONN_KEYRING'),
    region: process.env.DEFAULT_TENANT_REGION || 'aws-eu-central-1',
    migrations: loadTenantMigrationsFromDisk(),
    getOrganization: async (organizationId) => {
      try {
        const { name, createdBy } = await clerk.organizations.getOrganization({ organizationId })
        return { name, createdBy: createdBy ?? null }
      } catch (err) {
        if (isClerkAPIResponseError(err) && err.status === 404) return null
        throw new actions.AdminStop('Could not read the organization from Clerk. Check CLERK_SECRET_KEY and your network.')
      }
    },
    ask: async (question) => {
      const prompt = createInterface({ input: process.stdin, output: process.stdout })
      try {
        return await prompt.question(question)
      } finally {
        prompt.close()
      }
    },
    log: (line) => console.log(line),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }
}

// Only errors we wrote ourselves are printed in full. A driver's message can
// quote the query and its values.
function describeError(err: unknown): string {
  const known = [
    actions.AdminStop,
    NeonApiError,
    KeyringError,
    ConnectionStringDecryptError,
    SecretDecryptError,
    RestoreConflictError,
  ]
  if (known.some((type) => err instanceof type)) return (err as Error).message
  if (isFetchNetworkError(err)) return 'Could not reach the database over HTTPS. Check your network and try again.'
  let code = ''
  for (let current = err; current instanceof Error; current = current.cause) {
    code = String((current as { code?: unknown }).code ?? code)
  }
  return `Unexpected error: ${err instanceof Error ? err.name : 'unknown'}${code ? ` (${code})` : ''}`
}

const program = new Command('tenant:admin')

const forOrg = (name: string, description: string, run: (deps: actions.AdminDeps, orgId: string) => Promise<void>) =>
  program
    .command(name)
    .description(description)
    .requiredOption('--org-id <orgId>', 'Clerk organization ID')
    .action(({ orgId }: { orgId: string }) => run(buildDeps(), orgId))

program
  .command('list')
  .description('Show tenants that need you: held, failed, stuck, due for deletion, or left paused')
  .action(async () => {
    const rows = await actions.list(buildDeps())
    if (rows.length === 0) return console.log('Nothing needs you.')
    console.table(
      rows.map((row) => ({
        organization: row.orgId,
        name: row.name ?? '',
        status: row.status,
        why: (row.status === 'held' ? row.heldReason : row.lastError) ?? '',
        attempts: row.attempts,
        since: row.statusChangedAt.toISOString(),
        deleteAfter: row.deleteAfter?.toISOString() ?? '',
      })),
    )
  })
forOrg('start', 'Admit an organization that has no tenant yet, then set it up', actions.start)
forOrg('approve', 'Approve a held organization, then set it up', actions.approve)
forOrg('refuse', 'Refuse a held organization', actions.refuse)
forOrg('retry', 'Run a failed setup again', actions.retry)
program
  .command('lock')
  .description('Lock a tenant whose organization is gone from Clerk, and keep its database for 30 days')
  .requiredOption('--org-id <orgId>', 'Clerk organization ID')
  .option('--force', 'Lock it even though the organization still exists in Clerk', false)
  .action(({ orgId, force }: { orgId: string; force: boolean }) => actions.lock(buildDeps(), orgId, { force }))
forOrg('unlock', 'Undo a lock while the organization still exists in Clerk', actions.unlock)
program
  .command('restore')
  .description('Attach a kept database to a new organization')
  .requiredOption('--from <orgId>', 'The locked organization whose database is kept')
  .requiredOption('--to <orgId>', 'The new organization that gets it')
  .action(({ from, to }: { from: string; to: string }) => actions.restore(buildDeps(), from, to))
forOrg('purge', 'Delete the database of a tenant whose 30 days are over', actions.purge)
program
  .command('sync')
  .description('Fill in missing creators and correct names from Clerk')
  .action(() => actions.sync(buildDeps()))

program.parseAsync().catch((err: unknown) => {
  console.error(`✗ ${describeError(err)}`)
  process.exitCode = 1
})
