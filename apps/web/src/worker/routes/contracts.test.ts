import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {Hono} from 'hono'
import {getTableName, type SQL, type Table} from 'drizzle-orm'
import {PgDialect} from 'drizzle-orm/pg-core'
import {
    commissionPayouts,
    contacts,
    contractEvents,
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
const AGENT = uuid(3)
const PLOTS = [uuid(11), uuid(12), uuid(13)]

const plotRow = (id: string, index: number) => ({
    id, plotNumber: String(index + 1), projectId: PROJECT, availability: 'AVAILABLE', activeContractId: null,
    isDeleted: false, pricePerSqm: '25000', surveyedSize: null, unsurveyedSize: '400',
})

function makeTenantDb() {
    const inserted = new Map<unknown, Row[]>()
    const updated: unknown[] = []
    const plotChanges: Row[] = []
    const rawInserts: SQL[] = []
    const rows = new Map<unknown, Row[]>([
        [plotSaleContracts, []],
        [plots, PLOTS.map(plotRow)],
        [contractPlots, []],
        [contacts, [
            {id: CLIENT, contactType: 'CLIENT', isDeleted: false},
            {id: AGENT, contactType: 'SALES_AGENT', isDeleted: false},
        ]],
    ])
    // Each write answers with what it writes to, so a test can read the batch.
    const db = {
        select: () => ({
            from: (table: unknown) => ({
                where: () => Object.assign(Promise.resolve(rows.get(table)), {limit: async () => rows.get(table)}),
            }),
        }),
        insert: (table: Table) => ({
            values: (values: Row | Row[]) => {
                inserted.set(table, [values].flat())
                return `insert ${getTableName(table)}`
            },
        }),
        update: (table: Table) => {
            updated.push(table)
            return {
                set: (values: Row) => {
                    plotChanges.push(values)
                    return {where: () => `update ${getTableName(table)}`}
                },
            }
        },
        execute: (statement: SQL) => {
            rawInserts.push(statement)
            return 'insert contract_plots'
        },
        batch: vi.fn<(statements: unknown[]) => Promise<unknown[]>>(async () => []),
    }
    return {db, inserted, updated, plotChanges, rawInserts, rows}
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

describe('POST /api/contracts stores the whole sale (spec 0005)', () => {
    const flatRate = {
        plots: [{plotId: PLOTS[0], allocatedValue: 9_500_000}], purchasePlan: 'FLAT_RATE', termMonths: 12, downpaymentPercent: null,
    }
    const withAgent = {salesAgentContactId: AGENT, commissionPercent: 5, commissionPayoutMonths: 3}

    it('saves an active contract under the signed in user, with the terms as entered (AC-8, AC-12)', async () => {
        const {db, inserted} = makeTenantDb()

        const res = await post(db, {...flatRate, createdBy: 'user_9', status: 'COMPLETED'})

        expect(res.status).toBe(201)
        expect(await res.json()).toEqual({
            id: uuid(99), totalContractValue: 9_500_000, downpaymentAmount: 0, financedAmount: 9_500_000, commissionAmount: 0,
        })
        expect(inserted.get(plotSaleContracts)).toEqual([{
            id: uuid(99), projectId: PROJECT, clientContactId: CLIENT, createdBy: 'user_1', status: 'ACTIVE',
            startDate: '2027-01-15', termMonths: 12, purchasePlan: 'FLAT_RATE', totalContractValue: '9500000',
            downpaymentPercent: null, downpaymentAmount: '0', financedAmount: '9500000', cancellationFeePercent: '10',
            salesAgentContactId: null, commissionPercent: '0', commissionAmount: '0', commissionPayoutMonths: 1,
        }])
        expect(inserted.get(contractInstallments)).toHaveLength(12)
    })

    it('marks the plots sold to the client, under this contract (AC-8)', async () => {
        const {db, plotChanges} = makeTenantDb()

        await post(db)

        expect(plotChanges).toEqual([expect.objectContaining({availability: 'SOLD', activeContractId: uuid(99), contactId: CLIENT})])
    })

    // All or nothing rests on every write being in the one batch, and the plot
    // claim coming before the rows that depend on it.
    it('puts every write in one batch, with the plots claimed before their rows (AC-8, AC-10)', async () => {
        const {db} = makeTenantDb()

        await post(db, withAgent)

        expect(db.batch).toHaveBeenCalledOnce()
        expect(db.batch.mock.calls[0][0]).toEqual([
            'insert plot_sale_contracts',
            'update plots',
            'insert contract_plots',
            'insert contract_installments',
            'insert commission_payouts',
            'insert contract_events',
        ])
    })

    it('stores each agreed price against its own plot, and hangs the installments on that row (AC-3, AC-8)', async () => {
        const {db, inserted, rawInserts} = makeTenantDb()

        await post(db)

        const {params} = new PgDialect().sqlToQuery(rawInserts[0])
        const installments = inserted.get(contractInstallments)!
        for (const [index, price] of ['10000000', '7654321', '3333337'].entries()) {
            const at = params.indexOf(PLOTS[index])
            expect(params[at + 1]).toBe(price)
            const own = installments.filter((row) => row.plotId === PLOTS[index])
            expect(new Set(own.map((row) => row.contractPlotId))).toEqual(new Set([params[at - 1]]))
        }
        const ids = installments.map((row) => row.id)
        expect(new Set(ids).size).toBe(ids.length)
    })

    it('stores one payout per month for the agent (AC-6)', async () => {
        const {db, inserted} = makeTenantDb()

        const res = await post(db, withAgent)

        // 5 percent of 20,987,658 is 1,049,382.9.
        expect(await res.json()).toMatchObject({commissionAmount: 1_049_383})
        expect(inserted.get(plotSaleContracts)).toEqual([expect.objectContaining({
            salesAgentContactId: AGENT, commissionPercent: '5', commissionAmount: '1049383', commissionPayoutMonths: 3,
        })])
        expect(inserted.get(commissionPayouts)).toEqual([
            ['2027-01-01', '349794'], ['2027-02-01', '349794'], ['2027-03-01', '349795'],
        ].map(([targetMonth, amount], index) => expect.objectContaining({
            contractId: uuid(99), salesAgentContactId: AGENT, trancheNumber: index + 1, targetMonth, amount,
        })))
    })

    it('ignores commission fields sent without an agent (AC-6)', async () => {
        const {db, inserted} = makeTenantDb()

        const res = await post(db, {...withAgent, salesAgentContactId: null})

        expect(res.status).toBe(201)
        expect(inserted.get(plotSaleContracts)).toEqual([expect.objectContaining({
            salesAgentContactId: null, commissionPercent: '0', commissionAmount: '0', commissionPayoutMonths: 1,
        })])
        expect(inserted.has(commissionPayouts)).toBe(false)
    })

    it('records what each plot was priced on, so a discount shows later (AC-14)', async () => {
        const {db, inserted, rows} = makeTenantDb()
        rows.set(plots, [{...plotRow(PLOTS[0], 0), surveyedSize: '512.75'}, plotRow(PLOTS[1], 1)])

        await post(db, {plots: [{plotId: PLOTS[0], allocatedValue: 12_000_000}, {plotId: PLOTS[1], allocatedValue: 10_000_000}]})

        expect(inserted.get(contractEvents)).toEqual([expect.objectContaining({
            contractId: uuid(99), eventType: 'CREATED', message: 'Contract created', isInternal: true, createdBy: 'user_1',
            meta: {plots: [
                {plotId: PLOTS[0], plotNumber: '1', sizeUsed: '512.75', basis: 'SURVEYED', pricePerSqm: '25000', listPrice: 12_818_750, agreedPrice: 12_000_000},
                {plotId: PLOTS[1], plotNumber: '2', sizeUsed: '400', basis: 'UNSURVEYED', pricePerSqm: '25000', listPrice: 10_000_000, agreedPrice: 10_000_000},
            ]},
        })])
    })
})

describe('POST /api/contracts refuses what the database says is wrong (spec 0005, AC-11)', () => {
    type Tenant = ReturnType<typeof makeTenantDb>
    const changePlot = (change: Row) => ({rows}: Tenant) => {
        rows.set(plots, PLOTS.map((id, index) => ({...plotRow(id, index), ...(index === 1 ? change : {})})))
    }
    const changeContact = (contactId: string, change: Row) => ({rows}: Tenant) => {
        rows.set(contacts, rows.get(contacts)!.map((row) => (row.id === contactId ? {...row, ...change} : row)))
    }
    const agent = {salesAgentContactId: AGENT, commissionPercent: 5, commissionPayoutMonths: 3}

    it.each<[string, (tenant: Tenant) => void, Row, Record<string, string>]>([
        ['a plot with no price per sqm', changePlot({pricePerSqm: null}), {}, {'plots.1.plotId': 'Set a price per sqm on the plot first'}],
        ['a plot from another project', changePlot({projectId: uuid(50)}), {}, {'plots.1.plotId': 'This plot belongs to another project'}],
        ['a plot that does not exist', ({rows}) => rows.set(plots, [plotRow(PLOTS[0], 0), plotRow(PLOTS[2], 2)]), {}, {'plots.1.plotId': 'Plot not found'}],
        ['a buyer who is not a client', changeContact(CLIENT, {contactType: 'SUPPLIER'}), {}, {clientContactId: 'Pick a client contact'}],
        ['a deleted client', changeContact(CLIENT, {isDeleted: true}), {}, {clientContactId: 'Pick a client contact'}],
        ['a client that does not exist', () => undefined, {clientContactId: uuid(51)}, {clientContactId: 'Pick a client contact'}],
        ['an agent who is not a sales agent', () => undefined, {...agent, salesAgentContactId: CLIENT}, {salesAgentContactId: 'Pick a sales agent contact'}],
        ['a deleted agent', changeContact(AGENT, {isDeleted: true}), agent, {salesAgentContactId: 'Pick a sales agent contact'}],
        ['a start date 366 days back', () => undefined, {startDate: '2026-01-09'}, {startDate: 'The start date must be between 2026-01-10 and 2028-01-10'}],
        ['a start date 366 days ahead', () => undefined, {startDate: '2028-01-11'}, {startDate: 'The start date must be between 2026-01-10 and 2028-01-10'}],
    ])('%s', async (_name, arrange, overrides, fields) => {
        const tenant = makeTenantDb()
        arrange(tenant)

        const res = await post(tenant.db, overrides)

        expect(res.status).toBe(422)
        expect(await res.json()).toEqual({error: 'invalid', fields})
        expect(tenant.inserted.size).toBe(0)
        expect(tenant.db.batch).not.toHaveBeenCalled()
    })

    it.each(['2026-01-10', '2028-01-10'])('accepts the last allowed start date, %s (AC-5)', async (startDate) => {
        expect((await post(makeTenantDb().db, {startDate})).status).toBe(201)
    })

    it('counts the start date window from today in Dar es Salaam (AC-5)', async () => {
        vi.setSystemTime(new Date('2027-01-10T21:30:00Z'))

        expect((await post(makeTenantDb().db, {startDate: '2028-01-11'})).status).toBe(201)
        expect((await post(makeTenantDb().db, {startDate: '2026-01-10'})).status).toBe(422)
    })

    it('answers a malformed body in the same 422 shape', async () => {
        const res = await post(makeTenantDb().db, {termMonths: 61, cancellationFeePercent: 101})

        expect(res.status).toBe(422)
        expect(await res.json()).toEqual({
            error: 'invalid',
            fields: {termMonths: 'Term must be at most 60', cancellationFeePercent: 'Cancellation fee percent must be at most 100'},
        })
    })

    it.each<[string, (tenant: Tenant) => void]>([
        ['sold', changePlot({availability: 'SOLD'})],
        ['deleted', changePlot({isDeleted: true})],
        ['held by a contract', changePlot({activeContractId: uuid(98)})],
        ['on a live contract row', ({rows}) => rows.set(contractPlots, [{plotId: PLOTS[1]}])],
    ])('answers 409 with the plot number when a plot is already %s (AC-10)', async (_name, arrange) => {
        const tenant = makeTenantDb()
        arrange(tenant)

        const res = await post(tenant.db)

        expect(res.status).toBe(409)
        expect(await res.json()).toEqual({error: 'plots_unavailable', plotNumbers: ['2']})
        expect(tenant.db.batch).not.toHaveBeenCalled()
    })
})

describe('POST /api/contracts sent twice (spec 0005, AC-13)', () => {
    const saved = {id: uuid(99), totalContractValue: '20987658', downpaymentAmount: '4197531', financedAmount: '16790127', commissionAmount: '0'}
    const answer = {id: uuid(99), totalContractValue: 20_987_658, downpaymentAmount: 4_197_531, financedAmount: 16_790_127, commissionAmount: 0}

    it('answers a repeat with the saved contract, and writes nothing', async () => {
        const {db, rows} = makeTenantDb()
        rows.set(plotSaleContracts, [saved])

        const res = await post(db)

        expect(res.status).toBe(200)
        expect(await res.json()).toEqual(answer)
        expect(db.batch).not.toHaveBeenCalled()
    })

    it('answers the same when the first copy saves during the write', async () => {
        const {db, rows} = makeTenantDb()
        db.batch.mockImplementation(async () => {
            rows.set(plotSaleContracts, [saved])
            throw new Error('Failed query', {cause: Object.assign(new Error('refused'), {constraint: 'plot_sale_contracts_pkey'})})
        })

        const res = await post(db)

        expect(res.status).toBe(200)
        expect(await res.json()).toEqual(answer)
    })

    it('fails, without logging customer data, when the write breaks for another reason', async () => {
        const {db} = makeTenantDb()
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        db.batch.mockRejectedValue(new Error('Failed query, params: Asha Mdoe'))

        expect((await post(db)).status).toBe(500)
        // Only the route's own line: Hono's default handler, which logs the
        // error itself, is replaced in the real app.
        expect(log.mock.calls.filter(([first]) => String(first).startsWith('[contracts]'))).toEqual([['[contracts] create failed: Error']])
    })
})
