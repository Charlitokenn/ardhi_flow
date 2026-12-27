// Runs the tenant state machine against a real Postgres, because what matters
// here is what happens when two callers arrive together. Skipped unless
// LIFECYCLE_TEST_PG_URL points at a throwaway server whose user may create
// databases, for example postgres://postgres@127.0.0.1:5432/postgres.
// Never point it at Neon: it creates and drops databases.

import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import pg from 'pg'
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getCatalogDb } from '../db/catalog'
import { startNeonHttpProxy } from '../test/neon-http-proxy'
import type { Env } from '../types'
import { runTenantLifecycleSweep } from '../cron/tenant-lifecycle-sweep'
import { handleTenantProvisionDeadLetterQueue, handleTenantProvisionQueue } from '../queue/provision-tenant'
import { decryptConnectionString, decryptSecret, encryptConnectionString, encryptSecret, parseKeyring } from './crypto'
import * as lifecycle from './tenant-lifecycle'
import { TENANT_MIGRATIONS } from './tenant-migrations'
import { runSetupAttempt, type SetupDeps } from './tenant-setup'
import * as actions from '../../../scripts/lib/tenant-admin-actions'

const SERVER_URL = process.env.LIFECYCLE_TEST_PG_URL
const CATALOG_NAME = 'lifecycle_test_catalog'
const CATALOG_URL = `postgres://u:p@catalog.test/${CATALOG_NAME}`
const REGION = 'aws-eu-central-1'
const KEYRING = JSON.stringify({
  current: 'k1',
  keys: { k1: { key: Buffer.alloc(32, 7).toString('base64'), createdAt: new Date().toISOString().slice(0, 10) } },
})

// A Neon stand in. A "project" is a database on the test server.
const neon = {
  projects: [] as Array<{ id: string; name: string }>,
  createStatus: 201,
  failStep: null as null | 'branches' | 'databases' | 'connection_uri' | 'create_after',
  creates: 0,
  deleteStatus: 200,
}

describe.skipIf(!SERVER_URL)('tenant lifecycle on Postgres', () => {
  let admin: pg.Client
  let catalog: pg.Pool
  let proxy: { close: () => Promise<void> }
  const db = getCatalogDb(CATALOG_URL)
  const deps: SetupDeps = {
    catalogDb: db,
    neonApiKey: 'test',
    keyring: KEYRING,
    region: REGION,
    migrations: TENANT_MIGRATIONS,
    sleep: async () => undefined,
  }
  const urlOf = (projectId: string) => `postgres://u:p@tenant.test/${projectId}`

  const sent: Array<{ subject: string; text: string }> = []
  const queued: string[] = []
  let emailWorks = true
  const env = {
    CATALOG_DATABASE_URL: CATALOG_URL,
    NEON_API_KEY: 'test',
    TENANT_CONN_KEYRING: KEYRING,
    DEFAULT_TENANT_REGION: REGION,
    OPERATOR_ALERT_TO: 'operator@example.com',
    OPERATOR_ALERT_FROM: 'alerts@example.com',
    OPERATOR_EMAIL: {
      send: async (mail: { subject: string; text: string }) => {
        if (!emailWorks) throw new Error('email is down')
        sent.push(mail)
      },
    },
    TENANT_PROVISION_QUEUE: {
      sendBatch: async (messages: Array<{ body: { clerkOrgId: string } }>) => {
        queued.push(...messages.map((m) => m.body.clerkOrgId))
      },
    },
  } as unknown as Env

  const message = (clerkOrgId: string) => {
    const calls = { ack: 0, retry: [] as Array<number | undefined> }
    const batch = {
      messages: [
        {
          body: { clerkOrgId },
          ack: () => void calls.ack++,
          retry: (options?: { delaySeconds?: number }) => void calls.retry.push(options?.delaySeconds),
        },
      ],
    } as never
    return { batch, calls }
  }
  const deliver = async (orgId: string) => {
    const { batch, calls } = message(orgId)
    await handleTenantProvisionQueue(batch, env)
    return calls
  }

  const admit = (orgId: string, createdByUserId: string | null = `user_${orgId}`) =>
    lifecycle.admitOrganization(db, { orgId, name: `Name ${orgId}`, createdByUserId, region: REGION })
  const set = (orgId: string, assignments: string) =>
    catalog.query(`update tenant_projects set ${assignments} where org_id = $1`, [orgId])
  const get = async (orgId: string) => (await lifecycle.getTenant(db, orgId))!
  const makeDue = (orgId: string) => set(orgId, 'next_attempt_at = now()')
  const crash = (orgId: string) => set(orgId, "lease_expires_at = now() - interval '1 second'")

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: SERVER_URL })
    await admin.connect()
    await admin.query(`drop database if exists ${CATALOG_NAME} with (force)`)
    await admin.query(`create database ${CATALOG_NAME}`)
    const url = new URL(SERVER_URL!)
    url.pathname = `/${CATALOG_NAME}`
    catalog = new pg.Pool({ connectionString: url.toString() })
    const dir = path.resolve(import.meta.dirname, '../../../drizzle/catalog/migrations')
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      await catalog.query(readFileSync(path.join(dir, file), 'utf8'))
    }
    proxy = await startNeonHttpProxy(SERVER_URL!)
  })

  const dropProjects = async () => {
    const { rows } = await admin.query("select datname from pg_database where datname like 'proj_%'")
    for (const { datname } of rows) await admin.query(`drop database "${datname}" with (force)`)
  }

  afterAll(async () => {
    await dropProjects()
    await proxy.close()
    await catalog.end()
    await admin.query(`drop database if exists ${CATALOG_NAME} with (force)`)
    await admin.end()
  })

  beforeEach(async () => {
    await catalog.query('truncate tenant_projects, orgs, provisioning_events')
    await dropProjects()
    Object.assign(neon, { projects: [], createStatus: 201, failStep: null, creates: 0, deleteStatus: 200 })
    sent.length = 0
    queued.length = 0
    emailWorks = true
    vi.spyOn(console, 'error').mockImplementation(() => undefined)

    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      if (!url.startsWith('https://console.neon.tech/')) return realFetch(input, init)
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
      const { pathname } = new URL(url)
      if (neon.createStatus === 401) return json({ message: 'SECRET raw reply' }, 401)
      if (init?.method === 'DELETE') {
        const id = pathname.split('/')[4]
        if (neon.deleteStatus !== 200) return json({}, neon.deleteStatus)
        if (!neon.projects.some((p) => p.id === id)) return json({}, 404)
        neon.projects = neon.projects.filter((p) => p.id !== id)
        return json({ project: { id } })
      }
      if (init?.method === 'POST') {
        const { name } = JSON.parse(String(init.body)).project
        const id = `proj_${neon.projects.length}_${Math.random().toString(36).slice(2, 8)}`
        neon.creates++
        await admin.query(`create database "${id}"`)
        neon.projects.push({ id, name })
        if (neon.failStep === 'create_after') throw new TypeError('fetch failed')
        return json({ project: { id }, connection_uris: [{ connection_uri: urlOf(id) }] }, 201)
      }
      if (pathname.endsWith('/projects')) return json({ projects: neon.projects })
      if (neon.failStep && pathname.endsWith(neon.failStep)) return json({}, 500)
      if (pathname.endsWith('/branches')) return json({ branches: [{ id: 'br', default: true }] })
      if (pathname.endsWith('/databases')) return json({ databases: [{ name: 'neondb', owner_name: 'owner' }] })
      return json({ uri: urlOf(pathname.split('/')[4]) })
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  describe('setup', () => {
    it('takes a new organization to active, with a readable database (AC-1)', async () => {
      expect((await admit('org_a')).status).toBe('pending')
      expect(await deliver('org_a')).toEqual({ ack: 1, retry: [] })

      const row = await get('org_a')
      expect(row).toMatchObject({ status: 'active', attempts: 1, leaseToken: null, schemaVersion: TENANT_MIGRATIONS.length })
      const { plaintext } = await decryptConnectionString(row.encryptedConnectionString!, parseKeyring(KEYRING), 'org_a')
      expect(plaintext).toBe(urlOf(row.neonProjectId!))
    })

    it('creates one project when two consumers run together, and none on a repeat (AC-3)', async () => {
      await admit('org_a')
      await Promise.all([deliver('org_a'), deliver('org_a'), deliver('org_a')])
      expect(neon.creates).toBe(1)
      const before = await get('org_a')
      expect(await deliver('org_a')).toEqual({ ack: 1, retry: [] })
      expect(await get('org_a')).toEqual(before)
    })

    it.each(['create_after', 'branches', 'databases', 'connection_uri'] as const)(
      'resumes on the same project after stopping at %s (AC-2)',
      async (step) => {
        await admit('org_a')
        if (step !== 'create_after') {
          // A project exists but its connection details were never saved.
          neon.failStep = 'create_after'
          await deliver('org_a')
          await makeDue('org_a')
        }
        neon.failStep = step
        expect((await deliver('org_a')).retry).toHaveLength(1)
        neon.failStep = null
        await makeDue('org_a')
        await deliver('org_a')
        expect(await get('org_a')).toMatchObject({ status: 'active', neonProjectId: neon.projects[0].id })
        expect(neon.creates).toBe(1)
      },
    )

    it('applies only the missing migrations after stopping halfway (AC-2)', async () => {
      await admit('org_a')
      const broken = [...TENANT_MIGRATIONS.slice(0, 4), { tag: 'broken', sql: 'select nope' }]
      expect(await runSetupAttempt({ ...deps, migrations: broken }, 'org_a')).toMatchObject({
        kind: 'retry',
        code: 'migration_failed',
      })
      await makeDue('org_a')
      expect(await runSetupAttempt(deps, 'org_a')).toEqual({ kind: 'active' })
      expect(neon.creates).toBe(1)
    })

    it('never touches Neon with a bad keyring', async () => {
      await admit('org_a')
      expect(await runSetupAttempt({ ...deps, keyring: 'nope' }, 'org_a')).toMatchObject({ code: 'keyring_invalid' })
      expect(neon.creates).toBe(0)
    })

    it('stops when two projects share the name', async () => {
      neon.projects = [{ id: 'x', name: 'tenant-org_a' }, { id: 'y', name: 'tenant-org_a' }]
      await admit('org_a')
      expect(await runSetupAttempt(deps, 'org_a')).toMatchObject({ code: 'duplicate_projects' })
    })

    it('retries on schedule, fails after the sixth, and sends two emails (AC-4, AC-14)', async () => {
      neon.createStatus = 401
      await admit('org_a')
      const delays: Array<number | undefined> = []
      for (let i = 0; i < 5; i++) {
        delays.push(...(await deliver('org_a')).retry)
        // A duplicate during the wait does not bring the attempt forward.
        await deliver('org_a')
        expect((await get('org_a')).attempts).toBe(i + 1)
        await makeDue('org_a')
      }
      expect(delays).toEqual([30, 60, 240, 600, 900])
      expect(await deliver('org_a')).toEqual({ ack: 1, retry: [] })
      expect(await get('org_a')).toMatchObject({ status: 'failed', lastError: 'neon_find_project_401', attempts: 6 })
      expect(sent.map((m) => m.subject)).toEqual([
        'Neon rejected the API key: Name org_a',
        'Setup failed: Name org_a',
      ])
      expect(JSON.stringify(sent)).not.toContain('SECRET')
    })

    it('fails, with one email, when every attempt crashes (AC-4)', async () => {
      await admit('org_a')
      for (let i = 0; i < 6; i++) {
        expect(await lifecycle.claimSetup(db, 'org_a')).not.toBeNull()
        expect(await lifecycle.claimSetup(db, 'org_a')).toBeNull()
        await crash('org_a')
      }
      await deliver('org_a')
      await deliver('org_a')
      expect(await get('org_a')).toMatchObject({ status: 'failed', lastError: 'attempt_crashed' })
      expect(sent).toHaveLength(1)
    })
  })

  describe('sweep and dead letters', () => {
    it('picks up lost and crashed setups, and nothing else (AC-5)', async () => {
      for (const id of ['org_lost', 'org_crashed', 'org_waiting', 'org_running']) await admit(id)
      await set('org_lost', "next_attempt_at = now() - interval '6 minutes'")
      await lifecycle.claimSetup(db, 'org_crashed')
      await crash('org_crashed')
      await set('org_waiting', "next_attempt_at = now() + interval '9 minutes'")
      await lifecycle.claimSetup(db, 'org_running')
      await runTenantLifecycleSweep(env)
      expect(queued.sort()).toEqual(['org_crashed', 'org_lost'])
    })

    it('sends an alert that could not be sent before, once (AC-15)', async () => {
      emailWorks = false
      neon.createStatus = 401
      await admit('org_a')
      await deliver('org_a')
      await admit('org_held', null)
      await runTenantLifecycleSweep(env)
      expect(sent).toHaveLength(0)

      emailWorks = true
      await catalog.query("update tenant_projects set updated_at = now() - interval '6 minutes'")
      await runTenantLifecycleSweep(env)
      await runTenantLifecycleSweep(env)
      expect(sent.map((m) => m.subject).sort()).toEqual([
        'Neon rejected the API key: Name org_a',
        'Waiting for approval: Name org_held',
      ])
    })

    it('leaves an active tenant alone when an old message dies (AC-3)', async () => {
      await admit('org_a')
      await deliver('org_a')
      const before = await get('org_a')
      const { batch, calls } = message('org_a')
      await handleTenantProvisionDeadLetterQueue(batch, env)
      expect(calls).toEqual({ ack: 1, retry: [] })
      expect(await get('org_a')).toEqual(before)
      expect(sent).toHaveLength(0)
    })

    it('reminds once a week about due databases, in one email (AC-18)', async () => {
      for (const id of ['org_a', 'org_b']) {
        await admit(id)
        await deliver(id)
        await lifecycle.lockTenant(db, id)
      }
      await runTenantLifecycleSweep(env)
      expect(sent).toHaveLength(0)
      await catalog.query("update tenant_projects set delete_after = now() - interval '1 day'")
      await runTenantLifecycleSweep(env)
      await runTenantLifecycleSweep(env)
      expect(sent).toHaveLength(1)
      expect(sent[0].text).toContain('org_a')
      expect(sent[0].text).toContain('org_b')
      await catalog.query("update provisioning_events set created_at = now() - interval '8 days'")
      await runTenantLifecycleSweep(env)
      expect(sent).toHaveLength(2)
    })
  })

  describe('limits', () => {
    it('lets ten strangers in and holds the eleventh, all at once (AC-12)', async () => {
      const rows = await Promise.all(Array.from({ length: 11 }, (_, i) => admit(`org_${i}`)))
      expect(rows.filter((r) => r.status === 'pending')).toHaveLength(10)
      expect(rows.filter((r) => r.heldReason === 'daily_limit')).toHaveLength(1)
    })

    it('holds a second organization by the same person (AC-11)', async () => {
      const rows = await Promise.all([admit('org_a', 'user_1'), admit('org_b', 'user_1')])
      expect(rows.map((r) => r.status).sort()).toEqual(['held', 'pending'])
      const held = rows.find((r) => r.status === 'held')!
      expect(held).toMatchObject({ heldReason: 'person_limit', nextAttemptAt: null })
      await deliver(held.orgId)
      expect((await get(held.orgId)).status).toBe('held')
    })

    it('does not count refused or deleted organizations against a person (AC-11)', async () => {
      await admit('org_a', 'user_1')
      await lifecycle.lockTenant(db, 'org_a')
      expect((await admit('org_b', 'user_1')).status).toBe('pending')
    })

    it('holds an organization with no known creator', async () => {
      expect(await admit('org_a', null)).toMatchObject({ status: 'held', heldReason: 'creator_unknown' })
    })

    it('approves or refuses a held organization, and approval keeps the reason (AC-13)', async () => {
      await admit('org_a', null)
      expect(await lifecycle.refuseOrganization(db, 'org_a')).toBe(true)
      expect(await lifecycle.approveOrganization(db, 'org_a')).toBe(true)
      expect(await lifecycle.approveOrganization(db, 'org_a')).toBe(false)
      expect(await get('org_a')).toMatchObject({ status: 'pending', heldReason: 'creator_unknown' })
    })
  })

  describe('try again', () => {
    beforeEach(async () => {
      await admit('org_a')
      await set('org_a', "status = 'failed', attempts = 6")
    })
    const failAgain = () => set('org_a', "status = 'failed'")
    const age = (minutes: number) =>
      catalog.query(`update provisioning_events set created_at = created_at - interval '${minutes} minutes'`)

    it('counts two presses together once (AC-9)', async () => {
      const pressed = await Promise.all([1, 2, 3].map(() => lifecycle.retryFailedSetup(db, 'org_a', 'customer')))
      expect(pressed.filter(Boolean)).toHaveLength(1)
      expect(await get('org_a')).toMatchObject({ status: 'pending', attempts: 0 })
      const { rows } = await catalog.query("select 1 from provisioning_events where event = 'manual_retry'")
      expect(rows).toHaveLength(1)
    })

    it('allows one per 10 minutes and three per day, and says when (AC-9)', async () => {
      expect(await lifecycle.getRetryAvailableAt(db, 'org_a')).toBeNull()
      for (let i = 0; i < 3; i++) {
        expect(await lifecycle.retryFailedSetup(db, 'org_a', 'customer')).toBe(true)
        await failAgain()
        expect(await lifecycle.retryFailedSetup(db, 'org_a', 'customer')).toBe(false)
        await age(11)
      }
      expect(await lifecycle.retryFailedSetup(db, 'org_a', 'customer')).toBe(false)
      const at = (await lifecycle.getRetryAvailableAt(db, 'org_a'))!
      expect(Math.round((at.getTime() - Date.now()) / 60_000)).toBe(24 * 60 - 33)
      // Your own retry is never blocked, and is not counted.
      expect(await lifecycle.retryFailedSetup(db, 'org_a', 'operator')).toBe(true)
    })
  })

  describe('deletion', () => {
    it('locks for 30 days and never moves the date (AC-16, AC-17)', async () => {
      await admit('org_a')
      await deliver('org_a')
      const { row, changed } = await lifecycle.lockTenant(db, 'org_a')
      expect(changed).toBe(true)
      expect(row.status).toBe('pending_deletion')
      expect(Math.round((row.deleteAfter!.getTime() - Date.now()) / 86_400_000)).toBe(30)
      const again = await lifecycle.lockTenant(db, 'org_a')
      expect(again).toEqual({ row, changed: false })
    })

    it('ignores a late created message, seen before or not (AC-17)', async () => {
      await lifecycle.lockTenant(db, 'org_unseen')
      expect((await admit('org_unseen')).status).toBe('deleted')
      await deliver('org_unseen')
      expect(neon.creates).toBe(0)
    })

    it('keeps the project id when a delete lands during setup (AC-16)', async () => {
      await admit('org_a')
      const claimed = (await lifecycle.claimSetup(db, 'org_a'))!
      await lifecycle.lockTenant(db, 'org_a')
      expect(await lifecycle.saveProjectId(db, 'org_a', claimed.leaseToken!, { id: 'p1' })).toBe('pending_deletion')
      expect(
        await lifecycle.finishSetup(db, 'org_a', claimed.leaseToken!, { encryptedConnectionString: 'x', schemaVersion: 1 }),
      ).toBe(false)
      expect(await get('org_a')).toMatchObject({ status: 'pending_deletion', neonProjectId: 'p1' })
    })

    it('unlocks to active, or to pending when setup never finished (AC-21)', async () => {
      await admit('org_a')
      await deliver('org_a')
      await admit('org_b')
      await lifecycle.claimSetup(db, 'org_b')
      await crash('org_b')
      for (const [id, status] of [['org_a', 'active'], ['org_b', 'pending']] as const) {
        await lifecycle.lockTenant(db, id)
        const lease = (await lifecycle.claimLease(db, id, { statuses: ['pending_deletion'] }))!
        expect(await lifecycle.unlockTenant(db, id, lease.leaseToken!)).toBe(status)
        expect((await get(id)).deleteAfter).toBeNull()
      }
    })

    it('refuses a purge lease before the date (AC-19)', async () => {
      await admit('org_a')
      await deliver('org_a')
      await lifecycle.lockTenant(db, 'org_a')
      const due = { statuses: ['pending_deletion' as const], onlyDue: true }
      expect(await lifecycle.claimLease(db, 'org_a', due)).toBeNull()
      await set('org_a', "delete_after = now() - interval '1 minute'")
      const lease = (await lifecycle.claimLease(db, 'org_a', due))!
      expect(await lifecycle.markPurged(db, 'org_a', lease.leaseToken!)).toBe(true)
      expect(await get('org_a')).toMatchObject({ status: 'deleted', neonProjectId: null, encryptedConnectionString: null })
    })

    it('renames, but a late created message does not undo it (AC-22)', async () => {
      await admit('org_a')
      expect(await lifecycle.renameOrganization(db, 'org_a', 'New name')).toBe(true)
      await admit('org_a')
      expect(await lifecycle.getOrgName(db, 'org_a')).toBe('New name')
    })

    it('never lets a tenant be active without a database', async () => {
      await admit('org_a')
      await expect(set('org_a', "status = 'active'")).rejects.toThrow('tenant_projects_active_has_database')
    })
  })

  describe('restore swap', () => {
    const keyring = parseKeyring(KEYRING)
    const reencrypt = async (stored: string, from: string, to: string) =>
      encryptConnectionString((await decryptConnectionString(stored, keyring, from)).plaintext, keyring, to)
    const prepare = async () => {
      for (const id of ['org_old', 'org_new']) {
        await admit(id)
        await deliver(id)
      }
      await set('org_old', "sms_webhook_key = 'key_old'")
      await lifecycle.lockTenant(db, 'org_old')
      const from = (await lifecycle.claimLease(db, 'org_old', { statuses: ['pending_deletion'] }))!
      const to = (await lifecycle.claimLease(db, 'org_new', { statuses: ['active'] }))!
      await lifecycle.pauseForRestore(db, 'org_new', to.leaseToken!)
      return { from, to }
    }
    const swap = ({ from, to }: Awaited<ReturnType<typeof prepare>>) =>
      drizzlePg(catalog).transaction((tx) =>
        lifecycle.swapDatabasesForRestore(tx, {
          from: { orgId: 'org_old', leaseToken: from.leaseToken! },
          to: { orgId: 'org_new', leaseToken: to.leaseToken!, expectedStatus: 'suspended' },
          reencrypt,
        }),
      )

    it('moves the kept database over and keeps the other one for 30 days (AC-20)', async () => {
      const rows = await prepare()
      expect(await swap(rows)).toEqual({ replacedDatabase: true })
      const to = await get('org_new')
      const from = await get('org_old')
      expect(to).toMatchObject({ status: 'active', neonProjectId: rows.from.neonProjectId, smsWebhookKey: 'key_old', restorePausedAt: null })
      expect(from).toMatchObject({ status: 'pending_deletion', neonProjectId: rows.to.neonProjectId, smsWebhookKey: null })
      expect((await decryptConnectionString(to.encryptedConnectionString!, keyring, 'org_new')).plaintext).toBe(urlOf(to.neonProjectId!))
      expect((await decryptConnectionString(from.encryptedConnectionString!, keyring, 'org_old')).plaintext).toBe(urlOf(from.neonProjectId!))
    })

    it('lets a delete that arrives during the pause win (AC-20)', async () => {
      const rows = await prepare()
      await lifecycle.lockTenant(db, 'org_new')
      const before = [await get('org_old'), await get('org_new')]
      await expect(swap(rows)).rejects.toThrow(lifecycle.RestoreConflictError)
      expect([await get('org_old'), await get('org_new')]).toEqual(before)
    })
  })

  describe('operator command', () => {
    const keyring = parseKeyring(KEYRING)
    const clerk = new Map<string, actions.ClerkOrganization>()
    let typed = ''
    let slept: number[] = []
    let onSleep: () => Promise<unknown> = async () => undefined
    const lines: string[] = []
    const adminDeps: actions.AdminDeps = {
      ...deps,
      transaction: (work) => drizzlePg(catalog).transaction(work),
      getOrganization: async (orgId) => clerk.get(orgId) ?? null,
      ask: async () => typed,
      log: (line) => void lines.push(line),
      sleep: async (ms) => {
        slept.push(ms)
        await onSleep()
      },
    }
    const inTenant = async (orgId: string, text: string, values: unknown[] = []) => {
      const url = new URL(SERVER_URL!)
      url.pathname = `/${(await get(orgId)).neonProjectId}`
      const client = new pg.Client({ connectionString: url.toString() })
      await client.connect()
      try {
        return (await client.query(text, values)).rows
      } finally {
        await client.end()
      }
    }
    const addAccount = (orgId: string, name: string) =>
      inTenant(
        orgId,
        "insert into accounts (account_name, account_number, bank_name, account_type) values ($1, '1', 'Bank', 'Bank Account')",
        [name],
      )
    const addSms = async (orgId: string) =>
      inTenant(
        orgId,
        "insert into sms_settings (sender_id, webhook_key, api_token_encrypted, webhook_verify_token_encrypted) values ('S', 'key', $1, $2)",
        [await encryptSecret('token', keyring, orgId, 'sms_api_token'), await encryptSecret('verify', keyring, orgId, 'sms_verify_token')],
      )
    const smsTokenFor = async (orgId: string, reader = orgId) => {
      const [row] = await inTenant(orgId, 'select api_token_encrypted as v from sms_settings')
      return (await decryptSecret(row.v, keyring, reader, 'sms_api_token')).plaintext
    }
    const live = async (orgId: string) => {
      await admit(orgId)
      await deliver(orgId)
      clerk.set(orgId, { name: `Name ${orgId}`, createdBy: `user_${orgId}` })
    }
    const lockedAndDue = async (orgId: string) => {
      await live(orgId)
      await lifecycle.lockTenant(db, orgId)
      await set(orgId, "delete_after = now() - interval '1 minute'")
      typed = `Name ${orgId}`
    }

    beforeEach(() => {
      clerk.clear()
      typed = ''
      slept = []
      onSleep = async () => undefined
      lines.length = 0
    })

    it('starts an unknown organization, and approves a held one through to active (AC-6, AC-13)', async () => {
      clerk.set('org_a', { name: 'Acme', createdBy: 'user_1' })
      await actions.start(adminDeps, 'org_a')
      expect((await get('org_a')).status).toBe('active')
      expect(await lifecycle.getOrgName(db, 'org_a')).toBe('Acme')

      clerk.set('org_b', { name: 'Second', createdBy: 'user_1' })
      await actions.start(adminDeps, 'org_b')
      expect((await get('org_b')).status).toBe('held')
      await actions.approve(adminDeps, 'org_b')
      expect((await get('org_b')).status).toBe('active')
      await expect(actions.start(adminDeps, 'org_missing')).rejects.toThrow(actions.AdminStop)
    })

    it('fills creators and names from Clerk, and points out missing organizations (AC-22)', async () => {
      await admit('org_a', null)
      await admit('org_gone')
      clerk.set('org_a', { name: 'New name', createdBy: 'user_7' })
      await actions.sync(adminDeps)
      expect((await get('org_a')).createdByUserId).toBe('user_7')
      expect(await lifecycle.getOrgName(db, 'org_a')).toBe('New name')
      expect(lines.join()).toContain('org_gone')
      expect((await get('org_gone')).status).toBe('pending')
    })

    it('locks only what is gone from Clerk, after the right name (AC-21)', async () => {
      await live('org_a')
      typed = 'Name org_a'
      await expect(actions.lock(adminDeps, 'org_a', { force: false })).rejects.toThrow('still exists')
      clerk.delete('org_a')
      typed = 'wrong'
      await expect(actions.lock(adminDeps, 'org_a', { force: false })).rejects.toThrow('does not match')
      expect((await get('org_a')).status).toBe('active')
      typed = 'Name org_a'
      await actions.lock(adminDeps, 'org_a', { force: false })
      expect((await get('org_a')).status).toBe('pending_deletion')
      await expect(actions.unlock(adminDeps, 'org_a')).rejects.toThrow('restore')
    })

    it('unlocks with missing migrations applied and data intact (AC-21)', async () => {
      await live('org_a')
      await addAccount('org_a', 'Kept')
      await lifecycle.lockTenant(db, 'org_a')
      await inTenant('org_a', 'create table extra_marker (id int)')
      const extra = { tag: '9999_test', sql: 'drop table extra_marker' }
      await actions.unlock({ ...adminDeps, migrations: [...TENANT_MIGRATIONS, extra] }, 'org_a')
      expect(await get('org_a')).toMatchObject({
        status: 'active', deleteAfter: null, leaseToken: null, schemaVersion: TENANT_MIGRATIONS.length + 1,
      })
      expect(await inTenant('org_a', "select to_regclass('extra_marker') as t")).toEqual([{ t: null }])
      expect(await inTenant('org_a', 'select account_name as name from accounts')).toEqual([{ name: 'Kept' }])
    })

    it('refuses to purge early or on a wrong name (AC-19)', async () => {
      await lockedAndDue('org_a')
      await set('org_a', "delete_after = now() + interval '1 hour'")
      await expect(actions.purge(adminDeps, 'org_a')).rejects.toThrow('kept until')
      await set('org_a', "delete_after = now() - interval '1 hour'")
      typed = 'nope'
      await expect(actions.purge(adminDeps, 'org_a')).rejects.toThrow('does not match')
      expect(neon.projects).toHaveLength(1)
    })

    it('purges, also a project whose id was lost, but never one another tenant uses (AC-19)', async () => {
      await lockedAndDue('org_a')
      await live('org_b')
      const used = (await get('org_b')).neonProjectId!
      neon.projects.push({ id: 'proj_lost', name: 'tenant-org_a' })
      neon.projects.find((p) => p.id === used)!.name = 'tenant-org_a'
      await actions.purge(adminDeps, 'org_a')
      expect(neon.projects.map((p) => p.id)).toEqual([used])
      expect(await get('org_a')).toMatchObject({ status: 'deleted', neonProjectId: null, encryptedConnectionString: null })
    })

    it('finishes a purge that stopped halfway (AC-19)', async () => {
      await lockedAndDue('org_a')
      neon.deleteStatus = 500
      await expect(actions.purge(adminDeps, 'org_a')).rejects.toThrow('HTTP 500')
      expect(await get('org_a')).toMatchObject({ status: 'pending_deletion', leaseToken: null })
      // Neon did delete it, but the row was never updated.
      neon.deleteStatus = 200
      neon.projects = []
      await actions.purge(adminDeps, 'org_a')
      expect((await get('org_a')).status).toBe('deleted')
    })

    it('restores records and SMS settings into a new, paused organization (AC-20)', async () => {
      await live('org_old')
      await addAccount('org_old', 'Kept')
      await addSms('org_old')
      await lifecycle.lockTenant(db, 'org_old')
      await live('org_new')
      onSleep = async () => expect((await get('org_new')).status).toBe('suspended')
      await actions.restore(adminDeps, 'org_old', 'org_new')
      expect(slept).toHaveLength(1)
      expect(slept[0]).toBeGreaterThan(5.9 * 60_000)
      expect((await get('org_new')).status).toBe('active')
      expect(await inTenant('org_new', 'select account_name as name from accounts')).toEqual([{ name: 'Kept' }])
      expect(await smsTokenFor('org_new')).toBe('token')
      expect(await get('org_old')).toMatchObject({ status: 'pending_deletion', leaseToken: null })
    })

    it('restores into an organization that is still held, with no wait (AC-20)', async () => {
      await live('org_old')
      await lifecycle.lockTenant(db, 'org_old')
      await admit('org_new', null)
      clerk.set('org_new', { name: 'New', createdBy: null })
      await actions.restore(adminDeps, 'org_old', 'org_new')
      expect(slept).toEqual([])
      expect((await get('org_new')).status).toBe('active')
      expect((await get('org_old')).status).toBe('deleted')
    })

    it('stops when the new organization has records, before or during the pause (AC-20)', async () => {
      await live('org_old')
      await lifecycle.lockTenant(db, 'org_old')
      await live('org_new')
      onSleep = () => addAccount('org_new', 'Late')
      const before = await get('org_new')
      await expect(actions.restore(adminDeps, 'org_old', 'org_new')).rejects.toThrow('already holds')
      expect(await get('org_new')).toMatchObject({
        status: 'active', restorePausedAt: null, leaseToken: null, neonProjectId: before.neonProjectId,
      })
      slept = []
      await expect(actions.restore(adminDeps, 'org_old', 'org_new')).rejects.toThrow('already holds')
      expect(slept).toEqual([])
    })

    it('finishes a restore that stopped after moving the SMS secrets (AC-20, AC-21)', async () => {
      await live('org_old')
      await addSms('org_old')
      await lifecycle.lockTenant(db, 'org_old')
      await live('org_new')
      const broken = { ...adminDeps, transaction: async () => Promise.reject(new Error('connection lost')) }
      await expect(actions.restore(broken, 'org_old', 'org_new')).rejects.toThrow('connection lost')
      expect((await get('org_new')).status).toBe('active')
      expect(await smsTokenFor('org_old', 'org_new')).toBe('token')

      // Half moved, so the old organization cannot simply be unlocked.
      await expect(actions.unlock(adminDeps, 'org_old')).rejects.toThrow('stopped halfway')
      await actions.restore(adminDeps, 'org_old', 'org_new')
      expect(await smsTokenFor('org_new')).toBe('token')
    })

    it('waits for the lease of a restore that crashed, then finishes it (AC-20)', async () => {
      await live('org_old')
      await lifecycle.lockTenant(db, 'org_old')
      await live('org_new')
      const lease = (await lifecycle.claimLease(db, 'org_new', { statuses: ['active'] }))!
      await lifecycle.pauseForRestore(db, 'org_new', lease.leaseToken!)
      onSleep = async () => {
        if (slept.length === 1) await crash('org_new')
      }
      await actions.restore(adminDeps, 'org_old', 'org_new')
      expect(slept).toHaveLength(2)
      expect((await get('org_new')).status).toBe('active')
    })

    it('lets a delete during the pause win (AC-20)', async () => {
      await live('org_old')
      await lifecycle.lockTenant(db, 'org_old')
      await live('org_new')
      onSleep = () => lifecycle.lockTenant(db, 'org_new')
      await expect(actions.restore(adminDeps, 'org_old', 'org_new')).rejects.toThrow('now pending_deletion')
      expect((await get('org_new')).status).toBe('pending_deletion')
    })
  })
})
