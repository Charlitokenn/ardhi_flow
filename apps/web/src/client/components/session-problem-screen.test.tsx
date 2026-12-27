// @vitest-environment jsdom
import {expect, it, vi} from "vitest"
import {fireEvent, render, screen} from "@testing-library/react"
import {SessionProblemScreen} from "./session-problem-screen"

const signOut = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock("@clerk/react", () => ({useClerk: () => ({signOut})}))

it("explains the problem and offers a retry and a way out", () => {
    const reload = vi.fn()
    vi.stubGlobal("location", {reload})
    render(<SessionProblemScreen/>)

    expect(screen.getByRole("alert").textContent).toContain("We could not confirm your sign in")
    fireEvent.click(screen.getByRole("button", {name: "Try again"}))
    expect(reload).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole("button", {name: "Sign out"}))
    expect(signOut).toHaveBeenCalledWith({redirectUrl: "/sign-in"})
})
