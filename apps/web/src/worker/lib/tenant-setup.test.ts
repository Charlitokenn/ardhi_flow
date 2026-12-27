import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { TENANT_MIGRATIONS } from './tenant-migrations'
import { SETUP_REQUEST_OVERHEAD } from './tenant-setup'

describe('setup limits', () => {
  it('stays well inside the 50 outside requests of the Workers free plan', () => {
    // Failing here? Squash the oldest tenant migrations into one file for new
    // tenants, split the setup over two runs, or move to a paid plan.
    expect(SETUP_REQUEST_OVERHEAD + TENANT_MIGRATIONS.length).toBeLessThanOrEqual(45)
  })

  it('never deletes a Neon project from code the Worker runs (AC-19)', () => {
    const root = path.resolve(import.meta.dirname, '..')
    const offenders = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts') && !file.endsWith('neon-api.ts'))
      .filter((file) => /deleteNeonProject|neon-api['"]\)|import \* as .*neon-api/.test(readFileSync(path.join(root, file), 'utf8')))
    expect(offenders).toEqual([])
  })
})
