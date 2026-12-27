// @vitest-environment jsdom
import {describe, expect, it, vi} from "vitest"
import {fireEvent, render, screen} from "@testing-library/react"
import {type ColumnDef, useTable} from "@tanstack/react-table"
import {DropdownMenu, DropdownMenuContent, DropdownMenuTrigger} from "@/components/ui/dropdown-menu"
import {TooltipProvider} from "@/components/ui/tooltip"
import {type DataGridFeatures, dataGridFeatures} from "@/components/reui/data-grid/data-grid.tsx"
import {BlockedButton, GuardedMenuItem} from "./reusable-guarded-action"
import {TableActionBar} from "./reusable-table-action-bar"

const REASON = "Only an admin can do this"

function openMenu(disabledReason: string | null, onSelect: () => void) {
    render(
        <DropdownMenu open>
            <DropdownMenuTrigger>Actions</DropdownMenuTrigger>
            <DropdownMenuContent>
                <GuardedMenuItem disabledReason={disabledReason} icon={null} label="Delete" onSelect={onSelect}/>
            </DropdownMenuContent>
        </DropdownMenu>,
    )
    return screen.getByRole("menuitem")
}

describe("GuardedMenuItem", () => {
    it("runs the action when it is allowed", () => {
        const onSelect = vi.fn()
        fireEvent.click(openMenu(null, onSelect))
        expect(onSelect).toHaveBeenCalledTimes(1)
    })

    it("stays focusable, gives the reason and does nothing when it is not", () => {
        const onSelect = vi.fn()
        const item = openMenu(REASON, onSelect)

        fireEvent.click(item)
        item.focus()

        expect(onSelect).not.toHaveBeenCalled()
        expect(item.getAttribute("aria-disabled")).toBe("true")
        expect(item.textContent).toContain(REASON)
        expect(document.activeElement).toBe(item)
    })
})

it("BlockedButton can be focused and is described by the reason", () => {
    render(<TooltipProvider><BlockedButton reason={REASON} aria-label="Delete plot 4"/></TooltipProvider>)
    const button = screen.getByRole("button", {name: "Delete plot 4"}) as HTMLButtonElement

    expect(button.disabled).toBe(false)
    expect(button.getAttribute("aria-disabled")).toBe("true")
    expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toBe(REASON)
})

describe("bulk delete in TableActionBar", () => {
    const columns: ColumnDef<DataGridFeatures, {id: string}>[] = [{accessorKey: "id"}]
    const rows = [{id: "a"}]

    function Bar({onDelete, reason}: {onDelete: () => void; reason: string | null}) {
        const table = useTable({
            features: dataGridFeatures,
            data: rows,
            columns,
            enableRowSelection: true,
            state: {rowSelection: {0: true}},
        })
        return <TableActionBar table={table} onDelete={onDelete} deleteDisabledReason={reason}/>
    }

    it.each([[null, 1], [REASON, 0]])("with reason %s runs %i times", (reason, times) => {
        const onDelete = vi.fn()
        render(<TooltipProvider><Bar onDelete={onDelete} reason={reason}/></TooltipProvider>)

        const button = screen.getByRole("button", {name: "Delete"})
        fireEvent.click(button)

        expect(onDelete).toHaveBeenCalledTimes(times)
        expect(button.getAttribute("aria-disabled")).toBe(reason ? "true" : null)
    })
})
