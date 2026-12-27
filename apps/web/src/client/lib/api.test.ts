// @vitest-environment jsdom
import {beforeEach, describe, expect, it, vi} from "vitest"
import {toast} from "sonner"
import {apiClient, setApiHandlers} from "./api"
import {ApiError, shouldRetry, ShownApiError, toastError} from "./api-error"

vi.mock("sonner", () => ({toast: {error: vi.fn()}}))

const json = (status: number, body: unknown = {}) =>
    new Response(JSON.stringify(body), {status, headers: {"content-type": "application/json"}})

const onSessionProblem = vi.fn()
const onWorkspaceUnavailable = vi.fn()
const fetchMock = vi.fn<typeof fetch>()
const getToken = vi.fn<(options?: {skipCache?: boolean}) => Promise<string | null>>()
const list = () => apiClient(getToken).api.contacts.$get()
const sentTokens = () => fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get("Authorization"))

beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal("fetch", fetchMock)
    getToken.mockImplementation(async (options) => (options?.skipCache ? "fresh" : "cached"))
    setApiHandlers({onSessionProblem, onWorkspaceUnavailable})
})

describe("a refused token", () => {
    it("is refreshed and the request sent once more", async () => {
        fetchMock.mockResolvedValueOnce(json(401)).mockResolvedValueOnce(json(200, []))

        const res = await list()

        expect(res.status).toBe(200)
        expect(sentTokens()).toEqual(["Bearer cached", "Bearer fresh"])
        expect(onSessionProblem).not.toHaveBeenCalled()
    })

    it("shows the session problem after a second refusal, and stops there", async () => {
        fetchMock.mockImplementation(async () => json(401, {code: "unauthorized"}))

        const res = await list()

        expect(res.status).toBe(401)
        expect(fetchMock).toHaveBeenCalledTimes(2)
        expect(onSessionProblem).toHaveBeenCalledTimes(1)
    })

    it("shows the session problem when the refresh itself fails", async () => {
        fetchMock.mockResolvedValueOnce(json(401))
        getToken.mockResolvedValueOnce("cached").mockRejectedValueOnce(new Error("offline"))

        await expect(list()).rejects.toThrow("offline")
        expect(onSessionProblem).toHaveBeenCalledTimes(1)
    })

    it("sends a signed out person to sign in, without a second request", async () => {
        const location = {href: "/dashboard"}
        vi.stubGlobal("location", location)
        fetchMock.mockResolvedValueOnce(json(401))
        getToken.mockResolvedValueOnce("cached").mockResolvedValueOnce(null)

        await list()

        expect(location.href).toBe("/sign-in")
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(onSessionProblem).not.toHaveBeenCalled()
    })
})

describe("error codes", () => {
    it.each([["tenant_inactive", 409], ["tenant_missing", 404]])("%s opens the workspace screen", async (code, status) => {
        fetchMock.mockResolvedValueOnce(json(status, {error: "No workspace", code}))

        const res = await list()

        expect(onWorkspaceUnavailable).toHaveBeenCalledTimes(1)
        // The caller can still read the answer.
        expect(await res.json()).toEqual({error: "No workspace", code})
    })

    it.each([[404], [409]])("a plain %s from a route is left to the caller", async (status) => {
        fetchMock.mockResolvedValueOnce(json(status, {error: "Contact not found"}))

        expect((await list()).status).toBe(status)
        expect(onWorkspaceUnavailable).not.toHaveBeenCalled()
        expect(toast.error).not.toHaveBeenCalled()
    })

    it.each([["admin_only", 403], ["rate_limited", 429], ["tenant_unavailable", 503], ["database_unavailable", 503]])(
        "%s shows the message once and throws an error nobody shows again",
        async (code, status) => {
            fetchMock.mockResolvedValueOnce(json(status, {error: "Try again shortly", code}))

            const error = await list().catch((e: unknown) => e)
            expect(error).toBeInstanceOf(ShownApiError)
            toastError(error, "Failed to load contacts")

            expect(toast.error).toHaveBeenCalledTimes(1)
            expect(toast.error).toHaveBeenCalledWith("Try again shortly", {id: code})
        },
    )

    it("copes with an error that is not JSON", async () => {
        fetchMock.mockResolvedValueOnce(new Response("<html>", {status: 502}))
        expect((await list()).status).toBe(502)
    })
})

describe("shouldRetry", () => {
    it("never repeats a refusal, and gives up on the rest after 3 tries", () => {
        expect(shouldRetry(0, new ApiError("no", 403))).toBe(false)
        expect(shouldRetry(0, new ShownApiError("slow down", 429, "rate_limited"))).toBe(false)
        expect(shouldRetry(0, new ApiError("broken", 500))).toBe(true)
        expect(shouldRetry(0, new TypeError("Failed to fetch"))).toBe(true)
        expect(shouldRetry(3, new ApiError("broken", 500))).toBe(false)
    })
})
