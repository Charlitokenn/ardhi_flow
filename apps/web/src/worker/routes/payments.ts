import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { createInsertSchema } from 'drizzle-zod'
import { desc, eq } from 'drizzle-orm'
import type { Env, Variables } from '../types'
import { requireAdmin } from '../middleware/require-admin'
import { contractPayments } from '../../../drizzle/tenant/schema'

// createdBy is always the signed in user (spec 0007, AC-17).
const insertPaymentSchema = createInsertSchema(contractPayments).omit({ id: true, createdAt: true, createdBy: true })

const paymentsRoute = new Hono<{ Bindings: Env; Variables: Variables }>()
  .get('/', async (c) => {
    const rows = await c.get('tenantDb')
      .query.contractPayments.findMany({
        with: {
          contract: {
            with: {
              project: true,
              contractPlots: {
                with: {plot: true},
              },
            },
          },
          client: true,
          account: true,
          allocations: true,
        },
        orderBy: [desc(contractPayments.receivedAt)],
      })
    return c.json(rows)
  })
  .post('/', zValidator('json', insertPaymentSchema), async (c) => {
    const input = c.req.valid('json')
    const [created] = await c.get('tenantDb').insert(contractPayments).values({ ...input, createdBy: c.get('userId') }).returning()
    return c.json(created, 201)
  })
  .delete('/:id', requireAdmin(), async (c) => {
    const id = c.req.param('id')
    const [deleted] = await c.get('tenantDb')
      .delete(contractPayments)
      .where(eq(contractPayments.id, id))
      .returning()
    if (!deleted) return c.json({ error: 'Not found' }, 404)
    return c.json({ success: true })
  })

export default paymentsRoute
