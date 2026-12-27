// @vitest-environment jsdom
import {beforeEach, describe, expect, it, vi} from "vitest"
import {useAuth} from "@clerk/react"
import {useEffect, useRef} from "react"
import {act, render, screen, waitFor} from "@testing-library/react"
import {QueryClient, QueryClientProvider, useQuery} from "@tanstack/react-query"
import {
    createMemoryHistory,
    createRootRouteWithContext,
    createRoute,
    createRouter,
    Outlet,
    RouterProvider,
} from "@tanstack/react-router"
import {hashKeyForActiveOrg, setActiveOrgId} from "@/lib/org-query-key.ts"
import {Route as OrgRoute} from "@/routes/_authed/_org/route.tsx"
import type {RouterAuthContext} from "@/router"

const auth = vi.hoisted(() => ({orgId: "org_1", role: "org:admin", listeners: new Set<() => void>()}))

// Like the real hook, it renders its users again when the organization changes.
vi.mock("@clerk/react", async () => {
    const {useSyncExternalStore} = await import("react")
    return {
    useAuth: () => {
        const orgId = useSyncExternalStore(
            (listener) => {
                auth.listeners.add(listener)
                return () => auth.listeners.delete(listener)
            },
            () => auth.orgId,
        )
        return {
            orgId,
            getToken: async () => "session-token",
            has: ({role}: {role: string}) => role === auth.role,
        }
    },
    OrganizationSwitcher: () => <div>organization switcher</div>,
    UserButton: () => <div>user button</div>,
    }
})
vi.mock("@/components/app-sidebar", () => ({AppSidebar: () => <nav>sidebar</nav>}))
vi.mock("@/components/presence/online-users.tsx", () => ({OnlineUsers: () => null}))
vi.mock("@/components-reusable/reusable-quick-actions.tsx", () => ({QuickActionsMenu: () => null}))
vi.mock("@/components/network-status-banner.tsx", () => ({NetworkStatusBanner: () => null}))
vi.mock("@/components/mode-toggle", () => ({ModeToggle: () => null}))

type Status = {state: string; canRetry?: boolean; retryAvailableAt?: string | null}
const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {status, headers: {"content-type": "application/json"}})

let respond: (method: string, path: string) => Response
let requests: string[]
const pageLoader = vi.fn()

function openApp() {
    const queryClient = new QueryClient({
        defaultOptions: {queries: {staleTime: 30_000, queryKeyHashFn: hashKeyForActiveOrg}},
    })
    const root = createRootRouteWithContext<{auth: RouterAuthContext; queryClient: QueryClient}>()({component: Outlet})
    // The real layout's options on a small tree, with a page whose loader is watched.
    const org = createRoute({...(OrgRoute.options as object), getParentRoute: () => root, id: "_org"} as never)
    const page = createRoute({
        getParentRoute: () => org,
        path: "/dashboard",
        loader: pageLoader,
        component: function Page() {
            const {data} = useQuery({queryKey: ["contacts"], queryFn: async () => `contacts of ${auth.orgId}`})
            return <><p>dashboard page</p><p>{data}</p></>
        },
    } as never)
    const makeContext = () => ({
        auth: {isSignedIn: true, orgId: auth.orgId, getToken: async () => "session-token"},
        queryClient,
    })
    const router = createRouter({
        routeTree: root.addChildren([(org as never as typeof root).addChildren([page] as never)] as never),
        history: createMemoryHistory({initialEntries: ["/dashboard"]}),
        context: makeContext(),
    } as never)
    const App = () => {
        // The same steps as InnerApp in main.tsx.
        const {orgId} = useAuth()
        const lastOrgId = useRef(orgId)
        setActiveOrgId(orgId)
        useEffect(() => {
            if (lastOrgId.current !== orgId) void router.invalidate()
            lastOrgId.current = orgId
        }, [orgId])
        return (
            <QueryClientProvider client={queryClient}>
                <RouterProvider router={router as never} context={makeContext() as never}/>
            </QueryClientProvider>
        )
    }
    render(<App/>)
}

function switchTo(orgId: string) {
    act(() => {
        auth.orgId = orgId
        auth.listeners.forEach((listener) => listener())
    })
}

const statusOnly = (status: Status) => () => json({canRetry: false, retryAvailableAt: null, ...status})

beforeEach(() => {
    vi.useFakeTimers({shouldAdvanceTime: true})
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    window.scrollTo = () => undefined
    Object.assign(auth, {orgId: "org_1", role: "org:admin"})
    pageLoader.mockReset()
    requests = []
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? "GET"
        const path = new URL(String(input), "http://app.test").pathname
        requests.push(`${method} ${path}`)
        return respond(method, path)
    }))
    return () => vi.useRealTimers()
})

const tenantRequests = () => requests.filter((r) => !r.includes("/api/workspace-status"))

describe("workspace status screen", () => {
    it("waits, then opens the page by itself, with no tenant request before (AC-1, AC-7)", async () => {
        let state = "setting_up"
        respond = (_method, path) => path.includes("workspace-status")
            ? json({state, canRetry: false, retryAvailableAt: null})
            : json({})
        openApp()
        expect(await screen.findByText("Setting up your workspace")).toBeInTheDocument()
        expect(screen.getByText("organization switcher")).toBeInTheDocument()
        await act(() => vi.advanceTimersByTimeAsync(5_000))
        expect(pageLoader).not.toHaveBeenCalled()
        expect(tenantRequests()).toEqual([])

        state = "ready"
        await act(() => vi.advanceTimersByTimeAsync(2_500))
        expect(await screen.findByText("dashboard page")).toBeInTheDocument()
        expect(pageLoader).toHaveBeenCalled()
        expect(tenantRequests()[0]).toBe("GET /api/company-settings")
    })

    it("does not carry a ready answer over to another organization (AC-7)", async () => {
        respond = statusOnly({state: "ready"})
        openApp()
        expect(await screen.findByText("dashboard page")).toBeInTheDocument()

        requests = []
        respond = statusOnly({state: "setting_up"})
        switchTo("org_2")
        expect(await screen.findByText("Setting up your workspace")).toBeInTheDocument()
        expect(screen.queryByText("dashboard page")).not.toBeInTheDocument()
        expect(tenantRequests()).toEqual([])
    })

    it("shows the new organization's own data after a switch between two ready ones (AC-7)", async () => {
        respond = statusOnly({state: "ready"})
        openApp()
        expect(await screen.findByText("contacts of org_1")).toBeInTheDocument()
        switchTo("org_2")
        expect(await screen.findByText("contacts of org_2")).toBeInTheDocument()
        expect(screen.queryByText("contacts of org_1")).not.toBeInTheDocument()
    })

    it("starts the setup once, after 10 seconds, when Clerk's message never came (AC-6)", async () => {
        respond = (method) => method === "POST"
            ? json({state: "setting_up", canRetry: false, retryAvailableAt: null})
            : json({state: requests.some((r) => r.startsWith("POST")) ? "setting_up" : "missing", canRetry: false, retryAvailableAt: null})
        openApp()
        await screen.findByText("Setting up your workspace")
        await act(() => vi.advanceTimersByTimeAsync(8_000))
        expect(requests.filter((r) => r.startsWith("POST"))).toEqual([])
        await act(() => vi.advanceTimersByTimeAsync(20_000))
        expect(requests.filter((r) => r.startsWith("POST"))).toEqual(["POST /api/workspace-status/start"])
    })

    it("lets an admin try again after a failure (AC-8, AC-9)", async () => {
        let state = "failed"
        respond = (method) => {
            if (method === "POST") state = "setting_up"
            return json({state, canRetry: state === "failed", retryAvailableAt: null})
        }
        openApp()
        expect(await screen.findByText("Setup did not finish")).toBeInTheDocument()
        expect(screen.getByRole("link", {name: "support@ardhiflow.cc"})).toBeInTheDocument()
        act(() => screen.getByRole("button", {name: "Try again"}).click())
        expect(await screen.findByText("Setting up your workspace")).toBeInTheDocument()
    })

    it("says when a blocked retry opens again (AC-9)", async () => {
        respond = statusOnly({state: "failed", retryAvailableAt: "2030-01-01T10:00:00.000Z"})
        openApp()
        expect(await screen.findByText(/You can try again after/)).toBeInTheDocument()
        expect(screen.getByRole("button", {name: "Try again"})).toBeDisabled()
    })

    it("asks a member to wait, with no button (AC-8)", async () => {
        auth.role = "org:member"
        respond = statusOnly({state: "failed"})
        openApp()
        expect(await screen.findByText(/Please wait, or ask an admin/)).toBeInTheDocument()
        expect(screen.queryByRole("button", {name: "Try again"})).not.toBeInTheDocument()
    })

    it.each([
        ["held", "Your organization is being reviewed"],
        ["refused", "Your organization was not approved"],
        ["unavailable", "This workspace is not available"],
    ])("explains %s, with a contact and a way out (AC-10)", async (state, title) => {
        respond = statusOnly({state})
        openApp()
        expect(await screen.findByText(title)).toBeInTheDocument()
        expect(screen.getByRole("link", {name: "support@ardhiflow.cc"})).toBeInTheDocument()
        expect(screen.getByText("organization switcher")).toBeInTheDocument()
        expect(screen.getByText("user button")).toBeInTheDocument()
    })

    it("opens the app again from the locked screen after an unlock (spec 0007 AC-8)", async () => {
        respond = statusOnly({state: "unavailable"})
        openApp()
        const checkAgain = () => screen.getByRole("button", {name: "Check again"})
        await screen.findByText("This workspace is not available")

        // Still locked: the screen stays, and the button can be used again.
        requests = []
        act(() => checkAgain().click())
        await waitFor(() => expect(requests).toEqual(["GET /api/workspace-status"]))
        await waitFor(() => expect(checkAgain()).toBeEnabled())
        expect(screen.queryByText("dashboard page")).not.toBeInTheDocument()

        respond = statusOnly({state: "ready"})
        act(() => checkAgain().click())
        expect(await screen.findByText("dashboard page")).toBeInTheDocument()
    })

    it("offers to check again when the request fails", async () => {
        respond = () => json({}, 500)
        openApp()
        expect(await screen.findByText("We could not check your workspace")).toBeInTheDocument()
        respond = statusOnly({state: "ready"})
        act(() => screen.getByRole("button", {name: "Check again"}).click())
        await waitFor(() => expect(screen.getByText("dashboard page")).toBeInTheDocument())
    })
})
