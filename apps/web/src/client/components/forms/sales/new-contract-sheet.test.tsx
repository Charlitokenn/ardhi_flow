// @vitest-environment jsdom
// The New Contract sheet: its four steps and saving (spec 0005), and the
// schedule its Terms and review steps show (spec 0009).
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {render, screen, waitFor, within} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {QueryClient, QueryClientProvider} from "@tanstack/react-query"
import {toast} from "sonner"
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
const plotOf = (n: number, overrides: Record<string, unknown> = {}) => ({
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, plotNumber: String(n), surveyedPlotNumber: null,
    availability: "AVAILABLE", activeContractId: null, unsurveyedSize: "400", surveyedSize: null, pricePerSqm: "25000",
    projectId: id(3), isDeleted: false, ...overrides,
})
// A function answers the request itself.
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
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const {pathname} = new URL(String(input), "http://app.test")
        const reply = responses[pathname]
        if (typeof reply === "function") return reply(init)
        return new Response(JSON.stringify(reply), {headers: {"content-type": "application/json"}})
    }))
})

const defaultResponses = {...responses}
afterEach(() => {
    vi.useRealTimers()
    for (const path of Object.keys(responses)) delete responses[path]
    Object.assign(responses, defaultResponses)
})

// Opens the sheet on its first step, with everything loaded.
async function openSheet(client = new QueryClient()) {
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
    return {user, sheet, next, pick, back: () => user.click(sheet.getByRole("button", {name: "Back"}))}
}

// Opens the sheet and picks the client and the project.
async function openAtPlots(client?: QueryClient) {
    const opened = await openSheet(client)
    await opened.pick(0, /Asha Mdoe/)
    await opened.pick(1, /Mbezi/)
    await opened.next()
    return opened
}

// Opens the sheet and fills it up to the Terms step.
async function openAtTerms({plan, plots = 1, client}: {
    plan?: "Flat rate" | "Downpayment"
    plots?: number
    client?: QueryClient
} = {}) {
    const {user, sheet, next, pick, back} = await openAtPlots(client)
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
    return {user, sheet, next, back, pickPlan, typeTerm, termField, typePercent, payoutField, pickAgent: () => pick(0, /Agent Alex/)}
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

const optionNames = () => screen.getAllByRole("option").map((option) => option.textContent)

describe("step 1, client and project (0005 AC-1, AC-2)", () => {
    it("starts there, and walks the four steps in order", async () => {
        const {sheet, next, back, typeTerm} = await openAtTerms({plan: "Flat rate"})
        const dialog = screen.getByRole("dialog")

        expect(dialog).toHaveAccessibleName("New contract")
        expect(dialog).toHaveAccessibleDescription("Step 3 of 4: Terms")
        await typeTerm("12")
        await next()
        expect(dialog).toHaveAccessibleDescription("Step 4 of 4: Commission and review")
        expect(sheet.getByRole("button", {name: "Save contract"})).toBeEnabled()
        await back()
        await back()
        expect(dialog).toHaveAccessibleDescription("Step 2 of 4: Plots and prices")
        await back()
        expect(dialog).toHaveAccessibleDescription("Step 1 of 4: Client and project")
        expect(sheet.getByRole("button", {name: "Back"})).toBeDisabled()
    })

    it("offers only live clients", async () => {
        responses["/api/contacts"] = [
            ...(responses["/api/contacts"] as unknown[]),
            {id: id(8), fullName: "Deleted Client", contactType: "CLIENT", mobileNumber: null, isDeleted: true},
        ]
        const {user, sheet} = await openSheet()

        await user.click(sheet.getAllByRole("combobox")[0])

        await screen.findByRole("option", {name: /Asha Mdoe/})
        expect(optionNames()).toEqual(["Asha Mdoe"])
    })

    it("opens Contacts in a new tab to add a client, so the draft stays", async () => {
        const {sheet} = await openSheet()
        const link = sheet.getByRole("link", {name: /Add a client first/})

        expect(link).toHaveAttribute("href", "/contacts")
        expect(link).toHaveAttribute("target", "_blank")
    })

    it("asks for a client and a project before moving on", async () => {
        const {sheet, next} = await openSheet()

        await next()

        expect(screen.getByRole("dialog")).toHaveAccessibleDescription(/^Step 1/)
        expect(sheet.getByText("Pick a client")).toBeInTheDocument()
        expect(sheet.getAllByRole("combobox")[0]).toHaveAttribute("aria-invalid", "true")
        expect(sheet.getAllByRole("combobox")[1]).toHaveAttribute("aria-invalid", "true")
    })
})

describe("step 2, plots and prices (0005 AC-2, AC-3)", () => {
    it("lists only the project's plots that can be sold, and disables one with no price", async () => {
        responses["/api/plots"] = [
            plotOf(10), plotOf(11, {pricePerSqm: null}), plotOf(12, {availability: "SOLD"}), plotOf(13, {isDeleted: true}),
            plotOf(14, {activeContractId: id(8)}), plotOf(15, {projectId: id(9)}),
        ]
        const {sheet} = await openAtPlots()

        expect(sheet.getAllByRole("checkbox")).toHaveLength(2)
        expect(sheet.getByRole("checkbox", {name: /^Plot 10/})).toBeEnabled()
        const unpriced = sheet.getByRole("checkbox", {name: /^Plot 11/})
        expect(unpriced).toBeDisabled()
        expect(unpriced).toHaveAccessibleName(/Set a price per sqm on the plot first/)
    })

    it("clears the picked plots when the project changes", async () => {
        responses["/api/projects"] = [
            {id: id(3), projectName: "Mbezi", isDeleted: false}, {id: id(9), projectName: "Kigamboni", isDeleted: false},
        ]
        const {user, sheet, next, back, pick} = await openAtPlots()
        await user.click(sheet.getAllByRole("checkbox")[0])
        expect(sheet.queryByText("No plots picked yet")).not.toBeInTheDocument()

        await back()
        await pick(1, /Kigamboni/)
        await next()
        expect(sheet.getAllByText("No plots picked yet")).not.toHaveLength(0)

        await back()
        await pick(1, /Mbezi/)
        await next()
        expect(sheet.getAllByRole("checkbox")[0]).not.toBeChecked()
    })

    it("stops at 20 plots, and lets go again when one is removed", async () => {
        responses["/api/plots"] = Array.from({length: 21}, (_, index) => plotOf(index + 10))
        const {user, sheet} = await openAtPlots()
        const last = () => sheet.getByRole("checkbox", {name: /^Plot 30/})

        for (const box of sheet.getAllByRole("checkbox").slice(0, 20)) await user.click(box)

        expect(sheet.getByText("20 of 20")).toBeInTheDocument()
        expect(last()).toBeDisabled()
        await user.click(sheet.getByRole("button", {name: "Remove Plot 10"}))
        expect(last()).toBeEnabled()
    }, 20_000)

    it("shows how each price is made, and starts the agreed price at the list price", async () => {
        responses["/api/plots"] = [
            plotOf(12, {surveyedPlotNumber: "S-45", surveyedSize: "512.75", unsurveyedSize: "500"}), plotOf(13),
        ]
        const {user, sheet} = await openAtPlots()

        await user.click(sheet.getByRole("checkbox", {name: /^Plot 12/}))
        await user.click(sheet.getByRole("checkbox", {name: /^Plot 13/}))

        const facts = (label: string) => {
            const card = sheet.getByRole("button", {name: `Remove ${label}`}).closest("li")!
            return within(card).getAllByRole("definition").map((fact) => fact.textContent)
        }
        expect(sheet.getByText("Size (surveyed)")).toBeInTheDocument()
        expect(facts("Plot 12 (S-45)")).toEqual(["512.75 m²", "TZS 25,000", "TZS 12,818,750"])
        expect(sheet.getByText("Size (unsurveyed)")).toBeInTheDocument()
        expect(facts("Plot 13")).toEqual(["400 m²", "TZS 25,000", "TZS 10,000,000"])
        const [first, second] = sheet.getAllByLabelText("Agreed price")
        expect(first).toHaveValue(12_818_750)
        expect(second).toHaveValue(10_000_000)

        await user.clear(first)
        await user.type(first, "12000000")
        expect(sheet.getByText(/^TZS 818,750 below list/)).toBeInTheDocument()
        expect(sheet.getByText("Contract total").nextElementSibling).toHaveTextContent("TZS 22,000,000")
    })

    it.each(["0", "10.5"])("does not move on with an agreed price of %s", async (price) => {
        const {user, sheet, next} = await openAtPlots()
        await user.click(sheet.getAllByRole("checkbox")[0])
        await user.clear(sheet.getByLabelText("Agreed price"))
        await user.type(sheet.getByLabelText("Agreed price"), price)

        await next()

        expect(screen.getByRole("dialog")).toHaveAccessibleDescription(/^Step 2/)
        expect(sheet.getByLabelText("Agreed price")).toBeInvalid()
    })

    it("asks for at least one plot", async () => {
        const {sheet, next} = await openAtPlots()

        await next()

        expect(sheet.getByText("Pick at least one plot")).toBeInTheDocument()
    })
})

describe("step 3, terms (0005 AC-5)", () => {
    const setDate = async (user: ReturnType<typeof userEvent.setup>, field: HTMLElement, date: string) => {
        await user.clear(field)
        await user.type(field, date)
    }

    it("starts from today and the company's cancellation fee", async () => {
        responses["/api/commission-settings"] = {defaultCommissionPercent: 5, defaultPayoutMonths: 3, defaultCancellationFeePercent: 7}
        const {sheet} = await openAtTerms()

        expect(sheet.getByLabelText(/^Start date/)).toHaveValue("2027-01-15")
        expect(sheet.getByLabelText(/^Cancellation fee/)).toHaveValue(7)
    })

    it("takes today from Dar es Salaam, not from UTC", async () => {
        vi.setSystemTime(new Date("2027-01-15T21:30:00Z"))
        const {sheet} = await openAtTerms()

        expect(sheet.getByLabelText(/^Start date/)).toHaveValue("2027-01-16")
    })

    it("warns about a past date, and still accepts it", async () => {
        const {user, sheet, next, typeTerm} = await openAtTerms({plan: "Flat rate"})
        await typeTerm("12")
        expect(sheet.queryByText(/This date is in the past/)).not.toBeInTheDocument()

        await setDate(user, sheet.getByLabelText(/^Start date/), "2027-01-14")

        expect(sheet.getByText(/This date is in the past/)).toBeInTheDocument()
        await next()
        expect(screen.getByRole("dialog")).toHaveAccessibleDescription(/^Step 4/)
    })

    it.each(["2026-01-14", "2028-01-16"])("does not move on with a start date of %s", async (date) => {
        const {user, sheet, next, typeTerm} = await openAtTerms({plan: "Flat rate"})
        await typeTerm("12")

        await setDate(user, sheet.getByLabelText(/^Start date/), date)
        await next()

        expect(screen.getByRole("dialog")).toHaveAccessibleDescription(/^Step 3/)
        expect(sheet.getByLabelText(/^Start date/)).toBeInvalid()
    })

    it.each(["0", "61", "1.5"])("does not move on with a term of %s", async (term) => {
        const {next, typeTerm, termField} = await openAtTerms({plan: "Flat rate"})
        await typeTerm(term)

        await next()

        expect(screen.getByRole("dialog")).toHaveAccessibleDescription(/^Step 3/)
        expect(termField()).toBeInvalid()
    })

    it("shows the downpayment in shillings as you type, rounded plot by plot", async () => {
        const {sheet, pickPlan, typePercent} = await openAtTerms({plots: 3})
        expect(sheet.queryByLabelText(/^Downpayment \*/)).not.toBeInTheDocument()

        await pickPlan("Downpayment")
        await typePercent("1")
        // 100,000 + 76,543 + 33,333. Rounding the total once gives 209,877.
        expect(sheet.getByText("TZS 209,876 due on the start date")).toBeInTheDocument()

        await pickPlan("Flat rate")
        expect(sheet.queryByText(/due on the start date$/)).not.toBeInTheDocument()
    })
})

describe("step 4, commission and review (0005 AC-6, AC-7)", () => {
    it("offers only live sales agents, and fills in the company defaults", async () => {
        responses["/api/contacts"] = [
            ...(responses["/api/contacts"] as unknown[]),
            {id: id(8), fullName: "Deleted Agent", contactType: "SALES_AGENT", mobileNumber: null, isDeleted: true},
        ]
        const {user, sheet, next, typeTerm, payoutField} = await openAtTerms({plan: "Flat rate"})
        await typeTerm("12")
        await next()
        expect(sheet.queryByLabelText("Commission")).not.toBeInTheDocument()

        await user.click(sheet.getByRole("combobox", {name: "Sales agent"}))
        expect(optionNames()).toEqual(["No sales agent", "Agent Alex"])
        await user.click(screen.getByRole("option", {name: "Agent Alex"}))

        expect(sheet.getByLabelText("Commission")).toHaveValue(5)
        expect(payoutField()).toHaveValue(3)
    })

    it("shows the commission payouts that will be saved", async () => {
        const {sheet, next, typeTerm, pickAgent} = await openAtTerms({plan: "Flat rate"})
        await typeTerm("12")
        await next()
        await pickAgent()

        const [, payouts] = sheet.getAllByRole("table")
        const [, ...rows] = within(payouts).getAllByRole("row")
        expect(rows.map((row) => within(row).getAllByRole("cell").map((cell) => cell.textContent))).toEqual([
            ["1", "January 2027", "TZS 166,666"],
            ["2", "February 2027", "TZS 166,666"],
            ["3", "March 2027", "TZS 166,668"],
        ])
    })
})

describe("saving (0005 AC-6, AC-10, AC-11, AC-13)", () => {
    const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), {status, headers: {"content-type": "application/json"}})
    const saved = () => json(201, {id: id(8), totalContractValue: 10_000_000})
    // Answers each save with the next reply, and keeps what was sent.
    const answerSaves = (...replies: (() => Response | Promise<Response>)[]) => {
        const sent: Record<string, unknown>[] = []
        responses["/api/contracts"] = async (init: RequestInit) => {
            sent.push(JSON.parse(String(init.body)))
            return replies[Math.min(sent.length, replies.length) - 1]()
        }
        return sent
    }
    const openAtReview = async (plots = 1) => {
        const opened = await openAtTerms({plan: "Flat rate", plots})
        await opened.typeTerm("12")
        await opened.next()
        const saveButton = () => opened.sheet.getByRole("button", {name: "Save contract"})
        return {...opened, saveButton}
    }
    const closed = () => waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())

    it("sends what was entered, and no commission without an agent", async () => {
        const sent = answerSaves(saved)
        const {user, saveButton} = await openAtReview()

        await user.click(saveButton())
        await closed()

        expect(sent).toEqual([{
            id: expect.stringMatching(/^[0-9a-f-]{36}$/), projectId: id(3), clientContactId: id(1),
            plots: [{plotId: id(4), allocatedValue: 10_000_000}], purchasePlan: "FLAT_RATE", termMonths: 12,
            startDate: "2027-01-15", downpaymentPercent: null, cancellationFeePercent: 10, salesAgentContactId: null,
        }])
    })

    it("sends the agent with the commission shown", async () => {
        const sent = answerSaves(saved)
        const {user, saveButton, pickAgent} = await openAtReview()
        await pickAgent()

        await user.click(saveButton())
        await closed()

        expect(sent[0]).toMatchObject({salesAgentContactId: id(2), commissionPercent: 5, commissionPayoutMonths: 3})
    })

    it("sends one request for a double click, and holds the sheet open while it runs", async () => {
        let finish = () => undefined as void
        const sent = answerSaves(() => new Promise<Response>((resolve) => {
            finish = () => resolve(saved())
        }))
        const {user, sheet, saveButton} = await openAtReview()

        await user.dblClick(saveButton())

        const saving = await sheet.findByRole("button", {name: "Saving..."})
        expect(saving).toBeDisabled()
        await user.keyboard("{Escape}")
        expect(screen.getByRole("dialog")).toBeInTheDocument()
        finish()
        await closed()
        expect(sent).toHaveLength(1)
    })

    it("keeps the form after a failed save, and retries under the same id", async () => {
        const sent = answerSaves(() => Promise.reject(new TypeError("Failed to fetch")), saved)
        const failed = vi.spyOn(toast, "error")
        const {user, saveButton} = await openAtReview()

        await user.click(saveButton())
        await waitFor(() => expect(failed).toHaveBeenCalledWith("Could not save the contract", expect.anything()))
        await user.click(saveButton())
        await closed()

        expect(sent).toHaveLength(2)
        expect(sent[1]).toEqual(sent[0])
    })

    it("uses a new id for the next contract", async () => {
        const sent = answerSaves(saved)
        const first = await openAtReview()
        await first.user.click(first.saveButton())
        await closed()

        // The same mounted sheet, opened again, starts empty.
        await first.user.click(screen.getByRole("button", {name: "New Contract"}))
        const sheet = within(await screen.findByRole("dialog"))
        expect(sheet.getAllByText("No plots picked yet")).not.toHaveLength(0)
        const pick = async (index: number, name: RegExp) => {
            await first.user.click(sheet.getAllByRole("combobox")[index])
            await first.user.click(await screen.findByRole("option", {name}))
        }
        const next = () => first.user.click(sheet.getByRole("button", {name: "Next"}))
        await pick(0, /Asha Mdoe/)
        await pick(1, /Mbezi/)
        await next()
        await first.user.click(sheet.getAllByRole("checkbox")[0])
        await next()
        await first.user.click(sheet.getByRole("radio", {name: /^Flat rate/}))
        await first.user.type(sheet.getByLabelText(/^Term/), "1")
        await next()
        await first.user.click(sheet.getByRole("button", {name: "Save contract"}))
        await closed()

        expect(sent).toHaveLength(2)
        expect(sent[1].id).not.toBe(sent[0].id)
    }, 15_000)

    it("goes back to the plots when one was sold meanwhile, keeping the rest", async () => {
        const sent = answerSaves(() => {
            responses["/api/plots"] = (defaultResponses["/api/plots"] as Record<string, unknown>[])
                .map((plot) => (plot.plotNumber === "8" ? {...plot, availability: "SOLD", activeContractId: id(8)} : plot))
            return json(409, {error: "plots_unavailable", plotNumbers: ["8"]})
        }, saved)
        const told = vi.spyOn(toast, "error")
        const {user, sheet, next, termField, saveButton} = await openAtReview(2)

        await user.click(saveButton())

        await waitFor(() => expect(screen.getByRole("dialog")).toHaveAccessibleDescription(/^Step 2/))
        expect(told).toHaveBeenCalledWith("Plot 8 is no longer available. Replace it and save again.")
        const card = sheet.getByRole("button", {name: "Remove Plot 8 (S-45)"}).closest("li")!
        expect(within(card).getByText(/No longer available/)).toBeInTheDocument()
        expect(sheet.getAllByText(/No longer available/)).toHaveLength(1)
        await waitFor(() => expect(sheet.queryByRole("checkbox", {name: /^Plot 8/})).not.toBeInTheDocument())

        await user.click(sheet.getByRole("button", {name: "Remove Plot 8 (S-45)"}))
        await next()
        expect(termField()).toHaveValue(12)
        await next()
        await user.click(saveButton())
        await closed()
        expect(sent[1].plots).toEqual([{plotId: id(4), allocatedValue: 10_000_000}])
    })

    it("shows what the server refused next to its field, on the first step that has one", async () => {
        answerSaves(() => json(422, {error: "invalid", fields: {
            commissionPercent: "Too high", termMonths: "Pick a shorter term",
        }}))
        const {user, sheet, termField, saveButton} = await openAtReview()

        await user.click(saveButton())

        await waitFor(() => expect(screen.getByRole("dialog")).toHaveAccessibleDescription(/^Step 3/))
        expect(sheet.getByText("Pick a shorter term")).toBeInTheDocument()
        expect(termField()).toBeInvalid()
        expect(termField()).toHaveValue(12)
    })
})
