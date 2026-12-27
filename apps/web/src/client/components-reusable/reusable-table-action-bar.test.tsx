// @vitest-environment jsdom
import {describe, expect, it, vi} from "vitest"
import {fireEvent, render, screen} from "@testing-library/react"
import {type ColumnDef, useTable} from "@tanstack/react-table"
import {type DataGridFeatures, dataGridFeatures} from "@/components/reui/data-grid/data-grid.tsx"
import {TableActionBar} from "./reusable-table-action-bar"

const columns: ColumnDef<DataGridFeatures, {id: string}>[] = [{accessorKey: "id"}]
const rows = [{id: "a"}]

function Bar({onDelete}: {onDelete?: () => void}) {
    const table = useTable({
        features: dataGridFeatures,
        data: rows,
        columns,
        enableRowSelection: true,
        state: {rowSelection: {0: true}},
    })
    return <TableActionBar table={table} onExport={() => undefined} onDelete={onDelete}/>
}

describe("TableActionBar", () => {
    it("deletes when it is given a way to", () => {
        const onDelete = vi.fn()
        render(<Bar onDelete={onDelete}/>)
        fireEvent.click(screen.getByRole("button", {name: "Delete"}))
        expect(onDelete).toHaveBeenCalledTimes(1)
    })

    it("leaves Delete out otherwise, and keeps Export", () => {
        render(<Bar/>)
        expect(screen.queryByRole("button", {name: "Delete"})).not.toBeInTheDocument()
        expect(screen.getByRole("button", {name: "Export CSV"})).toBeInTheDocument()
    })
})
