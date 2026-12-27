import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CatalogUnavailableError } from '../lib/errors'
import { readCatalog } from './catalog'

const env = { CATALOG_DATABASE_URL: 'postgres://u:pw@catalog.test/db' }
const read = () => readCatalog(env, (db) => db.execute(sql`select 1`))
const row = () => Response.json({ command: 'SELECT', rowCount: 0, rows: [], fields: [] })
const fetchMock = vi.fn<typeof fetch>()

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

describe('readCatalog (spec 0007, AC-7)', () => {
  it('recovers when the second try works', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(row())
    await expect(read()).resolves.toMatchObject({ rows: [] })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('gives a catalog that never answers 5 seconds, twice, with a fresh limit each time', async () => {
    const limits: number[] = []
    const realTimeout = AbortSignal.timeout.bind(AbortSignal)
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      limits.push(ms)
      return realTimeout(5)
    })
    const signals: unknown[] = []
    fetchMock.mockImplementation((_input, init) => new Promise((_resolve, reject) => {
      signals.push(init?.signal)
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
    }))

    await expect(read()).rejects.toBeInstanceOf(CatalogUnavailableError)
    expect(limits).toEqual([5_000, 5_000])
    expect(new Set(signals).size).toBe(2)
  })

  it('does not repeat or relabel an answer from the database itself', async () => {
    fetchMock.mockResolvedValue(Response.json({ message: 'no such table', code: '42P01' }, { status: 400 }))
    const error = await read().catch((err: unknown) => err)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(CatalogUnavailableError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
