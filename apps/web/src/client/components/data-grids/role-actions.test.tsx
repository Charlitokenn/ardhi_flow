// @vitest-environment jsdom
// What a member and an admin can see to do, table by table (spec 0007, AC-16).
import {beforeEach, describe, expect, it, vi} from "vitest"
import {type ReactNode} from "react"
import {render, screen, within} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {QueryClient, QueryClientProvider} from "@tanstack/react-query"
import {toast} from "sonner"
import {TooltipProvider} from "@/components/ui/tooltip"
import {ContactsDataGrid} from "./contacts-datagrid.tsx"
import {ContractsDataGrid} from "./contracts-datagrid.tsx"
import {MessageTemplatesDataGrid} from "./message-templates-datagrid.tsx"
import {ProjectPlotsDataGrid} from "./project-plots-datagrid.tsx"
import {ProjectsDataGrid} from "./projects-datagrid.tsx"
import {TransactionsDataGrid} from "./transactions-datagrid.tsx"

// Boundaries only: Clerk, the network and the toast host.
const auth = vi.hoisted(() => ({role: "org:admin"}))
vi.mock("@clerk/react", () => ({
    useAuth: () => ({getToken: async () => "session-token", has: ({role}: {role: string}) => role === auth.role}),
    useOrganization: () => ({organization: null}),
}))
vi.mock("sonner", () => ({toast: Object.assign(vi.fn(), {error: vi.fn(), success: vi.fn()})}))

// jsdom has neither of these.
Element.prototype.getAnimations ??= () => []
Element.prototype.scrollIntoView ??= () => undefined

const lists: Record<string, unknown[]> = {
    "/api/contacts": [{id: "k-1", fullName: "Asha Mdoe", contactType: "CLIENT", mobileNumber: "+255700000001"}],
    "/api/projects": [{id: "pr-1", projectName: "Mbezi", plots: []}],
    "/api/contracts": [{
        id: "ct-1", status: "ACTIVE", startDate: "2026-01-10", client: {id: "k-1", fullName: "Asha Mdoe"}, contractPlots: [],
    }],
    "/api/payments": [{
        id: "pay-1", amount: "1000", paidAt: "2026-01-10", method: "CASH", contact: {id: "k-1", fullName: "Asha Mdoe"},
    }],
    "/api/message-templates": [
        {id: "t-1", name: "Reminder", type: "GENERAL", channel: "SMS", body: "Habari", isActive: true, isDefault: false},
        {id: "t-2", name: "Old one", type: "GENERAL", channel: "SMS", body: "Habari", isActive: false, isDefault: false},
    ],
}
const plot = {
    id: "p-1", plotNumber: "7", surveyedPlotNumber: null, availability: "AVAILABLE" as const, activeContractId: null,
    unsurveyedSize: "400", surveyedSize: null, pricePerSqm: null, projectId: "pr-1", contactId: null, isDeleted: false,
    createdAt: null, updatedAt: null, contact: null,
}

beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "DELETE") {
            return new Response(JSON.stringify({error: "Only an admin can do this", code: "admin_only"}), {status: 403})
        }
        const {pathname} = new URL(String(input), "http://app.test")
        return new Response(JSON.stringify(lists[pathname] ?? []), {headers: {"content-type": "application/json"}})
    }))
})

async function open(grid: ReactNode, role: string) {
    auth.role = role
    const user = userEvent.setup()
    render(
        <QueryClientProvider client={new QueryClient()}>
            <TooltipProvider>{grid}</TooltipProvider>
        </QueryClientProvider>,
    )
    // Rows are drawn as placeholders until the data is in.
    await vi.waitFor(() => expect(within(screen.getAllByRole("row")[1]).getAllByRole("button").length).toBeGreaterThan(0))
    return {user, row: screen.getAllByRole("row")[1]}
}
const names = (elements: HTMLElement[]) => elements.map((e) => e.textContent?.trim())

describe.each([
    ["contacts", <ContactsDataGrid/>, ["Edit", "View"], ["Edit", "View", "Delete"]],
    ["projects", <ProjectsDataGrid/>, ["Edit", "View"], ["Edit", "View", "Delete"]],
    ["transactions", <TransactionsDataGrid/>, ["Edit", "View"], ["Edit", "View", "Delete"]],
    ["contracts", <ContractsDataGrid/>, ["View"], ["Edit", "View", "Delete"]],
])("the %s row menu", (_name, grid, memberItems, adminItems) => {
    it.each([["org:member", memberItems, 0], ["org:admin", adminItems, 1]])(
        "offers %s exactly %j",
        async (role, items, separators) => {
            const {user, row} = await open(grid, role)
            await user.click(within(row).getAllByRole("button").at(-1)!)

            expect(names(await screen.findAllByRole("menuitem"))).toEqual(items)
            expect(within(screen.getByRole("menu")).queryAllByRole("separator")).toHaveLength(separators)
        },
    )
})

describe.each([
    ["contacts", <ContactsDataGrid/>],
    ["projects", <ProjectsDataGrid/>],
    ["transactions", <TransactionsDataGrid/>],
    ["contracts", <ContractsDataGrid/>],
    ["plots", <ProjectPlotsDataGrid projectId="pr-1" plots={[plot]}/>],
])("the %s bulk bar", (_name, grid) => {
    it.each([["org:member", 0], ["org:admin", 1]])("offers %s Export, and Delete %i times", async (role, deletes) => {
        const {user, row} = await open(grid, role)
        await user.click(within(row).getByRole("checkbox"))

        expect(await screen.findByRole("button", {name: /^Export/})).toBeInTheDocument()
        expect(screen.queryAllByRole("button", {name: "Delete"})).toHaveLength(deletes)
    })
})

it.each([["org:member", 0], ["org:admin", 1]])("a plot row offers %s Edit, and Delete %i times", async (role, deletes) => {
    const {row} = await open(<ProjectPlotsDataGrid projectId="pr-1" plots={[plot]}/>, role)

    expect(within(row).getByRole("button", {name: "Edit plot 7"})).toBeInTheDocument()
    expect(within(row).queryAllByRole("button", {name: "Delete plot 7"})).toHaveLength(deletes)
})

describe("the Active column of message templates", () => {
    it("is a badge for a member", async () => {
        await open(<MessageTemplatesDataGrid/>, "org:member")

        expect(screen.queryByRole("switch")).not.toBeInTheDocument()
        expect(within(screen.getByText("Reminder").closest("tr")!).getByText("Active")).toBeInTheDocument()
        expect(within(screen.getByText("Old one").closest("tr")!).getByText("Inactive")).toBeInTheDocument()
    })

    it("is a switch for an admin", async () => {
        await open(<MessageTemplatesDataGrid/>, "org:admin")

        expect(screen.getAllByRole("switch").map((s) => s.getAttribute("aria-checked")).sort()).toEqual(["false", "true"])
    })
})

it("tells someone who just lost the admin role why a delete was refused, once", async () => {
    const {user, row} = await open(<ContactsDataGrid/>, "org:admin")
    await user.click(within(row).getByRole("checkbox"))
    await user.click(await screen.findByRole("button", {name: "Delete"}))

    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith("Only an admin can do this", {id: "admin_only"}))
    // The row comes back, and nothing else is reported on top.
    expect(await screen.findByText("Asha Mdoe")).toBeInTheDocument()
    expect(toast.error).toHaveBeenCalledTimes(1)
})
