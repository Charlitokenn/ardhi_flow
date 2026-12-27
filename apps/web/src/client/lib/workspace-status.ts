import {useAuth} from "@clerk/react"
import {queryOptions, useQuery} from "@tanstack/react-query"
import {apiClient, type GetToken} from "@/lib/api.ts"
import {ApiError} from "@/lib/api-error.ts"

const FAST_POLL_MS = 2_000
const SLOW_POLL_MS = 10_000
// About a minute of fast polling.
const FAST_POLLS = 30
// While a retry is blocked, notice when it opens up again.
const FAILED_POLL_MS = 30_000

// Is this organization's workspace ready? The one tenant related request that
// is safe to send before it is. See docs/specs/0006, "Customer screen".
export function workspaceStatusQuery(getToken: GetToken, orgId: string) {
    return queryOptions({
        queryKey: ["workspace-status", orgId],
        queryFn: async () => {
            const res = await apiClient(getToken).api["workspace-status"].$get()
            if (!res.ok) throw new ApiError(`Failed to check the workspace (${res.status})`, res.status)
            return res.json()
        },
        // Once ready, the answer is kept for this organization for the session.
        staleTime: (query) => (query.state.data?.state === "ready" ? Infinity : 0),
        gcTime: Infinity,
        retry: false,
        refetchInterval: (query) => {
            if (query.state.status === "error") return false
            switch (query.state.data?.state) {
                case "setting_up":
                case "missing":
                    return query.state.dataUpdateCount < FAST_POLLS ? FAST_POLL_MS : SLOW_POLL_MS
                case "failed":
                    return FAILED_POLL_MS
                default:
                    return false
            }
        },
    })
}

export function useWorkspaceStatus() {
    const {getToken, orgId} = useAuth()
    return useQuery({...workspaceStatusQuery(getToken, orgId ?? ""), enabled: !!orgId})
}

// Thrown by the organization layout's beforeLoad, so that no page loader below
// it runs and no tenant data is requested.
export class WorkspaceNotReadyError extends Error {
    constructor() {
        super("Workspace is not ready")
        this.name = "WorkspaceNotReadyError"
    }
}
