import {toast} from "sonner"

// A failed answer from the API. Throw this from a queryFn, so React Query knows
// not to repeat a request that was refused (4xx).
export class ApiError extends Error {
    readonly status: number

    constructor(message: string, status: number) {
        super(message)
        this.name = "ApiError"
        this.status = status
    }
}

// Thrown by lib/api.ts after it has already told the person what is wrong.
export class ShownApiError extends ApiError {
    readonly code: string

    constructor(message: string, status: number, code: string) {
        super(message, status)
        this.name = "ShownApiError"
        this.code = code
    }
}

export const isAlreadyShown = (error: unknown): error is ShownApiError => error instanceof ShownApiError

// Use in place of toast.error() for a failed request, so nobody sees two toasts
// for one problem. Shows the error's own message unless given another.
export function toastError(
    error: unknown,
    message = error instanceof Error ? error.message : "Something went wrong",
    options?: Parameters<typeof toast.error>[1],
): void {
    if (isAlreadyShown(error)) return
    if (options) toast.error(message, options)
    else toast.error(message)
}

// React Query's default is three more tries. A refusal will not change by asking again.
export const shouldRetry = (failureCount: number, error: unknown): boolean =>
    failureCount < 3 && !(error instanceof ApiError && error.status < 500)
