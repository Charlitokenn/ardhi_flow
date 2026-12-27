// @vitest-environment jsdom
import {beforeEach, describe, expect, it, vi} from "vitest"
import {render, screen} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {QueryClient, QueryClientProvider} from "@tanstack/react-query"
import {SidebarProvider} from "@/components/ui/sidebar"
import {TooltipProvider} from "@/components/ui/tooltip"
import {TeamSwitcher} from "./team-switcher.tsx"

const auth = vi.hoisted(() => ({role: "org:admin"}))
vi.mock("@clerk/react", () => ({
    useAuth: () => ({getToken: async () => "session-token", has: ({role}: {role: string}) => role === auth.role}),
    useOrganization: () => ({organization: {name: "TAJ Homes", imageUrl: "logo.png"}}),
    OrganizationProfile: Object.assign(() => <p>Organization settings</p>, {Page: () => null}),
}))

beforeEach(() => {
    vi.stubGlobal("matchMedia", () => ({matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn()}))
    vi.stubGlobal("fetch", vi.fn(async () =>
        new Response(JSON.stringify({slogan: "Own your land"}), {headers: {"content-type": "application/json"}})))
})

async function open(role: string) {
    auth.role = role
    render(
        <QueryClientProvider client={new QueryClient()}>
            <TooltipProvider><SidebarProvider><TeamSwitcher/></SidebarProvider></TooltipProvider>
        </QueryClientProvider>,
    )
    await screen.findByText(/Own your land/)
    return userEvent.setup()
}

describe("the organization name in the sidebar (spec 0007, AC-16)", () => {
    it("is only a name for a member: no button, no focus, no settings", async () => {
        const user = await open("org:member")

        expect(screen.getByRole("img", {name: "logo"})).toBeInTheDocument()
        expect(screen.queryByRole("button")).not.toBeInTheDocument()
        await user.tab()
        expect(document.body).toHaveFocus()
        await user.click(screen.getByText("TAJ Homes"))
        expect(screen.queryByText("Organization settings")).not.toBeInTheDocument()
    })

    it("opens the settings for an admin", async () => {
        const user = await open("org:admin")
        await user.click(screen.getByRole("button", {name: /TAJ Homes/}))
        expect(await screen.findByText("Organization settings")).toBeInTheDocument()
    })

    it.each(["{Enter}", " "])("opens the settings for an admin who presses %j", async (key) => {
        const user = await open("org:admin")
        await user.tab()
        expect(screen.getByRole("button", {name: /TAJ Homes/})).toHaveFocus()
        await user.keyboard(key)
        expect(await screen.findByText("Organization settings")).toBeInTheDocument()
    })
})
