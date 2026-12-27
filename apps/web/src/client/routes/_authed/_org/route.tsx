import * as React from 'react'
import {createFileRoute, ErrorComponent, type ErrorComponentProps, Link, Outlet, redirect, useMatches, useRouter} from '@tanstack/react-router'
import {AppSidebar} from "@/components/app-sidebar"
import {
    Breadcrumb,
    BreadcrumbItem,
    BreadcrumbLink,
    BreadcrumbList,
    BreadcrumbPage,
    BreadcrumbSeparator,
} from "@/components/ui/breadcrumb"
import {Separator} from "@/components/ui/separator"
import {SidebarInset, SidebarProvider, SidebarTrigger,} from "@/components/ui/sidebar"
import {useAuth, UserButton} from '@clerk/react'
import {ModeToggle} from '@/components/mode-toggle'
import {NetworkStatusBanner} from "@/components/network-status-banner.tsx";
import {QuickActionsMenu} from "@/components-reusable/reusable-quick-actions.tsx";
import {apiClient} from "@/lib/api.ts"
import {OnlineUsers} from "@/components/presence/online-users.tsx";
import {WorkspaceStatusScreen} from "@/components/workspace-status-screen.tsx";
import {useWorkspaceStatus, WorkspaceNotReadyError, workspaceStatusQuery} from "@/lib/workspace-status.ts";
import Loader from "@/components/loader.tsx";
import {ApiError} from "@/lib/api-error.ts";

export const Route = createFileRoute('/_authed/_org')({
    // Runs before this layout's loader and every page loader below it, and
    // stops them all unless the workspace is ready (spec 0006, AC-7).
    beforeLoad: async ({context}) => {
        const {orgId, getToken} = context.auth
        if (!orgId) {
            throw redirect({to: '/onboarding'})
        }
        const status = await context.queryClient
            .fetchQuery(workspaceStatusQuery(getToken, orgId))
            // The screen reads the same query and shows that the check failed.
            .catch(() => null)
        if (status?.state !== 'ready') throw new WorkspaceNotReadyError()
    },
    pendingComponent: () => <div className="h-svh"><Loader/></div>,
    errorComponent: OrgError,
    // Prefetches the tenant's `company_settings` row once per entry into the
    // org area, into the same React Query cache (`context.queryClient` is
    // the same singleton `main.tsx` wraps in <QueryClientProvider>) that
    // TeamSwitcher and BrandingSettingsForm already read via
    // useQuery(["company-settings"]) — neither needs to change: they'll see
    // this data already cached instead of firing their own request.
    // prefetchQuery (not ensureQueryData) so this doesn't block route entry —
    // a slow or failed settings fetch shouldn't hold up the whole org area
    // for what's ultimately a cosmetic sidebar slogan. Also no-ops if a
    // still-fresh entry already exists (per the global 30s staleTime in
    // router.tsx), so re-entering this route doesn't refire it every time.
    loader: ({context}) => {
        const api = apiClient(context.auth.getToken)
        void context.queryClient.prefetchQuery({
            queryKey: ['company-settings'],
            queryFn: async () => {
                const res = await api.api['company-settings'].$get()
                if (!res.ok) throw new ApiError(`Failed to load company settings (${res.status})`, res.status)
                return res.json()
            },
        })
    },
    component: OrgLayout,
})

function OrgError({error, reset}: ErrorComponentProps) {
    return error instanceof WorkspaceNotReadyError
        ? <WaitForWorkspace reset={reset}/>
        : <ErrorComponent error={error}/>
}

// Loads the page the visitor asked for once the workspace is ready.
function WaitForWorkspace({reset}: {reset: () => void}) {
    const router = useRouter()
    const isReady = useWorkspaceStatus().data?.state === 'ready'
    React.useEffect(() => {
        if (!isReady) return
        void router.invalidate().then(reset)
    }, [isReady, router, reset])
    return <WorkspaceStatusScreen/>
}

function OrgLayout() {
    // After a switch of organization this renders before beforeLoad has run
    // again, so it checks for itself.
    const {orgId} = useAuth()
    const {data: workspace} = useWorkspaceStatus()
    // The key starts every page afresh for the new organization, so nothing on
    // screen keeps the previous one's data.
    return workspace?.state === 'ready' ? <OrgShell key={orgId}/> : <WorkspaceStatusScreen/>
}

function OrgShell() {
    const matches = useMatches()

    const breadcrumbs = matches
        .filter((match) => match.staticData?.breadcrumb)
        .map((match) => ({
            label: match.staticData.breadcrumb,
            path: match.pathname,
            link: match.staticData.breadcrumbLink !== false,
        }))

    return (
        <SidebarProvider className="h-dvh">
            <AppSidebar/>

            <SidebarInset>
                <NetworkStatusBanner/>
                <header
                    className="flex border-b shrink-0 items-center py-2 gap-2 transition-[width,height] ease-linear group-has-data-[collapsible=icon]/sidebar-wrapper:h-12">
                    <div className="flex font-sans items-center gap-2 px-4">
                        <SidebarTrigger className="-ml-1"/>

                        <Separator
                            orientation="vertical"
                            className="mr-2 self-center"
                        />

                        <Breadcrumb>
                            <BreadcrumbList>
                                {breadcrumbs.map((crumb, index) => {
                                    const isLast = index === breadcrumbs.length - 1

                                    return (
                                        <React.Fragment key={crumb.path}>
                                            {index > 0 && (
                                                <BreadcrumbSeparator className="hidden md:block"/>
                                            )}

                                            <BreadcrumbItem
                                                className={index === 0 ? "hidden md:block" : ""}
                                            >
                                                {isLast || !crumb.link ? (
                                                    <BreadcrumbPage>
                                                        {crumb.label}
                                                    </BreadcrumbPage>
                                                ) : (
                                                    <BreadcrumbLink asChild>
                                                        <Link to={crumb.path}>
                                                            {crumb.label}
                                                        </Link>
                                                    </BreadcrumbLink>
                                                )}
                                            </BreadcrumbItem>
                                        </React.Fragment>
                                    )
                                })}
                            </BreadcrumbList>
                        </Breadcrumb>
                    </div>

                    <div className="ml-auto flex items-center gap-3 mr-6">
                        <OnlineUsers/>
                        <QuickActionsMenu/>
                        <ModeToggle/>
                        <UserButton/>
                    </div>
                </header>

                <main className="min-h-0 min-w-0 flex-1 overflow-y-auto p-6">
                    <Outlet/>
                </main>
            </SidebarInset>
        </SidebarProvider>
    )
}