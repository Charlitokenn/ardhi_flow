import {hashKey, type QueryKey} from "@tanstack/react-query"

// Every query in this app is about the active organization, but its key only
// names the resource (["contacts"]). This puts the organization id into the key
// the cache actually stores under, for all of them at once, so data loaded for
// one organization can never be shown for another. Set as the default
// `queryKeyHashFn` in router.tsx. Invalidating by key still works as before.
let activeOrgId: string | null = null

// Called while rendering, before anything below reads the cache (main.tsx).
export function setActiveOrgId(orgId: string | null | undefined): void {
    activeOrgId = orgId ?? null
}

export function hashKeyForActiveOrg(queryKey: QueryKey): string {
    return hashKey([activeOrgId, ...queryKey])
}
