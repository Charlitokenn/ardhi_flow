import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { neon } from '@neondatabase/serverless'
import { PgDialect } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/neon-http'
import type { SQL } from 'drizzle-orm'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as schema from '../../../drizzle/tenant/schema'
import type { TenantDb } from '../lib/tenant-db'
import { startNeonHttpProxy } from '../test/neon-http-proxy'
import type { Env } from '../types'

const mocks = vi.hoisted(() => ({ db: null as unknown, getLogs: null as unknown, submit: null as unknown }))
vi.mock('../lib/tenant-db', () => ({ getTenantDbForOrg: async () => ({ ok: true, db: mocks.db, keyring: {} }) }))
vi.mock('../lib/sms-settings', () => ({
  loadSmsSettings: async () => ({
    senderId: 'S',
    client: { getLogs: mocks.getLogs, sendMulti: mocks.submit, sendSingle: mocks.submit },
  }),
}))

const { claimCampaign, handleSmsSendQueue } = await import('./send-sms')

// A chunk whose earlier attempt may have reached NextSMS (spec 0004, AC-14).
describe('crash recovery from the NextSMS logs', () => {
  const phone = (i: number) => `2557${String(i).padStart(8, '0')}`
  let updates: SQL[]

  function setUp(size: number, answer: (offset: number) => unknown) {
    updates = []
    const rows = Array.from({ length: size }, (_, i) => ({
      id: `row-${i}`,
      phoneNumber: phone(i),
      body: 'x',
      submitAttemptedAt: new Date(Date.now() - 130_000),
    }))
    mocks.db = {
      select: () => ({ from: () => ({ where: async () => rows }) }),
      execute: async (query: SQL) => void updates.push(query),
    }
    mocks.submit = vi.fn()
    mocks.getLogs = vi.fn(async ({ offset = 0 }: { offset?: number }) => answer(offset))
  }
  const page = (total: number, offset: number) => ({
    ok: true,
    data: {
      results: Array.from({ length: Math.max(0, Math.min(200, total - offset)) }, (_, i) => ({
        to: phone(offset + i),
        messageId: String(offset + i),
      })),
    },
  })
  async function run() {
    const message = { body: { orgId: 'o', campaignId: 'c', batchRef: 'b' }, ack: vi.fn(), retry: vi.fn() }
    await handleSmsSendQueue({ messages: [message] } as never, {} as Env)
    // The first statement writes the results, the second finalises the campaign.
    const params = updates.length ? new PgDialect().sqlToQuery(updates[0]).params : []
    const count = (value: string) => params.filter((p) => p === value).length
    return { message, sent: count('SENT'), failed: count('FAILED') }
  }

  it.each([[2, 1], [200, 2], [201, 2], [500, 3]])('recovers all %i accepted messages in %i call(s)', async (size, calls) => {
    setUp(size, (offset) => page(size, offset))
    expect(await run()).toMatchObject({ sent: size, failed: 0 })
    expect(mocks.getLogs).toHaveBeenCalledTimes(calls)
    expect(mocks.submit).not.toHaveBeenCalled()
  })

  it('fails only the messages NextSMS has no entry for', async () => {
    setUp(500, (offset) => page(450, offset))
    expect(await run()).toMatchObject({ sent: 450, failed: 50 })
  })

  it('writes nothing and tries again later when a later page cannot be read', async () => {
    setUp(500, (offset) => (offset === 0 ? page(500, 0) : { ok: false, kind: 'unknown', status: 503, message: 'down' }))
    const { message } = await run()
    expect(updates).toHaveLength(0)
    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 120 })
    expect(mocks.submit).not.toHaveBeenCalled()
  })
})

// Needs real row locks, so it runs only against a throwaway Postgres, like
// lib/tenant-lifecycle.test.ts. Never point it at Neon.
const SERVER_URL = process.env.LIFECYCLE_TEST_PG_URL

describe.skipIf(!SERVER_URL)('claiming a campaign on Postgres (spec 0004, AC-11)', () => {
  const NAME = 'sms_claim_test'
  const db = drizzle(neon(`postgres://u:p@tenant.test/${NAME}`), { schema }) as TenantDb
  const totals = {
    recipientCount: 1,
    skipped: { optedOut: 0, nothingDue: 0, noValidNumber: 0, duplicateNumber: 0, tooLong: 0 },
    senderId: 'S',
    sentBy: 'user_1',
  }
  let admin: pg.Client
  let tenant: pg.Pool
  let proxy: { close: () => Promise<void> }

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: SERVER_URL })
    await admin.connect()
    await admin.query(`drop database if exists ${NAME} with (force)`)
    await admin.query(`create database ${NAME}`)
    const url = new URL(SERVER_URL!)
    url.pathname = `/${NAME}`
    tenant = new pg.Pool({ connectionString: url.toString() })
    // The drop in afterAll can cut a connection that is still closing.
    tenant.on('error', () => undefined)
    const dir = path.resolve(import.meta.dirname, '../../../drizzle/tenant/migrations')
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      await tenant.query(readFileSync(path.join(dir, file), 'utf8'))
    }
    // Holds every claim open after it has looked for other SENDING campaigns,
    // so claims that are not serialised always overlap.
    await tenant.query(`
      create function hold_claim() returns trigger language plpgsql as $$ begin perform pg_sleep(0.3); return new; end $$;
      create trigger hold_claim before update on sms_campaigns for each row when (new.status = 'SENDING') execute function hold_claim()`)
    proxy = await startNeonHttpProxy(SERVER_URL!)
  })
  afterAll(async () => {
    await proxy.close()
    await tenant.end()
    await admin.query(`drop database if exists ${NAME} with (force)`)
    await admin.end()
  })
  beforeEach(() => tenant.query('delete from sms_campaigns'))

  const draft = async () =>
    (await tenant.query("insert into sms_campaigns (name, type, template_body) values ('c', 'GENERAL', 'x') returning id")).rows[0].id as string

  it('lets only one of several drafts start at the same instant', async () => {
    const ids = await Promise.all([draft(), draft(), draft()])
    const won = await Promise.all(ids.map((id) => claimCampaign(db, id, totals)))
    expect(won.filter(Boolean)).toHaveLength(1)
    const { rows } = await tenant.query('select id, sent_by, recipient_count from sms_campaigns where status = $1', ['SENDING'])
    expect(rows).toEqual([{ id: ids[won.indexOf(true)], sent_by: 'user_1', recipient_count: 1 }])
  })

  it('claims one draft once, and frees the next when the first is done', async () => {
    const [first, second] = [await draft(), await draft()]
    expect((await Promise.all([claimCampaign(db, first, totals), claimCampaign(db, first, totals)])).filter(Boolean)).toHaveLength(1)
    expect(await claimCampaign(db, second, totals)).toBe(false)
    await tenant.query("update sms_campaigns set status = 'SENT' where id = $1", [first])
    expect(await claimCampaign(db, second, totals)).toBe(true)
  })
})
