// @vitest-environment jsdom
import {expect, it, vi} from "vitest"
import {render, screen} from "@testing-library/react"
import {Route} from "./templates.tsx"

const auth = vi.hoisted(() => ({role: "org:admin"}))
vi.mock("@clerk/react", () => ({
    useAuth: () => ({getToken: async () => "session-token", has: ({role}: {role: string}) => role === auth.role}),
}))
// The table has its own tests.
vi.mock("@/components/data-grids/message-templates-datagrid.tsx", () => ({MessageTemplatesDataGrid: () => null}))

it.each([["org:member", 0], ["org:admin", 1]])("offers %s New Template %i times (spec 0007, AC-16)", (role, times) => {
    auth.role = role
    const Page = Route.options.component!
    render(<Page/>)

    expect(screen.getByText("Messaging Templates")).toBeInTheDocument()
    expect(screen.queryAllByRole("button", {name: "New Template"})).toHaveLength(times)
})
