import { createMiddleware } from 'hono/factory'
import { knownError } from '../lib/errors'
import type { Env, Variables } from '../types'

export const isAdmin = (orgRole: string) => orgRole === 'org:admin'

// Place it before zValidator, so a member is refused before anything is read.
// Every write route is listed in permissions.test.ts (spec 0007, "Permissions").
export const requireAdmin = () =>
  createMiddleware<{ Bindings: Env; Variables: Variables }>(async (c, next) => {
    if (!isAdmin(c.get('orgRole'))) return knownError(c, 'admin_only')
    await next()
  })
