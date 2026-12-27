import {useAuth} from "@clerk/react"

// Only decides what to show. The API checks the role again on every request.
export function useIsAdmin(): boolean {
    const {has} = useAuth()
    return has?.({role: "org:admin"}) ?? false
}

// Why this person may not use an admin only action, or null when they may.
export function useAdminOnlyReason(): string | null {
    return useIsAdmin() ? null : "Only an admin can do this"
}
