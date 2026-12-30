import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {Hono} from 'hono'
import {
    commissionPayouts,
    contacts,
    contractInstallments,
    contractPlots,
    plotSaleContracts,
    plots,
} from '../../../drizzle/tenant/schema'
import type {Env, Variables} from '../types'
import contractsRoute from './contracts'

// POST /api/contracts for real, with only the tenant database stubbed (the
// system boundary). What Postgres itself enforces, such as the guarded plot
// update, is not covered here.

type Row = Record<string, unknown>

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const PROJECT = uuid(1)
const CLIENT = uuid(2)
const PLOTS = [uuid(11), uuid(12), uuid(13)]

const plotRow = (id: string, index: number) => ({
    id, plotNumber: String(index + 1), projectId: PROJECT, availability: 'AVAILABLE', activeContractId: null,
    isDeleted: false, pricePerSqm: '25000', surveyedSize: null, unsurveyedSize: '400',
})

function makeTenantDb() {
    const inserted = new Map<unknown, Row[]>()
    const updated: unknown[] = []
    const rows = new Map<unknown, Row[]>([
        [plotSaleContracts, []],
        [plots, PLOTS.map(plotRow)],
        [contractPlots, []],
        [contacts, [{id: CLIENT, contactType: 'CLIENT', isDeleted: false}]],
    ])
    const db = {
        select: () => ({
            from: (table: unknown) => ({
                where: () => Object.assign(Promise.resolve(rows.get(table)), {limit: async () => rows.get(table)}),
            }),
        }),
        insert: (table: unknown) => ({
            values: (values: Row | Row[]) => {
                inserted.set(table, [values].flat())
            },
        }),
        update: (table: unknown) => {
            updated.push(table)
            return {set: () => ({where: () => undefined})}
        },
        execute: () => undefined,
        batch: vi.fn(async (): Promise<unknown[]> => []),
    }
    return {db, inserted, updated, rows}
}

function post(db: unknown, overrides: Row = {}) {
    return new Hono<{ Bindings: Env; Variables: Variables }>()
        .use(async (c, next) => {
            c.set('tenantDb', db as Variables['tenantDb'])
            c.set('userId', 'user_1')
            await next()
        })
        .route('/api/contracts', contractsRoute)
        .request('/api/contracts', {
            method: 'POST',
            headers: {'content-type': 'application/json'},
            body: JSON.stringify({
                id: uuid(99),
                projectId: PROJECT,
                clientContactId: CLIENT,
                plots: [
                    {plotId: PLOTS[0], allocatedValue: 10_000_000},
                    {plotId: PLOTS[1], allocatedValue: 7_654_321},
                    {plotId: PLOTS[2], allocatedValue: 3_333_337},
                ],
                purchasePlan: 'DOWNPAYMENT',
                termMonths: 12,
                startDate: '2027-01-15',
                downpaymentPercent: 20,
                cancellationFeePercent: 10,
                ...overrides,
            }),
        })
}

// The start date must sit within a year of today.
beforeEach(() => {
    vi.useFakeTimers({toFake: ['Date'], now: new Date('2027-01-10T09:00:00Z')})
})
afterEach(() => {
    vi.useRealTimers()
})

describe('POST /api/contracts schedule (spec 0009)', () => {
    it('stores 12 payments per plot for a 12 month downpayment contract, and the term as typed (AC-1, AC-8)', async () => {
        const {db, inserted} = makeTenantDb()

        const res = await post(db)

        expect(res.status).toBe(201)
        expect(await res.json()).toMatchObject({totalContractValue: 20_987_658, downpaymentAmount: 4_197_531, financedAmount: 16_790_127})
        expect(inserted.get(plotSaleContracts)).toEqual([expect.objectContaining({termMonths: 12, downpaymentAmount: '4197531', financedAmount: '16790127'})])
        const stored = inserted.get(contractInstallments)!
        for (const [index, price] of [10_000_000, 7_654_321, 3_333_337].entries()) {
            const own = stored.filter((row) => row.plotId === PLOTS[index])
            expect(own.map((row) => row.installmentNo)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
            expect(own.reduce((total, row) => total + Number(row.amountDue), 0)).toBe(price)
        }
        // The rows the review step shows for this sale: per number, over all plots.
        const row = (installmentNo: number) => {
            const same = stored.filter((r) => r.installmentNo === installmentNo)
            return {dueDates: [...new Set(same.map((r) => r.dueDate))], amount: same.reduce((total, r) => total + Number(r.amountDue), 0)}
        }
        expect(row(0)).toEqual({dueDates: ['2027-01-15'], amount: 4_197_531})
        expect(row(1)).toEqual({dueDates: ['2027-02-15'], amount: 1_526_373})
        expect(row(11)).toEqual({dueDates: ['2027-12-15'], amount: 1_526_397})
        expect(db.batch).toHaveBeenCalledOnce()
    })

    it('stores a cash purchase as one payment on the start date (AC-3)', async () => {
        const {db, inserted} = makeTenantDb()

        const res = await post(db, {plots: [{plotId: PLOTS[0], allocatedValue: 5_555_555}], purchasePlan: 'FLAT_RATE', termMonths: 1, downpaymentPercent: null})

        expect(res.status).toBe(201)
        expect(inserted.get(contractInstallments)).toEqual([
            expect.objectContaining({installmentNo: 1, dueDate: '2027-01-15', originalDueDate: '2027-01-15', amountDue: '5555555'}),
        ])
        expect(inserted.has(commissionPayouts)).toBe(false)
    })

    it('refuses a downpayment plan with a term of 1 and stores nothing (AC-5)', async () => {
        const {db, inserted} = makeTenantDb()

        const res = await post(db, {termMonths: 1})

        expect(res.status).toBe(422)
        expect(await res.json()).toEqual({error: 'invalid', fields: {termMonths: 'For a cash purchase, pick Flat rate with a term of 1'}})
        expect(inserted.size).toBe(0)
        expect(db.batch).not.toHaveBeenCalled()
    })

    it('refuses a plot whose installments would fall under 1 shilling, and stores nothing (AC-6)', async () => {
        const {db, inserted} = makeTenantDb()

        const res = await post(db, {
            termMonths: 10,
            plots: [{plotId: PLOTS[0], allocatedValue: 10}, {plotId: PLOTS[1], allocatedValue: 1_000_000}],
        })

        expect(res.status).toBe(422)
        expect(await res.json()).toEqual({
            error: 'invalid',
            fields: {'plots.0.allocatedValue': 'This price leaves an installment under 1 shilling over 9 installments'},
        })
        expect(inserted.size).toBe(0)
    })

    it('works out the amounts itself, whatever the request adds', async () => {
        const {db, inserted} = makeTenantDb()

        await post(db, {
            plots: [{plotId: PLOTS[0], allocatedValue: 1_000_000}], termMonths: 2,
            downpaymentAmount: 1, financedAmount: 1, installments: [{installmentNo: 0, amountDue: 1}],
        })

        expect(inserted.get(contractInstallments)!.map((row) => row.amountDue)).toEqual(['200000', '800000'])
    })

    it('changes no saved contract or installment: only plots are updated (AC-10)', async () => {
        const {db, updated} = makeTenantDb()

        await post(db)

        expect(updated).toEqual([plots])
    })
})

describe('POST /api/contracts when saves race (spec 0005)', () => {
    const sold = PLOTS.map((id, index) => ({...plotRow(id, index), availability: 'SOLD', activeContractId: uuid(98)}))

    // Which one Postgres reports depends on the order it checks them in. A
    // plot the guarded update skipped has no contract plot row, so either
    // installment foreign key can be the one that fails.
    it.each([
        'contract_plots_plot_active_unique',
        'contract_installments_contract_plot_plot_fk',
        'contract_installments_contract_plot_id_contract_plots_id_fk',
    ])('answers 409 with the plots when another sale wins and %s fails (AC-10)', async (constraint) => {
        const {db, rows} = makeTenantDb()
        db.batch.mockImplementation(async () => {
            rows.set(plots, [sold[0], ...PLOTS.slice(1).map((id, index) => plotRow(id, index + 1))])
            throw new Error('Failed query', {cause: Object.assign(new Error('refused'), {constraint})})
        })

        const res = await post(db)

        expect(res.status).toBe(409)
        expect(await res.json()).toEqual({error: 'plots_unavailable', plotNumbers: ['1']})
    })

    // Stands in for a copy of this request (or another sale) that commits
    // after the first lookup and before the plots are read.
    const commitBeforePlotsAreRead = ({db, rows}: ReturnType<typeof makeTenantDb>, contracts: Row[]) => {
        const {select} = db
        db.select = () => ({
            from: (table: unknown) => {
                if (table === plots) {
                    rows.set(plots, sold)
                    rows.set(plotSaleContracts, contracts)
                }
                return select().from(table)
            },
        })
    }

    it('returns the saved contract when a copy of the same request saved first (AC-13)', async () => {
        const tenant = makeTenantDb()
        commitBeforePlotsAreRead(tenant, [{
            id: uuid(99), totalContractValue: '20987658', downpaymentAmount: '4197531', financedAmount: '16790127', commissionAmount: '0',
        }])

        const res = await post(tenant.db)

        expect(res.status).toBe(200)
        expect(await res.json()).toMatchObject({id: uuid(99), totalContractValue: 20_987_658})
        expect(tenant.db.batch).not.toHaveBeenCalled()
    })

    it('still answers 409 when a different contract took the plots (AC-10)', async () => {
        const tenant = makeTenantDb()
        commitBeforePlotsAreRead(tenant, [])

        const res = await post(tenant.db)

        expect(res.status).toBe(409)
        expect(await res.json()).toEqual({error: 'plots_unavailable', plotNumbers: ['1', '2', '3']})
        expect(tenant.db.batch).not.toHaveBeenCalled()
    })
})
