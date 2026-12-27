import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createResilientNeon } from './resilient-neon'

// The real driver over a stubbed fetch, as in errors.test.ts.
const OLD = 'postgres://u:old@tenant.test/db'
const NEW = 'postgres://u:new@tenant.test/db'
const BAD_PASSWORD = { message: 'password authentication failed for user', code: '28P01' }

let sent: { connection: string; body: { query?: string; queries?: { query: string }[] } }[]
let answer: (connection: string) => Response
const refresh = vi.fn<() => Promise<string | null>>()
const result = { command: 'SELECT', rowCount: 1, rows: [['1']], fields: [{ name: 'n', dataTypeID: 25 }] }

const ok = () => Response.json(sent.at(-1)?.body.queries ? { results: sent.at(-1)?.body.queries?.map(() => result) } : result)
const refuse = (error: object) => Response.json(error, { status: 400 })
const connections = () => sent.map((s) => s.connection)

beforeEach(() => {
  sent = []
  answer = (connection) => (connection === NEW ? ok() : refuse(BAD_PASSWORD))
  refresh.mockReset().mockResolvedValue(NEW)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
    const connection = new Headers(init.headers).get('neon-connection-string') ?? ''
    sent.push({ connection, body: JSON.parse(String(init.body)) })
    return answer(connection)
  })
  return () => vi.unstubAllGlobals()
})

describe('a tenant password that changed (spec 0007, AC-9)', () => {
  it('replays the same query once on the new connection', async () => {
    const client = createResilientNeon(OLD, refresh)
    expect(await client.query('select $1', ['a'])).toEqual([{ n: '1' }])
    expect(connections()).toEqual([OLD, NEW])
    expect(sent[1].body).toEqual(sent[0].body)
  })

  it('replays a whole batch, with the same statements in the same order', async () => {
    const client = createResilientNeon(OLD, refresh)
    await client.transaction([client.query('insert 1'), client.query('insert 2')])
    expect(connections()).toEqual([OLD, NEW])
    expect(sent[1].body.queries?.map((q) => q.query)).toEqual(['insert 1', 'insert 2'])
  })

  it('looks the connection up once for queries that fail together, and keeps it', async () => {
    const client = createResilientNeon(OLD, refresh)
    await Promise.all([client.query('a'), client.query('b')])
    await client.query('c')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(connections().at(-1)).toBe(NEW)
    expect(sent).toHaveLength(5)
  })

  it('stops after one replay when the new password is refused too', async () => {
    answer = () => refuse(BAD_PASSWORD)
    const client = createResilientNeon(OLD, refresh)
    await expect(client.query('a')).rejects.toMatchObject({ code: '28P01' })
    expect(sent).toHaveLength(2)
    // A later query in the same request is sent once, not replayed again.
    await expect(client.query('b')).rejects.toMatchObject({ code: '28P01' })
    expect(sent).toHaveLength(3)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['the tenant is no longer active', () => refresh.mockResolvedValue(null)],
    ['the lookup fails', () => refresh.mockRejectedValue(new Error(NEW))],
  ])('gives back the first error when %s, and logs no connection', async (_name, arrange) => {
    arrange()
    await expect(createResilientNeon(OLD, refresh).query('a')).rejects.toMatchObject({ code: '28P01' })
    expect(sent).toHaveLength(1)
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('postgres://')
  })
})

describe('any other failure is never replayed (AC-10)', () => {
  it.each([
    ['a refused statement', () => refuse({ message: 'duplicate key', code: '23505' })],
    ['a lost connection', () => { throw new TypeError('fetch failed') }],
    ['an unavailable database', () => new Response('down', { status: 503 })],
  ])('%s', async (_name, respond) => {
    answer = respond
    const client = createResilientNeon(OLD, refresh)
    await expect(client.transaction([client.query('insert 1')])).rejects.toThrow()
    expect(sent).toHaveLength(1)
    expect(refresh).not.toHaveBeenCalled()
  })
})
