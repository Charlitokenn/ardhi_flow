import {type ReactNode, useEffect} from "react"
import {OrganizationSwitcher, useAuth, UserButton} from "@clerk/react"
import {useMutation, useQueryClient} from "@tanstack/react-query"
import {CircleAlertIcon, ClockIcon, LockIcon} from "lucide-react"
import {usePostHog} from "posthog-js/react"
import {
    Empty,
    EmptyContent,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
} from "@/components/ui/empty"
import {Button} from "@/components/ui/button"
import Loader from "@/components/loader.tsx"
import {appConfig} from "@/constants"
import {apiClient} from "@/lib/api.ts"
import {useWorkspaceStatus, workspaceStatusQuery} from "@/lib/workspace-status.ts"
import {ApiError, isAlreadyShown} from "@/lib/api-error.ts"
import {useIsAdmin} from "@/lib/use-is-admin.ts"

// How long to wait for Clerk's message before starting the setup from here.
const START_AFTER_MS = 10_000

function Message({media, title, children, action}: {
    media: ReactNode
    title: string
    children?: ReactNode
    action?: ReactNode
}) {
    return (
        <Empty>
            <EmptyHeader>
                <EmptyMedia>{media}</EmptyMedia>
                <EmptyTitle>{title}</EmptyTitle>
                {children && <EmptyDescription>{children}</EmptyDescription>}
            </EmptyHeader>
            {action && <EmptyContent>{action}</EmptyContent>}
        </Empty>
    )
}

const Contact = () => (
    <>Questions? Write to <a href={`mailto:${appConfig.supportEmail}`}>{appConfig.supportEmail}</a>.</>
)

const formatTime = (iso: string) =>
    new Date(iso).toLocaleString(undefined, {weekday: "short", hour: "2-digit", minute: "2-digit"})

/**
 * Full page screen shown in place of the whole organization area until its
 * workspace is ready. Moves on by itself: it keeps asking for the status, and
 * the layout that renders it takes over once the answer is `ready`.
 */
export function WorkspaceStatusScreen() {
    const {getToken, orgId} = useAuth()
    const isAdmin = useIsAdmin()
    const queryClient = useQueryClient()
    const posthog = usePostHog()
    const status = useWorkspaceStatus()
    const state = status.data?.state

    const refresh = () => queryClient.invalidateQueries({queryKey: ["workspace-status", orgId]})

    const start = useMutation({
        mutationFn: async (forOrgId: string) => {
            const res = await apiClient(getToken).api["workspace-status"].start.$post()
            if (!res.ok) throw new ApiError(`Failed to start the setup (${res.status})`, res.status)
            queryClient.setQueryData(workspaceStatusQuery(getToken, forOrgId).queryKey, await res.json())
        },
    })
    const {mutate: startSetup, reset: resetStart} = start

    const retry = useMutation({
        mutationFn: async () => {
            const res = await apiClient(getToken).api["workspace-status"].retry.$post()
            // 409 and 429 mean this screen is out of date, and the refresh below
            // brings the reason. Anything else is a real failure.
            if (!res.ok && res.status !== 409 && res.status !== 429) {
                throw new ApiError(`Failed to try again (${res.status})`, res.status)
            }
            return res.ok
        },
        onSuccess: (accepted) => {
            if (accepted) posthog?.capture("workspace_setup_retried")
        },
        onSettled: refresh,
    })

    // Clerk's message normally creates the workspace within seconds. If it never
    // came, start it once from here.
    useEffect(() => {
        if (state !== "missing" || !orgId) return
        const timer = setTimeout(() => startSetup(orgId), START_AFTER_MS)
        return () => clearTimeout(timer)
    }, [state, orgId, startSetup])

    const content = () => {
        if (status.isError || start.isError) {
            const failure = status.error ?? start.error
            const isUnavailable = isAlreadyShown(failure) && failure.code === "tenant_unavailable"
            return (
                <Message
                    media={<CircleAlertIcon className="size-8 text-muted-foreground"/>}
                    title={isUnavailable ? failure.message : "We could not check your workspace"}
                    action={
                        <Button
                            onClick={() => {
                                const startFailed = start.isError
                                resetStart()
                                if (startFailed && orgId) startSetup(orgId)
                                else void status.refetch()
                            }}
                            disabled={status.isFetching}
                        >
                            {isUnavailable ? "Try again" : "Check again"}
                        </Button>
                    }
                >
                    {!isUnavailable && "Check your internet connection and try again."}
                </Message>
            )
        }

        switch (state) {
            case "failed": {
                const blockedUntil = status.data?.retryAvailableAt
                return (
                    <Message
                        media={<CircleAlertIcon className="size-8 text-destructive"/>}
                        title="Setup did not finish"
                        action={isAdmin && (
                            <>
                                <Button
                                    onClick={() => retry.mutate()}
                                    disabled={retry.isPending || !status.data?.canRetry}
                                >
                                    {retry.isPending ? "Trying again..." : "Try again"}
                                </Button>
                                {blockedUntil && <p>You can try again after {formatTime(blockedUntil)}.</p>}
                                {retry.isError && <p>That did not work. Please try once more.</p>}
                            </>
                        )}
                    >
                        <p>
                            We have been told and are looking into it.
                            {!isAdmin && " Please wait, or ask an admin of your organization to try again."}
                        </p>
                        <p><Contact/></p>
                    </Message>
                )
            }
            case "held":
                return (
                    <Message media={<ClockIcon className="size-8 text-muted-foreground"/>} title="Your organization is being reviewed">
                        <p>We will open your workspace once the review is done.</p>
                        <p><Contact/></p>
                    </Message>
                )
            case "refused":
                return (
                    <Message media={<LockIcon className="size-8 text-muted-foreground"/>} title="Your organization was not approved">
                        <Contact/>
                    </Message>
                )
            case "unavailable":
                return (
                    <Message media={<LockIcon className="size-8 text-muted-foreground"/>} title="This workspace is not available"
                        // A locked workspace is not polled, so this is the way back in after an unlock.
                        action={
                            <Button onClick={() => void status.refetch()} disabled={status.isFetching}>
                                {status.isFetching ? "Checking..." : "Check again"}
                            </Button>
                        }
                    >
                        <Contact/>
                    </Message>
                )
            case "setting_up":
            case "missing":
                return (
                    <Message media={<Loader/>} title="Setting up your workspace">
                        This usually takes less than a minute. You can keep this page open.
                    </Message>
                )
            default:
                return <Loader/>
        }
    }

    return (
        <div className="flex min-h-svh flex-col">
            {/* Always here, so nobody is trapped on an organization that is not ready. */}
            <header className="flex items-center justify-between gap-3 border-b px-6 py-2">
                <OrganizationSwitcher
                    hidePersonal
                    afterSelectOrganizationUrl="/dashboard"
                    afterCreateOrganizationUrl="/dashboard"
                    afterLeaveOrganizationUrl="/onboarding"
                />
                <UserButton/>
            </header>
            <main className="flex flex-1 items-center justify-center p-6" role="status" aria-live="polite">
                {content()}
            </main>
        </div>
    )
}
