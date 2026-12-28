// @vitest-environment jsdom
// The payment count on the client statement (spec 0009, AC-12).
import {isValidElement, type ReactElement, type ReactNode} from "react"
import {describe, expect, it, vi} from "vitest"
import {render, screen} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type {ClientContact, DocumentBrandingExtra} from "@ardhiflow/shared-schema"
import {ViewContactForm} from "./view-contact-form.tsx"

// jsdom can't lay out a PDF, so the viewer shows the document's own text, one
// line per text element. The download link needs a worker.
function lines(node: ReactNode): string[] {
    if (Array.isArray(node)) return node.flatMap(lines)
    if (typeof node === "string" || typeof node === "number") return [String(node)]
    if (!isValidElement(node)) return []
    const {type, props} = node as ReactElement<{ children?: ReactNode }>
    if (typeof type === "function") return lines((type as (p: typeof props) => ReactNode)(props))
    return lines(props.children)
}
vi.mock("@react-pdf/renderer", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@react-pdf/renderer")>()),
    PDFViewer: ({children}: { children: ReactNode }) => <ul>{lines(children).map((line, index) => <li key={index}>{line}</li>)}</ul>,
    PDFDownloadLink: () => null,
}))

const installment = (installmentNo: number) => ({
    id: `i-${installmentNo}`, contractId: "ct-1", installmentNo, originalDueDate: "2027-01-15", dueDate: "2027-01-15",
    rescheduledCount: 0, amountDue: "1000", amountPaid: "0", penaltyAmount: "0", waivedAmount: "0", status: "DUE",
    paidAt: null, createdAt: null, updatedAt: null,
})

// Only what the statement reads; the rest of the API's shape is left out.
function client(termMonths: number, installmentNumbers: number[]) {
    return {
        id: "k-1", fullName: "Asha Mdoe", contactType: "CLIENT", mobileNumber: "+255700000001",
        plots: [{
            id: "p-1", plotNumber: "7", surveyedPlotNumber: null, unsurveyedSize: "400", surveyedSize: null,
            project: {id: "pr-1", projectName: "Mbezi"},
            latestContract: {
                id: "ct-1", status: "ACTIVE", startDate: "2027-01-15", termMonths, purchasePlan: "DOWNPAYMENT",
                allocatedValue: "13000", totalContractValue: "13000", downpaymentAmount: "1000", financedAmount: "12000",
                payments: [], installments: installmentNumbers.map(installment), salesAgent: null,
            },
        }],
        contractsAsAgent: [], acquisitions: [], vendorJobs: [],
    } as unknown as ClientContact
}

async function paymentCount(contact: ClientContact) {
    render(<ViewContactForm contact={contact} extra={{companyName: "TAJ Homes", branding: {}} as DocumentBrandingExtra}/>)
    await userEvent.setup().click(screen.getByText("Client Statement"))
    return (await screen.findByText("Idadi ya Marejesho:")).nextElementSibling?.textContent
}

const numbers = (from: number, to: number) => Array.from({length: to - from + 1}, (_, index) => from + index)

describe("number of payments on the client statement (AC-12)", () => {
    it("is 12 for a new 12 month downpayment contract", async () => {
        expect(await paymentCount(client(12, numbers(0, 11)))).toBe("12")
    })

    it("is 13 for an older one, whose term left the downpayment out", async () => {
        expect(await paymentCount(client(12, numbers(0, 12)))).toBe("13")
    })

    it("falls back to the term when there is no schedule", async () => {
        expect(await paymentCount(client(12, []))).toBe("12")
    })
})
