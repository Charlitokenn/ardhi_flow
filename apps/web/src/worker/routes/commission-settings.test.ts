import {beforeEach, describe, expect, it, vi} from 'vitest'
import {createHarness} from '../test/worker-harness'

vi.mock('hono-party', () => ({partyserverMiddleware: () => (_c: unknown, next: () => Promise<void>) => next()}))
vi.mock('../durable-objects/tenant-presence', () => ({TenantPresence: class {}, verifyPresenceConnection: vi.fn(), closePresence: vi.fn()}))

// The defaults the New Contract sheet starts from (spec 0005, Value sourcing).
let h: Awaited<ReturnType<typeof createHarness>>
beforeEach(async () => {
    for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined)
    h = await createHarness()
})

describe('GET /api/commission-settings (0005 AC-5, AC-6)', () => {
    it('falls back to 5 percent, 1 month and a 10 percent cancellation fee', async () => {
        const res = await h.call('/api/commission-settings')

        expect(res.status).toBe(200)
        expect(res.body).toEqual({defaultCommissionPercent: 5, defaultPayoutMonths: 1, defaultCancellationFeePercent: 10})
    })

    it('answers with the company settings as numbers, taking the newest row', async () => {
        const row: Record<string, unknown> = {
            id: 's1', default_commission_percent: '7', default_payout_months: 4, default_cancellation_fee_percent: '0', updated_at: '2027-01-01 00:00:00+00',
        }
        h.state.tenant = ({query}) => {
            const columns = [...query.slice(0, query.indexOf(' from ')).matchAll(/"(\w+)"(?=,|$)/g)].map((match) => match[1])
            return {rows: [columns.map((column) => row[column])]}
        }

        const res = await h.call('/api/commission-settings')

        expect(res.body).toEqual({defaultCommissionPercent: 7, defaultPayoutMonths: 4, defaultCancellationFeePercent: 0})
        expect(h.seen('tenant.test')[0].query).toMatch(/order by .*"updated_at" desc limit/)
    })
})
