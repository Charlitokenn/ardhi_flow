import {type ComponentProps, type ReactNode, useId} from "react"
import {Button} from "@/components/ui/button"
import {DropdownMenuItem} from "@/components/ui/dropdown-menu"
import {Tooltip, TooltipContent, TooltipTrigger} from "@/components/ui/tooltip"
import {cn} from "@/lib/utils"

// Actions someone may see but not use. They stay focusable (`aria-disabled`,
// never `disabled`), so the reason can be reached by keyboard and screen reader.

/** A row menu action. When it is not allowed, the reason is its second line. */
export function GuardedMenuItem({disabledReason, icon, label, onSelect, variant}: {
    disabledReason: string | null
    icon: ReactNode
    label: string
    onSelect: () => void
    variant?: "default" | "destructive"
}) {
    if (!disabledReason) {
        return (
            <DropdownMenuItem variant={variant} onClick={onSelect} className="cursor-pointer">
                {icon} {label}
            </DropdownMenuItem>
        )
    }
    return (
        <DropdownMenuItem aria-disabled onSelect={(event) => event.preventDefault()} className="items-start">
            <span className="mt-0.5 opacity-50">{icon}</span>
            <span className="flex flex-col">
                <span className="opacity-50">{label}</span>
                <span className="text-muted-foreground">{disabledReason}</span>
            </span>
        </DropdownMenuItem>
    )
}

/** An icon button that is not allowed. The reason shows on hover and on focus. */
export function BlockedButton({reason, className, ...props}: {reason: string} & ComponentProps<typeof Button>) {
    const reasonId = useId()
    return (
        <>
            <Tooltip>
                <TooltipTrigger asChild>
                    <Button
                        {...props}
                        type="button"
                        aria-disabled
                        aria-describedby={reasonId}
                        className={cn("cursor-not-allowed opacity-50", className)}
                    />
                </TooltipTrigger>
                <TooltipContent>{reason}</TooltipContent>
            </Tooltip>
            <span id={reasonId} className="sr-only">{reason}</span>
        </>
    )
}
