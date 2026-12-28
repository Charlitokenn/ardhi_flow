// @vitest-environment jsdom
// Commission payout months follow the finished term, not each keystroke
// (spec 0005, AC-6).
import {beforeEach, expect, it, vi} from "vitest"
import {render, screen, within} from "@testing-library/react"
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
    "/api/plots": [{
        id: id(4), plotNumber: "7", surveyedPlotNumber: null, availability: "AVAILABLE", activeContractId: null,
        unsurveyedSize: "400", surveyedSize: null, pricePerSqm: "25000", projectId: id(3), isDeleted: false,
    }],
    "/api/commission-settings": {defaultCommissionPercent: 5, defaultPayoutMonths: 3, defaultCancellationFeePercent: 10},
}

beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const {pathname} = new URL(String(input), "http://app.test")
        return new Response(JSON.stringify(responses[pathname]), {headers: {"content-type": "application/json"}})
    }))
})

// Opens the sheet and fills it up to the Terms step, on a flat rate plan.
async function openAtTerms() {
    const user = userEvent.setup()
    render(
        <QueryClientProvider client={new QueryClient()}>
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
    await user.click(await sheet.findByRole("checkbox"))
    await next()
    await user.click(sheet.getByRole("radio", {name: /^Flat rate/}))

    const typeTerm = async (term: string) => {
        await user.clear(sheet.getByLabelText(/^Term/))
        await user.type(sheet.getByLabelText(/^Term/), term)
    }
    const payoutField = () => sheet.getByLabelText(/^Paid out over/)
    return {user, sheet, next, typeTerm, payoutField, pickAgent: () => pick(0, /Agent Alex/)}
}

it("keeps the default payout months when the term is typed key by key", async () => {
    const {next, typeTerm, payoutField, pickAgent} = await openAtTerms()
    await typeTerm("12")
    await next()
    await pickAgent()
    expect(payoutField()).toHaveValue(3)
})

it("lowers the payout months to a shorter term, also when going back to change it", async () => {
    const {user, sheet, next, typeTerm, payoutField, pickAgent} = await openAtTerms()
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
