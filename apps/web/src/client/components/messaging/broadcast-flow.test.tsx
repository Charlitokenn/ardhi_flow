// @vitest-environment jsdom
import {beforeEach, describe, expect, it, vi} from "vitest"
import {render, screen} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {QueryClient, QueryClientProvider} from "@tanstack/react-query"
import {TooltipProvider} from "@/components/ui/tooltip"
import BroadcastFlow from "./broadcast-flow.tsx"
import {EMPTY_AUDIENCE} from "./compose-campaign.ts"

// Boundaries only: Clerk, analytics, the network and the toast host.
const auth = vi.hoisted(() => ({role: "org:admin"}))
vi.mock("@clerk/react", () => ({
    useAuth: () => ({getToken: async () => "session-token", has: ({role}: {role: string}) => role === auth.role}),
    useOrganization: () => ({organization: null}),
}))
vi.mock("posthog-js/react", () => ({usePostHog: () => ({capture: vi.fn()})}))
vi.mock("sonner", () => ({toast: Object.assign(vi.fn(), {error: vi.fn(), success: vi.fn()})}))

const audience = {
    recipients: [{contactId: "k-1", name: "Asha Mdoe", phone: "255700000001"}],
    skipped: [],
    skippedCounts: {optedOut: 0, nothingDue: 0, noValidNumber: 0, duplicateNumber: 0, tooLong: 0},
    totalSegments: 1, estimatedCost: 30, balance: {smsBalance: 100, display: "100 SMS"}, balanceSufficient: true,
}
let requests: string[]

beforeEach(() => {
    requests = []
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = `${init?.method ?? "GET"} ${new URL(String(input), "http://app.test").pathname}`
        requests.push(request)
        const body = request.endsWith("/sms-settings") ? {configured: true}
            : request.endsWith("/audience-preview") ? audience
                : request.endsWith("/message-templates") ? []
                : request.endsWith("/send") ? {recipientCount: 1}
                    : {id: "c-1"}
        return new Response(JSON.stringify(body), {headers: {"content-type": "application/json"}})
    }))
})

async function openLastStep(role: string) {
    auth.role = role
    const user = userEvent.setup()
    render(
        <QueryClientProvider client={new QueryClient()}>
            <TooltipProvider>
                <BroadcastFlow
                    onBack={() => undefined}
                    draft={{id: "c-1", name: "October", type: "GENERAL", templateId: null, templateBody: "Habari", audience: EMPTY_AUDIENCE}}
                />
            </TooltipProvider>
        </QueryClientProvider>,
    )
    await user.click(screen.getByRole("button", {name: "Review & Send"}))
    await screen.findByText("100 SMS")
    return {user, send: screen.getByRole("button", {name: "Send Campaign"})}
}
const sends = () => requests.filter((r) => r.endsWith("/send"))

describe("sending a campaign (spec 0007, AC-14, AC-16)", () => {
    it("is blocked for a member, who can reach the button and its reason, and still save", async () => {
        const {user, send} = await openLastStep("org:member")

        expect(send).toBeEnabled()
        expect(send).toHaveAttribute("aria-disabled", "true")
        expect(send).toHaveAccessibleDescription("Only an admin can do this")
        send.focus()
        await user.keyboard("{Enter}")
        await user.click(screen.getByRole("button", {name: "Save draft"}))

        await vi.waitFor(() => expect(requests).toContain("PATCH /api/campaigns/c-1"))
        expect(sends()).toEqual([])
    })

    it("works for an admin, with no reason shown", async () => {
        const {user, send} = await openLastStep("org:admin")

        await vi.waitFor(() => expect(send).toBeEnabled())
        expect(send).not.toHaveAttribute("aria-disabled")
        expect(screen.queryByText("Only an admin can do this")).not.toBeInTheDocument()
        await user.click(send)

        await vi.waitFor(() => expect(sends()).toEqual(["POST /api/campaigns/c-1/send"]))
    })
})
