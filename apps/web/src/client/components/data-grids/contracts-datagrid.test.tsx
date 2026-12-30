// @vitest-environment jsdom
import {expect, it, vi} from "vitest"
import {render, screen} from "@testing-library/react"
import {QueryClient, QueryClientProvider} from "@tanstack/react-query"
import {TooltipProvider} from "@/components/ui/tooltip.tsx"
import {ContractsDataGrid} from "./contracts-datagrid.tsx"

vi.mock("@clerk/react", () => ({
    useAuth: () => ({getToken: async () => "session-token", has: () => false}),
    useOrganization: () => ({organization: null}),
}))

Element.prototype.getAnimations ??= () => []

it("shows a contract's value in Tanzanian shillings", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([{
        id: "ct-1", status: "ACTIVE", startDate: "2026-01-10", totalContractValue: "10000000", purchasePlan: "FLAT_RATE",
        client: {id: "k-1", fullName: "Asha Mdoe"}, contractPlots: [],
    }]), {headers: {"content-type": "application/json"}})))

    render(
        <QueryClientProvider client={new QueryClient()}>
            <TooltipProvider><ContractsDataGrid/></TooltipProvider>
        </QueryClientProvider>,
    )

    // toHaveTextContent treats the no break space of the formatter as a space.
    expect(await screen.findByText(/10,000,000/)).toHaveTextContent("TZS 10,000,000")
})
