import {describe, expect, it} from 'vitest'
import {
    addMonthsClamped,
    buildContractPlan,
    CONTRACT_MAX_AMOUNT,
    CONTRACT_MAX_TERM_MONTHS,
    type ContractPlanInput,
    createContractBodySchema,
    isIsoDate,
    issuesToFields,
    listPrice,
    monthlyInstallmentCount,
    plotSizeUsed,
    type PurchasePlan,
    startDateWindow,
    termPlanIssue,
    todayInContractTimeZone,
} from '@ardhiflow/shared-schema'

// The schedule rule the Worker stores with and the New Contract sheet previews
// with (spec 0009). It lives in packages/shared-schema, which has no test
// runner of its own, so its tests sit with the Worker that depends on it.

const CASH_MESSAGE = 'For a cash purchase, pick Flat rate with a term of 1'

function plan(purchasePlan: PurchasePlan, termMonths: number, prices: number[], overrides: Partial<ContractPlanInput> = {}) {
    return buildContractPlan({
        purchasePlan,
        termMonths,
        startDate: '2027-01-15',
        downpaymentPercent: purchasePlan === 'DOWNPAYMENT' ? 20 : null,
        plots: prices.map((allocatedValue, index) => ({plotId: `plot-${index}`, allocatedValue})),
        commission: null,
        ...overrides,
    })
}

const sum = (rows: { amount: number }[]) => rows.reduce((total, row) => total + row.amount, 0)

describe('downpayment schedule', () => {
    it('splits TZS 10,000,000 at 20 percent over 12 months into 12 payments (AC-1, AC-2)', () => {
        const {plots: [plot], issues} = plan('DOWNPAYMENT', 12, [10_000_000])

        expect(issues).toEqual([])
        expect(plot.installments).toEqual([
            {installmentNo: 0, dueDate: '2027-01-15', amount: 2_000_000},
            {installmentNo: 1, dueDate: '2027-02-15', amount: 727_272},
            {installmentNo: 2, dueDate: '2027-03-15', amount: 727_272},
            {installmentNo: 3, dueDate: '2027-04-15', amount: 727_272},
            {installmentNo: 4, dueDate: '2027-05-15', amount: 727_272},
            {installmentNo: 5, dueDate: '2027-06-15', amount: 727_272},
            {installmentNo: 6, dueDate: '2027-07-15', amount: 727_272},
            {installmentNo: 7, dueDate: '2027-08-15', amount: 727_272},
            {installmentNo: 8, dueDate: '2027-09-15', amount: 727_272},
            {installmentNo: 9, dueDate: '2027-10-15', amount: 727_272},
            {installmentNo: 10, dueDate: '2027-11-15', amount: 727_272},
            {installmentNo: 11, dueDate: '2027-12-15', amount: 727_280},
        ])
    })

    it('puts everything left on the one installment of a 2 month term (AC-1, AC-2)', () => {
        expect(plan('DOWNPAYMENT', 2, [10_000_000]).plots[0].installments).toEqual([
            {installmentNo: 0, dueDate: '2027-01-15', amount: 2_000_000},
            {installmentNo: 1, dueDate: '2027-02-15', amount: 8_000_000},
        ])
    })

    it('keeps the start day, or the last day of a shorter month (AC-1)', () => {
        const dueDates = plan('DOWNPAYMENT', 3, [1_000_000], {startDate: '2027-01-31'}).schedule.map((row) => row.dueDate)

        expect(dueDates).toEqual(['2027-01-31', '2027-02-28', '2027-03-31'])
    })

    it.each([
        {price: 10_002, down: 1_500}, // 1500.3
        {price: 10_010, down: 1_502}, // 1501.5, a half goes up
    ])('rounds 15 percent of $price to $down (AC-2)', ({price, down}) => {
        expect(plan('DOWNPAYMENT', 12, [price], {downpaymentPercent: 15}).plots[0].downpayment).toBe(down)
    })
})

describe('flat rate schedule', () => {
    it('makes a term of 1 a cash purchase, paid in full on the start date (AC-3)', () => {
        const {plots: [plot], issues} = plan('FLAT_RATE', 1, [5_555_555])

        expect(issues).toEqual([])
        expect(plot.installments).toEqual([{installmentNo: 1, dueDate: '2027-01-15', amount: 5_555_555}])
    })

    it('starts one month after the start date from a term of 2 up (AC-4)', () => {
        expect(plan('FLAT_RATE', 2, [1_000_001]).plots[0].installments).toEqual([
            {installmentNo: 1, dueDate: '2027-02-15', amount: 500_000},
            {installmentNo: 2, dueDate: '2027-03-15', amount: 500_001},
        ])
    })

    it('still makes 12 installments over 12 months (AC-4)', () => {
        const {installments} = plan('FLAT_RATE', 12, [1_000_000]).plots[0]

        expect(installments.map((row) => row.installmentNo)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
        expect(installments[0]).toEqual({installmentNo: 1, dueDate: '2027-02-15', amount: 83_333})
        expect(installments[11]).toEqual({installmentNo: 12, dueDate: '2028-01-15', amount: 83_337})
    })
})

describe('downpayment plan with a term of 1', () => {
    it('is the only issue the plan reports, with no schedule to divide (AC-5)', () => {
        const refused = plan('DOWNPAYMENT', 1, [1])

        expect(refused.issues).toEqual([{path: 'termMonths', message: CASH_MESSAGE}])
        expect(refused.schedule).toEqual([])
    })

    it('is refused by the request body check, on the term field (AC-5)', () => {
        const uuid = '00000000-0000-4000-8000-000000000001'
        const body = {
            id: uuid, projectId: uuid, clientContactId: uuid, plots: [{plotId: uuid, allocatedValue: 1_000_000}],
            purchasePlan: 'DOWNPAYMENT', termMonths: 1, startDate: '2027-01-15', downpaymentPercent: 20, cancellationFeePercent: 10,
        }
        const refused = createContractBodySchema.safeParse(body)

        expect(issuesToFields(refused.error?.issues ?? [])).toEqual({termMonths: CASH_MESSAGE})
        expect(createContractBodySchema.safeParse({...body, termMonths: 2}).success).toBe(true)
    })

    it('leaves flat rate and longer downpayment terms alone (AC-3, AC-5)', () => {
        expect(termPlanIssue('FLAT_RATE', 1)).toBeNull()
        expect(termPlanIssue('DOWNPAYMENT', 2)).toBeNull()
    })
})

describe('payments under 1 shilling (AC-6)', () => {
    // 20 percent of 10 shillings leaves 8 to split.
    it('accepts exactly 1 shilling per installment', () => {
        const smallest = plan('DOWNPAYMENT', 9, [10])

        expect(smallest.issues).toEqual([])
        expect(smallest.schedule.map((row) => row.amount)).toEqual([2, 1, 1, 1, 1, 1, 1, 1, 1])
    })

    it('names the plot, and counts monthly installments rather than the term', () => {
        expect(plan('DOWNPAYMENT', 10, [1_000_000, 10]).issues).toEqual([
            {path: 'plots.1.allocatedValue', message: 'This price leaves an installment under 1 shilling over 9 installments'},
        ])
    })

    it('points at the percent when every plot fails', () => {
        expect(plan('DOWNPAYMENT', 10, [10, 10]).issues.map((issue) => issue.path)).toEqual(['downpaymentPercent'])
    })

    it('refuses a downpayment that rounds to 0', () => {
        expect(plan('DOWNPAYMENT', 2, [1_000_000, 49], {downpaymentPercent: 1}).issues).toEqual([
            {path: 'plots.1.allocatedValue', message: 'The downpayment on this plot rounds to 0 shillings'},
        ])
    })

    it('needs one shilling per month of the whole term on a flat rate', () => {
        expect(plan('FLAT_RATE', 12, [12]).issues).toEqual([])
        expect(plan('FLAT_RATE', 12, [11]).issues.map((issue) => issue.path)).toEqual(['plots.0.allocatedValue'])
    })
})

describe('combined schedule', () => {
    const prices = [10_000_000, 7_654_321, 3_333_337]

    it('sums each installment number over plots that do not divide evenly (AC-7, AC-8)', () => {
        const {schedule} = plan('DOWNPAYMENT', 4, prices)

        // Downpayments 2,000,000 + 1,530,864 + 666,667, then thirds of the rest.
        expect(schedule).toEqual([
            {installmentNo: 0, dueDate: '2027-01-15', amount: 4_197_531},
            {installmentNo: 1, dueDate: '2027-02-15', amount: 5_596_708},
            {installmentNo: 2, dueDate: '2027-03-15', amount: 5_596_708},
            {installmentNo: 3, dueDate: '2027-04-15', amount: 5_596_711},
        ])
    })

    it.each(['DOWNPAYMENT', 'FLAT_RATE'] as const)('adds up for every %s term, plot by plot and as a whole (AC-1, AC-2, AC-4, AC-8)', (purchasePlan) => {
        for (let term = purchasePlan === 'DOWNPAYMENT' ? 2 : 1; term <= CONTRACT_MAX_TERM_MONTHS; term++) {
            const {plots, schedule, totalContractValue, downpaymentAmount, financedAmount} = plan(purchasePlan, term, prices)

            expect(schedule, `term ${term}`).toHaveLength(term)
            expect(plots.map((plot) => sum(plot.installments)), `term ${term}`).toEqual(prices)
            expect(sum(schedule), `term ${term}`).toBe(totalContractValue)
            expect(downpaymentAmount + financedAmount, `term ${term}`).toBe(totalContractValue)
            expect(schedule.filter((row) => row.installmentNo > 0), `term ${term}`)
                .toHaveLength(monthlyInstallmentCount(purchasePlan, term))
        }
    })
})

// From here on the criteria are those of spec 0005.

describe('list price (0005 AC-3)', () => {
    it.each([
        ['512.75', '25000', 12_818_750],
        ['0.5', '1', 1], // half a shilling goes up
        ['1.4999', '1', 1],
        // A plain float multiply gives 1.4999999999999998 here, and rounds down.
        ['1.005', '100', 101],
        ['400', '25000', 10_000_000],
    ])('prices %s m² at %s as %i', (size, rate, price) => {
        expect(listPrice(size, rate)).toBe(price)
    })

    it.each([['400', '12.5'], ['400', '-1'], ['400', ''], ['', '25000'], ['-4', '25000'], ['abc', '25000']])(
        'has no price for a size of "%s" at a rate of "%s"',
        (size, rate) => {
            expect(listPrice(size, rate)).toBeNull()
        },
    )

    it('sells on the surveyed size when there is one, else the unsurveyed size', () => {
        expect(plotSizeUsed({surveyedSize: '398.5', unsurveyedSize: '400'})).toEqual({size: '398.5', basis: 'SURVEYED'})
        expect(plotSizeUsed({surveyedSize: null, unsurveyedSize: '400'})).toEqual({size: '400', basis: 'UNSURVEYED'})
        expect(plotSizeUsed({surveyedSize: '', unsurveyedSize: '400'})).toEqual({size: '400', basis: 'UNSURVEYED'})
    })
})

describe('contract dates (0005 AC-5, AC-9)', () => {
    it.each([
        ['2028-01-31', 1, '2028-02-29'], // leap year
        ['2027-01-31', 1, '2027-02-28'],
        ['2027-01-31', 2, '2027-03-31'], // back to the 31st, not stuck on the 28th
        ['2027-12-15', 1, '2028-01-15'],
        ['2027-11-30', 15, '2029-02-28'],
    ])('%s plus %i months is %s', (date, months, expected) => {
        expect(addMonthsClamped(date, months)).toBe(expected)
    })

    it.each([
        ['2027-01-15T20:59:59Z', '2027-01-15'],
        ['2027-01-15T21:00:00Z', '2027-01-16'], // midnight in Dar es Salaam
        ['2026-12-31T21:00:00Z', '2027-01-01'],
    ])('at %s it is %s in Dar es Salaam', (now, today) => {
        expect(todayInContractTimeZone(new Date(now))).toBe(today)
    })

    it('allows a start date 365 days either side of today', () => {
        expect(startDateWindow('2027-01-15')).toEqual({min: '2026-01-15', max: '2028-01-15'})
        // 2028 has a 29 February, so 365 days stop one calendar day short of a year.
        expect(startDateWindow('2028-01-15')).toEqual({min: '2027-01-15', max: '2029-01-14'})
    })

    it.each(['2027-02-29', '2027-13-01', '2027-00-10', '2027-1-5', ''])('does not take "%s" for a date', (value) => {
        expect(isIsoDate(value)).toBe(false)
    })
})

describe('commission (0005 AC-6)', () => {
    const withCommission = (total: number, percent: number, payoutMonths: number, startDate = '2027-01-31') =>
        plan('FLAT_RATE', 12, [total], {commission: {percent, payoutMonths}, startDate})

    it('splits the commission over the payout months, with the remainder on the last', () => {
        const {commissionAmount, tranches, issues} = withCommission(20_833_334, 5, 3)

        expect(issues).toEqual([])
        expect(commissionAmount).toBe(1_041_667)
        expect(tranches).toEqual([
            {trancheNumber: 1, amount: 347_222, targetMonth: '2027-01-01'},
            {trancheNumber: 2, amount: 347_222, targetMonth: '2027-02-01'},
            {trancheNumber: 3, amount: 347_223, targetMonth: '2027-03-01'},
        ])
    })

    it('carries the target months into the next year', () => {
        expect(withCommission(1_000_000, 5, 3, '2027-11-30').tranches.map((row) => row.targetMonth))
            .toEqual(['2027-11-01', '2027-12-01', '2028-01-01'])
    })

    it('needs at least one shilling per payout month', () => {
        expect(withCommission(100, 3, 3)).toMatchObject({commissionAmount: 3, issues: []})
        expect(withCommission(100, 2, 3)).toMatchObject({
            tranches: [],
            issues: [{path: 'commissionPayoutMonths', message: "A commission of 2 shillings can't be split over 3 months"}],
        })
    })

    it('makes no payouts at 0 percent, and none without an agent', () => {
        expect(withCommission(1_000_000, 0, 3)).toMatchObject({commissionAmount: 0, tranches: [], issues: []})
        expect(plan('FLAT_RATE', 12, [1_000_000])).toMatchObject({
            commissionPercent: 0, commissionAmount: 0, commissionPayoutMonths: 1, tranches: [],
        })
    })
})

describe('request body limits (0005 AC-2, AC-3, AC-5, AC-6, AC-11)', () => {
    const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
    const plotsOf = (count: number) => Array.from({length: count}, (_, n) => ({plotId: uuid(n + 1), allocatedValue: 1_000_000}))
    const fieldsFor = (overrides: Record<string, unknown>) => {
        const parsed = createContractBodySchema.safeParse({
            id: uuid(99), projectId: uuid(98), clientContactId: uuid(97), plots: plotsOf(1), purchasePlan: 'DOWNPAYMENT',
            termMonths: 12, startDate: '2027-01-15', downpaymentPercent: 20, cancellationFeePercent: 10, ...overrides,
        })
        return Object.keys(issuesToFields(parsed.error?.issues ?? []))
    }
    const agent = {salesAgentContactId: uuid(96), commissionPercent: 5, commissionPayoutMonths: 3}

    it.each<[string, Record<string, unknown>]>([
        ['20 plots', {plots: plotsOf(20)}],
        ['a term of 60', {termMonths: 60}],
        ['a downpayment of 1 percent', {downpaymentPercent: 1}],
        ['a downpayment of 99 percent', {downpaymentPercent: 99}],
        ['no cancellation fee', {cancellationFeePercent: 0}],
        ['a cancellation fee of 100 percent', {cancellationFeePercent: 100}],
        ['the highest price', {plots: [{plotId: uuid(1), allocatedValue: CONTRACT_MAX_AMOUNT}]}],
        ['payout months equal to the term', {...agent, termMonths: 3}],
        ['payout months above the term when there is no agent', {commissionPayoutMonths: 24}],
        ['no percent on a flat rate', {purchasePlan: 'FLAT_RATE', downpaymentPercent: null}],
    ])('accepts %s', (_name, overrides) => {
        expect(fieldsFor(overrides)).toEqual([])
    })

    it.each<[string, Record<string, unknown>, string]>([
        ['no plots', {plots: []}, 'plots'],
        ['21 plots', {plots: plotsOf(21)}, 'plots'],
        ['the same plot twice', {plots: [...plotsOf(2), plotsOf(1)[0]]}, 'plots.2.plotId'],
        ['a price of 0', {plots: [{plotId: uuid(1), allocatedValue: 0}]}, 'plots.0.allocatedValue'],
        ['a price with cents', {plots: [{plotId: uuid(1), allocatedValue: 10.5}]}, 'plots.0.allocatedValue'],
        ['a price above the limit', {plots: [{plotId: uuid(1), allocatedValue: CONTRACT_MAX_AMOUNT + 1}]}, 'plots.0.allocatedValue'],
        ['a term of 0', {termMonths: 0}, 'termMonths'],
        ['a term of 61', {termMonths: 61}, 'termMonths'],
        ['a date that does not exist', {startDate: '2027-02-30'}, 'startDate'],
        ['an unknown plan', {purchasePlan: 'LEASE'}, 'purchasePlan'],
        ['a downpayment of 0 percent', {downpaymentPercent: 0}, 'downpaymentPercent'],
        ['a downpayment of 100 percent', {downpaymentPercent: 100}, 'downpaymentPercent'],
        ['a downpayment of 12.5 percent', {downpaymentPercent: 12.5}, 'downpaymentPercent'],
        ['a downpayment plan with no percent', {downpaymentPercent: null}, 'downpaymentPercent'],
        ['a cancellation fee of 101 percent', {cancellationFeePercent: 101}, 'cancellationFeePercent'],
        ['a commission of 101 percent', {...agent, commissionPercent: 101}, 'commissionPercent'],
        ['payout months above the term', {...agent, termMonths: 2}, 'commissionPayoutMonths'],
        ['an agent with no commission percent', {...agent, commissionPercent: undefined}, 'commissionPercent'],
        ['an agent with no payout months', {...agent, commissionPayoutMonths: undefined}, 'commissionPayoutMonths'],
    ])('refuses %s, on its own field', (_name, overrides, field) => {
        expect(fieldsFor(overrides)).toEqual([field])
    })
})
