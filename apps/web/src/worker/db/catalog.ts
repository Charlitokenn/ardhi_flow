import { neon } from '@neondatabase/serverless'
import { drizzle, type NeonHttpDatabase } from 'drizzle-orm/neon-http'
import * as schema from '../../../drizzle/catalog/schema'
import { CatalogUnavailableError, isDatabaseUnreachable } from '../lib/errors'
import type { Env } from '../types'

type CatalogDb = NeonHttpDatabase<typeof schema>
type CatalogEnv = Pick<Env, 'CATALOG_DATABASE_URL'>

const READ_TIMEOUT_MS = 5_000
const RETRY_DELAY_MS = 200

// neon-http has no persistent connection to pool or close — each query is
// just an HTTPS fetch — so "caching" this only saves re-creating the tiny
// wrapper object across requests within the same warm isolate. Harmless if
// it gets re-created on a cold start.
let cached: CatalogDb | null = null

export function getCatalogDb(connectionString: string): CatalogDb {
  if (!cached) {
    cached = drizzle(neon(connectionString), { schema })
  }
  return cached
}

// Reads the catalog, twice at most, each try for at most 5 seconds. Throws
// CatalogUnavailableError when it cannot be reached (spec 0007, AC-7). Reads
// only, because `fn` may run twice.
//
// Each try has its own client: a time limit on the shared one above would
// cancel every later query once it had passed.
export async function readCatalog<T>(env: CatalogEnv, fn: (db: CatalogDb) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const signal = AbortSignal.timeout(READ_TIMEOUT_MS)
    try {
      return await fn(drizzle(neon(env.CATALOG_DATABASE_URL, { fetchOptions: { signal } }), { schema }))
    } catch (err) {
      // A timeout while the answer is being read is not wrapped by the driver.
      if (!isDatabaseUnreachable(err) && !signal.aborted) throw err
      if (attempt === 2) throw new CatalogUnavailableError(err)
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
    }
  }
}

// A catalog write on the request path: tried once, because a lost answer does
// not say whether it was saved, and reported the same way as a failed read.
export async function writeCatalog<T>(env: CatalogEnv, fn: (db: CatalogDb) => Promise<T>): Promise<T> {
  try {
    return await fn(getCatalogDb(env.CATALOG_DATABASE_URL))
  } catch (err) {
    throw isDatabaseUnreachable(err) ? new CatalogUnavailableError(err) : err
  }
}
