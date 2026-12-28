// @vitest-environment jsdom
// Who the app shows admin only actions to (spec 0007, AC-16).
import {expect, it, vi} from "vitest"
import {renderHook} from "@testing-library/react"
import {useIsAdmin} from "./use-is-admin.ts"

const auth = vi.hoisted(() => ({has: undefined as ((check: {role: string}) => boolean) | undefined}))
vi.mock("@clerk/react", () => ({useAuth: () => auth}))

it.each([
    ["org:admin", true],
    ["org:member", false],
    ["org:owner", false],
])("treats %s as an admin: %s (AC-16)", (role, expected) => {
    auth.has = (check) => check.role === role
    expect(renderHook(() => useIsAdmin()).result.current).toBe(expected)
})

it("says no until Clerk has loaded, so an action never shows and then vanishes (AC-16)", () => {
    auth.has = undefined
    expect(renderHook(() => useIsAdmin()).result.current).toBe(false)
})
