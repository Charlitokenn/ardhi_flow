import {useClerk} from "@clerk/react"
import {CircleAlertIcon} from "lucide-react"
import {
    Empty,
    EmptyContent,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
} from "@/components/ui/empty"
import {Button} from "@/components/ui/button"

/**
 * Full page screen shown in place of the app when the API keeps refusing the
 * session although Clerk says the person is signed in (spec 0007, AC-4).
 * Sending them to /sign-in would only bring them straight back.
 */
export function SessionProblemScreen() {
    const {signOut} = useClerk()

    return (
        <main className="flex min-h-svh items-center justify-center p-6" role="alert">
            <Empty>
                <EmptyHeader>
                    <EmptyMedia><CircleAlertIcon className="size-8 text-muted-foreground"/></EmptyMedia>
                    <EmptyTitle>We could not confirm your sign in</EmptyTitle>
                    <EmptyDescription>
                        Try again first. If it keeps happening, sign out and sign in again.
                    </EmptyDescription>
                </EmptyHeader>
                <EmptyContent className="flex-row justify-center">
                    <Button onClick={() => window.location.reload()}>Try again</Button>
                    <Button variant="outline" onClick={() => void signOut({redirectUrl: "/sign-in"})}>Sign out</Button>
                </EmptyContent>
            </Empty>
        </main>
    )
}
