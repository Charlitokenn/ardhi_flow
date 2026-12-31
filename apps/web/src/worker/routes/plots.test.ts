import {beforeEach, describe, expect, it, vi} from 'vitest'
import {createHarness} from '../test/worker-harness'

vi.mock('hono-party', () => ({partyserverMiddleware: () => (_c: unknown, next: () => Promise<void>) => next()}))
vi.mock('../durable-objects/tenant-presence', () => ({TenantPresence: class {}, verifyPresenceConnection: vi.fn(), closePresence: vi.fn()}))

// What spec 0005 (AC-4) asks of the plot routes: a sound price per sqm, and no
// way to touch the fields only a sale may change.
const PRICE_ERROR = 'pricePerSqm must be a whole number of shillings greater than 0'
const plot = {projectId: crypto.randomUUID(), plotNumber: '7', unsurveyedSize: '400'}
const saleFields = {availability: 'SOLD', activeContractId: crypto.randomUUID(), contactId: crypto.randomUUID()}

let h: Awaited<ReturnType<typeof createHarness>>
beforeEach(async () => {
    for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined)
    h = await createHarness()
    h.state.tenant = () => ({rows: [['plot-1']]})
})
const writes = () => h.seen('tenant.test')

const single = [
    ['adding a plot', '/api/plots', 'POST', 201],
    ['editing a plot', '/api/plots/x', 'PATCH', 200],
] as const

describe.each(single)('price per sqm when %s (0005 AC-4)', (_name, path, method, ok) => {
    it.each(['0', '12.5', '-5', '007', 'abc', ''])('refuses "%s" and stores nothing', async (pricePerSqm) => {
        const res = await h.call(path, {method, json: {...plot, pricePerSqm}})

        expect(res).toMatchObject({status: 422, body: {error: PRICE_ERROR}})
        expect(writes()).toHaveLength(0)
    })

    it('stores a whole number of shillings', async () => {
        expect((await h.call(path, {method, json: {...plot, pricePerSqm: '25000'}})).status).toBe(ok)
        expect(writes()[0].params).toContain('25000')
    })

    it('may be left empty', async () => {
        expect((await h.call(path, {method, json: {...plot, pricePerSqm: null}})).status).toBe(ok)
    })
})

describe('fields only a sale may change (0005 AC-4)', () => {
    it.each([
        ['adding a plot', '/api/plots', 'POST', {...plot, ...saleFields}],
        ['editing a plot', '/api/plots/x', 'PATCH', {plotNumber: '7', ...saleFields}],
        ['importing plots', '/api/plots/bulk', 'POST', {rows: [{...plot, ...saleFields}]}],
    ])('are ignored when %s', async (_name, path, method, json) => {
        await h.call(path, {method, json})

        expect(writes()).toHaveLength(1)
        const {params} = writes()[0]
        expect(params).toContain('7')
        for (const value of Object.values(saleFields)) expect(params).not.toContain(value)
    })
})

describe('importing plots (0005 AC-4)', () => {
    it('fails a row with a bad price, and still adds the others', async () => {
        const res = await h.call('/api/plots/bulk', {
            method: 'POST',
            json: {rows: [{...plot, pricePerSqm: '25000'}, {...plot, pricePerSqm: '0'}, plot]},
        })

        expect(res.body).toEqual({
            created: 2,
            results: [
                {row: 1, status: 'created', id: 'plot-1'},
                {row: 2, status: 'failed', reason: PRICE_ERROR},
                {row: 3, status: 'created', id: 'plot-1'},
            ],
        })
        expect(writes()).toHaveLength(2)
        expect(writes()[0].params).toContain('25000')
    })
})
