import {describe, expect, it} from 'vitest'
import {
    buildContractPlan,
    CONTRACT_MAX_TERM_MONTHS,
    type ContractPlanInput,
    createContractBodySchema,
    issuesToFields,
    monthlyInstallmentCount,
    type PurchasePlan,
    termPlanIssue,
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
