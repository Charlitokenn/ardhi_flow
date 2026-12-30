// @vitest-environment jsdom
// The Terms and review steps of the New Contract sheet (spec 0009), and the
// commission payout months, client picker and list refresh of spec 0005.
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {render, screen, waitFor, within} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {QueryClient, QueryClientProvider} from "@tanstack/react-query"
import {NewContractSheet} from "./new-contract-sheet.tsx"

vi.mock("@clerk/react", () => ({useAuth: () => ({getToken: async () => "session-token"})}))
vi.mock("posthog-js/react", () => ({usePostHog: () => ({capture: vi.fn()})}))

// jsdom has none of these.
Element.prototype.getAnimations ??= () => []
Element.prototype.scrollIntoView ??= () => undefined
Element.prototype.hasPointerCapture ??= () => false
globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
}

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`
const responses: Record<string, unknown> = {
    "/api/contacts": [
        {id: id(1), fullName: "Asha Mdoe", contactType: "CLIENT", mobileNumber: null, isDeleted: false},
        {id: id(2), fullName: "Agent Alex", contactType: "SALES_AGENT", mobileNumber: null, isDeleted: false},
    ],
    "/api/projects": [{id: id(3), projectName: "Mbezi", isDeleted: false}],
    // List prices: 10,000,000, then 7,654,321, then 3,333,337.
    "/api/plots": [["7", "10000000"], ["8", "7654321"], ["9", "3333337"]].map(([plotNumber, pricePerSqm], index) => ({
        id: id(4 + index), plotNumber, surveyedPlotNumber: plotNumber === "8" ? "S-45" : null, availability: "AVAILABLE",
        activeContractId: null, unsurveyedSize: "1", surveyedSize: null, pricePerSqm, projectId: id(3), isDeleted: false,
    })),
    "/api/commission-settings": {defaultCommissionPercent: 5, defaultPayoutMonths: 3, defaultCancellationFeePercent: 10},
}

// The start date defaults to today, so today is fixed at 15 Jan 2027.
beforeEach(() => {
    vi.useFakeTimers({toFake: ["Date"], now: new Date("2027-01-15T09:00:00Z")})
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const {pathname} = new URL(String(input), "http://app.test")
        return new Response(JSON.stringify(responses[pathname]), {headers: {"content-type": "application/json"}})
    }))
})

afterEach(() => {
    vi.useRealTimers()
})

// Opens the sheet and fills it up to the Terms step.
async function openAtTerms({plan, plots = 1, client = new QueryClient()}: {
    plan?: "Flat rate" | "Downpayment"
    plots?: number
    client?: QueryClient
} = {}) {
    const user = userEvent.setup()
    render(
        <QueryClientProvider client={client}>
            <NewContractSheet trigger={<button>New Contract</button>}/>
        </QueryClientProvider>,
    )
    await user.click(screen.getByRole("button", {name: "New Contract"}))
    const sheet = within(await screen.findByRole("dialog"))
    const next = () => user.click(sheet.getByRole("button", {name: "Next"}))
    const pick = async (index: number, name: RegExp) => {
        await user.click((await sheet.findAllByRole("combobox"))[index])
        await user.click(await screen.findByRole("option", {name}))
    }
    await sheet.findAllByRole("combobox")
    await pick(0, /Asha Mdoe/)
    await pick(1, /Mbezi/)
    await next()
    for (const box of (await sheet.findAllByRole("checkbox")).slice(0, plots)) await user.click(box)
    await next()
    const pickPlan = (name: "Flat rate" | "Downpayment") => user.click(sheet.getByRole("radio", {name: new RegExp(`^${name}`)}))
    if (plan) await pickPlan(plan)

    const typeTerm = async (term: string) => {
        await user.clear(sheet.getByLabelText(/^Term/))
        await user.type(sheet.getByLabelText(/^Term/), term)
    }
    const termField = () => sheet.getByLabelText(/^Term/)
    const typePercent = (percent: string) => user.type(sheet.getByRole("spinbutton", {name: /^Downpayment/}), percent)
    const payoutField = () => sheet.getByLabelText(/^Paid out over/)
    return {user, sheet, next, pickPlan, typeTerm, termField, typePercent, payoutField, pickAgent: () => pick(0, /Agent Alex/)}
}

const CASH_MESSAGE = "For a cash purchase, pick Flat rate with a term of 1"

describe("payment summary under the term (0009 AC-9)", () => {
    it.each([
        ["Downpayment", "12", "12 payments: the downpayment on 15 Jan 2027, then 11 monthly installments", "12 payments: the downpayment, then 11 monthly installments"],
        ["Downpayment", "2", "2 payments: the downpayment on 15 Jan 2027, then 1 monthly installment", "2 payments: the downpayment, then 1 monthly installment"],
        ["Flat rate", "12", "12 monthly installments, the first due 15 Feb 2027", "12 monthly installments"],
        ["Flat rate", "1", "Cash purchase: one full payment due on 15 Jan 2027", "Cash purchase: one full payment"],
    ] as const)("describes %s over %s, with and without a start date", async (plan, term, withDate, withoutDate) => {
        const {user, sheet, typeTerm, termField} = await openAtTerms({plan})

        await typeTerm(term)
        expect(termField()).toHaveAccessibleDescription(withDate)

        await user.clear(sheet.getByLabelText(/^Start date/))
        expect(termField()).toHaveAccessibleDescription(withoutDate)
    })

    it("follows the plan and the term, and says nothing until both are usable", async () => {
        const {pickPlan, typeTerm, termField} = await openAtTerms()

        await typeTerm("12")
        expect(termField()).not.toHaveAccessibleDescription()
        await pickPlan("Downpayment")
        expect(termField()).toHaveAccessibleDescription(/^12 payments: /)
        await pickPlan("Flat rate")
        expect(termField()).toHaveAccessibleDescription(/^12 monthly installments/)
        await typeTerm("61")
        expect(termField()).not.toHaveAccessibleDescription()
    })
})

describe("downpayment plan with a term of 1 (0009 AC-5)", () => {
    it("blocks Next even while the percent is still empty, and says why once", async () => {
        const {sheet, next, typeTerm, termField} = await openAtTerms({plan: "Downpayment"})

        await typeTerm("1")
        await next()

        expect(termField()).toBeInvalid()
        expect(sheet.getAllByText(CASH_MESSAGE)).toHaveLength(1)
    })

    it("clears the error when the plan changes", async () => {
        const {sheet, next, pickPlan, typeTerm, termField} = await openAtTerms({plan: "Downpayment"})
        await typeTerm("1")
        await next()

        await pickPlan("Flat rate")

        expect(termField()).toBeValid()
        expect(sheet.queryByText(CASH_MESSAGE)).not.toBeInTheDocument()
        expect(termField()).toHaveAccessibleDescription(/^Cash purchase/)
    })
})

describe("review step (0009 AC-7)", () => {
    const cells = (row: HTMLElement) => within(row).getAllByRole("cell").map((cell) => cell.textContent)

    it("lists the plots, then one schedule that sums them", async () => {
        const {sheet, next, typeTerm, typePercent} = await openAtTerms({plan: "Downpayment", plots: 3})
        await typeTerm("4")
        await typePercent("20")
        await next()

        expect(sheet.getAllByRole("listitem").filter((item) => item.textContent?.startsWith("Plot ")).map((item) => item.textContent)).toEqual([
            "Plot 7TZS 10,000,000",
            "Plot 8 (S-45)TZS 7,654,321",
            "Plot 9TZS 3,333,337",
        ])
        const [, ...rows] = within(sheet.getByRole("table")).getAllByRole("row")
        expect(rows.map(cells)).toEqual([
            ["Downpayment", "15 Jan 2027", "TZS 4,197,531"],
            ["1", "15 Feb 2027", "TZS 5,596,708"],
            ["2", "15 Mar 2027", "TZS 5,596,708"],
            ["3", "15 Apr 2027", "TZS 5,596,711"],
        ])
        expect(sheet.getByText("TZS 20,987,658 · 4 payments")).toBeInTheDocument()
        expect(sheet.getByText("Over 3 installments")).toBeInTheDocument()
    })

    it("shows a cash purchase of one plot as one payment", async () => {
        const {sheet, next, typeTerm} = await openAtTerms({plan: "Flat rate"})
        await typeTerm("1")
        await next()

        const [, ...rows] = within(sheet.getByRole("table")).getAllByRole("row")
        expect(rows.map(cells)).toEqual([["1", "15 Jan 2027", "TZS 10,000,000"]])
        expect(sheet.getByText("TZS 10,000,000 · 1 payment")).toBeInTheDocument()
        expect(sheet.getByText("One payment")).toBeInTheDocument()
    })
})

describe("commission payout months (0005 AC-6)", () => {
    it("keeps the default payout months when the term is typed key by key", async () => {
        const {next, typeTerm, payoutField, pickAgent} = await openAtTerms({plan: "Flat rate"})
        await typeTerm("12")
        await next()
        await pickAgent()
        expect(payoutField()).toHaveValue(3)
    })

    it("lowers the payout months to a shorter term, also when going back to change it", async () => {
        const {user, sheet, next, typeTerm, payoutField, pickAgent} = await openAtTerms({plan: "Flat rate"})
        await typeTerm("12")
        await next()
        await pickAgent()
        await user.clear(payoutField())
        await user.type(payoutField(), "11")

        await user.click(sheet.getByRole("button", {name: "Back"}))
        await typeTerm("10")
        await next()
        expect(payoutField()).toHaveValue(10)

        await user.click(sheet.getByRole("button", {name: "Back"}))
        await typeTerm("2")
        await next()
        expect(payoutField()).toHaveValue(2)
    })
    it("brings back the company default when a shortened term is lengthened again", async () => {
        const {user, sheet, next, typeTerm, payoutField, pickAgent} = await openAtTerms({plan: "Flat rate"})
        await typeTerm("1")
        await next()
        await user.click(sheet.getByRole("button", {name: "Back"}))
        await typeTerm("12")
        await next()
        await pickAgent()
        expect(payoutField()).toHaveValue(3)
    })

    it("brings back what was typed, as far as the longer term allows", async () => {
        const {user, sheet, next, typeTerm, payoutField, pickAgent} = await openAtTerms({plan: "Flat rate"})
        await typeTerm("12")
        await next()
        await pickAgent()
        await user.clear(payoutField())
        await user.type(payoutField(), "8")

        for (const [term, months] of [["2", 2], ["6", 6], ["12", 8]] as const) {
            await user.click(sheet.getByRole("button", {name: "Back"}))
            await typeTerm(term)
            await next()
            expect(payoutField()).toHaveValue(months)
        }
    })
})

// The app keeps loaded data for 30 seconds (router.tsx), so both of these have
// to refresh data that still counts as fresh.
const appClient = () => new QueryClient({defaultOptions: {queries: {staleTime: 30_000}}})

describe("client picker (0005 AC-2)", () => {
    const contacts = responses["/api/contacts"]
    afterEach(() => {
        responses["/api/contacts"] = contacts
    })

    it("lists a client added in another tab as soon as you come back", async () => {
        const {user, sheet} = await openAtTerms({client: appClient()})
        await user.click(sheet.getByRole("button", {name: "Back"}))
        await user.click(sheet.getByRole("button", {name: "Back"}))
        responses["/api/contacts"] = [
            ...(contacts as unknown[]),
            {id: id(9), fullName: "Neema Shayo", contactType: "CLIENT", mobileNumber: null, isDeleted: false},
        ]

        window.dispatchEvent(new Event("visibilitychange"))
        await user.click((await sheet.findAllByRole("combobox"))[0])

        expect(await screen.findByRole("option", {name: /Neema Shayo/})).toBeInTheDocument()
    })
})

describe("after a save (0005, Grid refresh)", () => {
    it.each([
        ["contracts"], ["plots"], ["projects"], ["installments"], ["commissions"],
        ["project-statement-data", id(3)], ["contact-statement-data", id(1)],
    ])("refreshes %s, which a sale changes", async (...queryKey) => {
        responses["/api/contracts"] = {id: id(8), totalContractValue: 10_000_000}
        const client = appClient()
        const {user, sheet, next, typeTerm} = await openAtTerms({plan: "Flat rate", client})
        if (!client.getQueryData(queryKey)) client.setQueryData(queryKey, [])
        const invalidate = vi.spyOn(client, "invalidateQueries")
        await typeTerm("1")
        await next()

        await user.click(sheet.getByRole("button", {name: "Save contract"}))
        await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())

        const refreshed = invalidate.mock.calls.flatMap(([filters]) => client.getQueryCache().findAll(filters))
        expect(refreshed.map((query) => query.queryKey)).toContainEqual(queryKey)
    })
})
