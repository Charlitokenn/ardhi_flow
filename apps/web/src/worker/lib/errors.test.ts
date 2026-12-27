import { drizzle } from 'drizzle-orm/neon-http'
import { sql } from 'drizzle-orm'
import { neon } from '@neondatabase/serverless'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isDatabaseUnreachable, safeErrorInfo } from './errors'

// The real driver and the real Drizzle wrapper, because isDatabaseUnreachable
// depends on how both word their errors and an upgrade may change that.
async function failWith(respond: () => Promise<Response>): Promise<unknown> {
  vi.stubGlobal('fetch', respond)
  try {
    await drizzle(neon('postgres://u:pw@db.test/x')).execute(sql`select ${'Asha Mdoe'}`)
  } catch (err) {
    return err
  }
  throw new Error('Expected a failure')
}
afterEach(() => vi.unstubAllGlobals())

describe('isDatabaseUnreachable', () => {
  it.each([
    ['the connection fails', async () => { throw new TypeError('fetch failed') }, true],
    ['Neon answers 503', async () => new Response('down', { status: 503 }), true],
    ['Neon answers 404', async () => new Response('no', { status: 404 }), false],
    ['Postgres refuses the statement', async () => Response.json({ message: 'dup', code: '23505' }, { status: 400 }), false],
  ])('when %s', async (_name, respond, expected) => {
    expect(isDatabaseUnreachable(await failWith(respond))).toBe(expected)
  })

  it('is false for anything that is not a database error', () => {
    expect(isDatabaseUnreachable(new Error('Server error (HTTP status 500)'))).toBe(false)
    expect(isDatabaseUnreachable('down')).toBe(false)
  })
})

describe('safeErrorInfo', () => {
  it('names the constraint and table, never a value (AC-11)', async () => {
    const err = await failWith(async () =>
      Response.json({ message: 'duplicate Asha Mdoe', code: '23505', constraint: 'c_unique', table: 'contacts', detail: 'Asha Mdoe' }, { status: 400 }))
    expect(String((err as Error).message)).toContain('Asha Mdoe')
    expect(safeErrorInfo(err)).toBe('NeonDbError code=23505 constraint=c_unique table=contacts')
  })
})
