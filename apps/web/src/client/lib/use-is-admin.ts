import {useAuth} from "@clerk/react"

// Leave out an action this person may not use, rather than disabling it (spec
// 0007, AC-16). False until Clerk has loaded, so nothing shows and then vanishes.
// Only decides what to show. The API checks the role again on every request.
export function useIsAdmin(): boolean {
    const {has} = useAuth()
    return has?.({role: "org:admin"}) ?? false
}
