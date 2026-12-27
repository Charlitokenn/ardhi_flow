// @vitest-environment jsdom
import {beforeEach, describe, expect, it, vi} from "vitest"
import {render, screen} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {QueryClient, QueryClientProvider} from "@tanstack/react-query"
import {TooltipProvider} from "@/components/ui/tooltip"
import {InstallmentsReminderDataGrid} from "./installments-reminder-datagrid.tsx"

// Boundaries only: Clerk, the network and the toast host.
const auth = vi.hoisted(() => ({role: "org:member", userId: "user_2"}))
vi.mock("@clerk/react", () => ({
    useAuth: () => ({
        getToken: async () => "session-token",
        userId: auth.userId,
        has: ({role}: {role: string}) => role === auth.role,
    }),
}))
vi.mock("sonner", () => ({toast: Object.assign(vi.fn(), {error: vi.fn(), success: vi.fn()})}))

// jsdom has no layout, and this grid only draws the rows that fit its height.
Object.defineProperty(HTMLElement.prototype, "offsetHeight", {configurable: true, get: () => 600})
Object.defineProperty(HTMLElement.prototype, "offsetWidth", {configurable: true, get: () => 1200})
// Not in jsdom either.
Element.prototype.getAnimations ??= () => []
Element.prototype.scrollIntoView ??= () => undefined

const REASON = "Only the author or an admin can change this comment"
let comment: {createdBy: string | null; eventType: string}

beforeEach(() => {
    Object.assign(auth, {role: "org:member"})
    comment = {createdBy: "user_2", eventType: "FOLLOWUP_COMMENT"}
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([{
        id: "i-1", contractId: "ct-1", contractPlotId: "cp-1", plotId: "p-1", installmentNo: 1,
        originalDueDate: "2026-01-10", dueDate: "2026-01-10", rescheduledCount: 0,
        amountDue: "1000", amountPaid: "0", penaltyAmount: "0", waivedAmount: "0", status: "DUE", paidAt: null,
        createdAt: null, updatedAt: null,
        contract: {id: "ct-1", status: "ACTIVE", client: {id: "k-1", fullName: "Asha Mdoe", mobileNumber: null}},
        plot: {id: "p-1", plotNumber: "7", project: {id: "pr-1", projectName: "Mbezi"}},
        comments: [{id: "c-1", message: "Promised to pay on Friday", createdAt: "2026-01-11T08:00:00.000Z", ...comment}],
    }]), {headers: {"content-type": "application/json"}})))
})

async function openComments() {
    const user = userEvent.setup()
    render(
        <QueryClientProvider client={new QueryClient()}>
            <TooltipProvider><InstallmentsReminderDataGrid/></TooltipProvider>
        </QueryClientProvider>,
    )
    await user.click(await screen.findByRole("button", {name: /^Open comments for Asha Mdoe/}))
    return user
}

describe("changing a follow up comment (spec 0007, AC-15, AC-16)", () => {
    it.each([
        ["its author", "org:member", "user_2"],
        ["an admin", "org:admin", "user_9"],
    ])("is open to %s", async (_who, role, createdBy) => {
        auth.role = role
        comment.createdBy = createdBy
        const user = await openComments()
        await user.click(await screen.findByRole("button", {name: "Comment actions"}))
        await user.click(screen.getByRole("button", {name: "Edit comment"}))
        expect(screen.getByDisplayValue("Promised to pay on Friday")).toBeInTheDocument()
    })

    it.each([["someone else", "user_9"], ["nobody known", null]])(
        "is blocked for a member when it was written by %s, with the reason",
        async (_who, createdBy) => {
            comment.createdBy = createdBy
            const user = await openComments()
            await user.click(await screen.findByRole("button", {name: "Comment actions"}))

            for (const name of ["Edit comment", "Delete Comment"]) {
                const button = screen.getByRole("button", {name})
                expect(button).toBeEnabled()
                expect(button).toHaveAttribute("aria-disabled", "true")
                expect(button).toHaveAccessibleDescription(REASON)
                await user.click(button)
            }
            expect(screen.queryByDisplayValue("Promised to pay on Friday")).not.toBeInTheDocument()
            expect(screen.queryByText("Delete this comment?")).not.toBeInTheDocument()
        },
    )

    it("is not offered on an entry the system made, even to an admin", async () => {
        auth.role = "org:admin"
        comment = {createdBy: null, eventType: "DELINQUENT_MARKED"}
        await openComments()
        expect(await screen.findByText("ArdhiFlow System")).toBeInTheDocument()
        expect(screen.queryByRole("button", {name: "Comment actions"})).not.toBeInTheDocument()
    })
})
