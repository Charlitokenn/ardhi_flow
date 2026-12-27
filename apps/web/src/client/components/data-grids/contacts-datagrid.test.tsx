// @vitest-environment jsdom
import {beforeEach, describe, expect, it, vi} from "vitest"
import {render, screen, within} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {QueryClient, QueryClientProvider} from "@tanstack/react-query"
import {TooltipProvider} from "@/components/ui/tooltip"
import {ContactsDataGrid} from "./contacts-datagrid.tsx"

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

const REASON = "Only an admin can do this"
let requests: string[]

beforeEach(() => {
    requests = []
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? "GET"
        requests.push(`${method} ${new URL(String(input), "http://app.test").pathname}`)
        const body = method === "GET" ? [{id: "k-1", fullName: "Asha Mdoe", contactType: "CLIENT", mobileNumber: "+255700000001"}] : {success: true}
        return new Response(JSON.stringify(body), {headers: {"content-type": "application/json"}})
    }))
})

async function openGrid(role: string) {
    auth.role = role
    const user = userEvent.setup()
    render(
        <QueryClientProvider client={new QueryClient()}>
            <TooltipProvider><ContactsDataGrid/></TooltipProvider>
        </QueryClientProvider>,
    )
    const row = (await screen.findByText("Asha Mdoe")).closest("tr")!
    return {user, row}
}
const deletes = () => requests.filter((r) => r.startsWith("DELETE"))

describe("deleting a contact (spec 0007, AC-16)", () => {
    it("is blocked for a member in the row menu, by keyboard too, with the reason in view", async () => {
        const {user, row} = await openGrid("org:member")
        within(row).getAllByRole("button").at(-1)!.focus()
        await user.keyboard("{Enter}")

        const item = await screen.findByRole("menuitem", {name: /Delete/})
        expect(item).toHaveAttribute("aria-disabled", "true")
        expect(item).toHaveTextContent(REASON)
        await user.keyboard("{End}")
        expect(item).toHaveFocus()
        await user.keyboard("{Enter}")

        expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
        expect(deletes()).toEqual([])
    })

    it("is blocked for a member in the bulk bar, and described by the reason", async () => {
        const {user, row} = await openGrid("org:member")
        await user.click(within(row).getByRole("checkbox"))

        const button = await screen.findByRole("button", {name: /^Delete/})
        expect(button).toHaveAccessibleDescription(REASON)
        await user.click(button)

        expect(deletes()).toEqual([])
        expect(screen.getByText("Asha Mdoe")).toBeInTheDocument()
    })

    it("still lets a member edit", async () => {
        const {user, row} = await openGrid("org:member")
        await user.click(within(row).getAllByRole("button").at(-1)!)
        expect(await screen.findByRole("menuitem", {name: "Edit"})).not.toHaveAttribute("aria-disabled")
    })

    it("works for an admin, after a confirmation", async () => {
        const {user, row} = await openGrid("org:admin")
        await user.click(within(row).getAllByRole("button").at(-1)!)
        const item = await screen.findByRole("menuitem", {name: "Delete"})
        expect(item).not.toHaveAttribute("aria-disabled")
        await user.click(item)
        expect(deletes()).toEqual([])

        await user.click(within(await screen.findByRole("dialog")).getByRole("button", {name: /delete/i}))
        await vi.waitFor(() => expect(deletes()).toEqual(["DELETE /api/contacts/k-1"]))
    })
})
