# 0009. Count the downpayment inside the contract term

**Date**: 2026-12-28
**Status**: In Progress

## Summary

A 12 month downpayment contract will mean 12 payments: the downpayment, then 11 monthly installments. Today it makes 13. A cash purchase (flat rate with a term of 1) becomes one full payment due on the start date instead of a month later. The review step shows one schedule for the whole contract, with a short list of plot prices above it. Only new contracts change, and the database does not.

## Requirements

This spec replaces the parts of [spec 0005](../0005-sales-contract-creation/index.md) that disagree with it: the cash sale and term wording in its AC-5, the review layout in its AC-7, the schedule rules in its AC-9, the "financed amount at least the term" limit in its AC-9 and AC-11, the installment lines under its *Schedule and commission rules*, the installment counts in its test scenarios, and the per plot schedule in its review step. Everything else in 0005 stands, including its commission rules.

**User stories**:
- As a sales staff member, I want the term I type to equal the number of payments the client makes, so that the contract matches what we agreed.
- As a sales staff member, I want to record a cash purchase as one payment due at signing.
- As a sales staff member, I want one schedule for the whole contract in review, so that I can read it to a client who buys several plots.

**Acceptance criteria**:
- **AC-1**: A DOWNPAYMENT contract with term T (2 to 60) has T payments per plot: installment 0 (the downpayment) due on the start date, then installments 1 to T − 1. Installment n is due n months after the start date, on the same day of the month, clamped to the month's last day. Example: term 12 from 15 January gives the downpayment on 15 January and 11 installments from 15 February to 15 December.
- **AC-2**: The downpayment is exactly the agreed percent of each plot's price, rounded half up. The rest is split evenly in whole shillings over the T − 1 installments, and the last installment takes the remainder. For each plot, all payments add up to its agreed price. Example: TZS 10,000,000 at 20 percent over 12 months is 2,000,000, then 10 payments of 727,272, then 727,280.
- **AC-3**: A FLAT_RATE contract with a term of 1 is a cash purchase: one payment, installment 1, for the full price, due on the start date.
- **AC-4**: A FLAT_RATE contract with a term of 2 or more is unchanged: installments 1 to T, the first due one month after the start date.
- **AC-5**: A DOWNPAYMENT plan with a term of 1 is refused. The term field shows "For a cash purchase, pick Flat rate with a term of 1", and the server answers 422 with the same message under `fields.termMonths` and stores nothing.
- **AC-6**: No payment may be under 1 shilling. For each plot the downpayment must be at least 1, and the amount left must be at least the number of monthly installments (T − 1 for DOWNPAYMENT, T for FLAT_RATE). Errors sit on the same fields as in spec 0005, AC-11.
- **AC-7**: The review step shows one line per plot (label and agreed price), then one schedule for the whole contract. Each row is one installment number with its due date and the sum of that installment across all plots. The rows add up to the contract value. A contract with one plot uses the same layout.
- **AC-8**: The schedule is still stored per plot. For every installment number, the stored rows of all plots add up to the row shown in review, with the same due date.
- **AC-9**: The Terms step shows a live line under the term field that says how many payments the term makes. It follows the plan, term and start date as they change (wording under *Terms step summary*).
- **AC-10**: Contracts already saved are not changed: no row in `plot_sale_contracts` or `contract_installments` is rewritten.
- **AC-11**: Both seed scripts build downpayment contracts by the same rule (T payments, the downpayment included), and every seeded contract still adds up exactly.
- **AC-12**: On the client statement, "Idadi ya Marejesho" (number of payments) is the number of payments in that plot's schedule, the downpayment included. An older 12 month downpayment contract shows 13, and a new one shows 12.

## Decision

**Chosen option**: Option 1: Change the rule in the shared schedule function.

Change `buildContractPlan` so the downpayment uses one of the term's payments, and have it return the combined schedule the review step shows. The server and the sheet both use this function already, so preview and storage change together.

**Implementation skills**: none installed apply.

## Rationale

Reasoning and options: see [rationale.md](rationale.md).

## Feature design

**Data model sketch**: no schema change and no migration.

| Column | Meaning for new contracts |
|---|---|
| `plot_sale_contracts.term_months` | Total number of payments, the downpayment included. For older DOWNPAYMENT contracts it left the downpayment out. |
| `contract_installments.installment_no` | 0 is the downpayment (DOWNPAYMENT only). A cash purchase uses 1. |
| `contract_installments.due_date`, `original_due_date` | As in AC-1, AC-3 and AC-4 |

Update the comment on `termMonths` in `drizzle/tenant/schema.ts`, which says the downpayment is excluded. A comment change produces no migration.

**Schedule rules** (in `packages/shared-schema/src/types/contracts.ts`, still pure, whole TZS):

- New exported helper `monthlyInstallmentCount(purchasePlan, termMonths)`: `termMonths − 1` for DOWNPAYMENT, else `termMonths`. The builder and the sheet both use it, so the rule lives in one place.
- Per plot: `down` as today, `financed = price − down`, `count = monthlyInstallmentCount(...)`, `base = floor(financed / count)`. Installments 1 to `count − 1` are `base`, and the last is `financed − base × (count − 1)`.
- Due date of installment n: `addMonthsClamped(startDate, n)`, except FLAT_RATE with term 1, which is due on `startDate`.
- DOWNPAYMENT with term 1: `createContractBodySchema` adds the AC-5 message at `termMonths`. `buildContractPlan` also returns it as an issue at `termMonths`, reports no other schedule issue, and never divides by zero. Both use one exported check, `termPlanIssue(purchasePlan, termMonths)`, which returns the message or null.
- The sheet's error check (the function that returns `{errors, plan}`) also runs `termPlanIssue` itself, whether or not the body parses. Zod skips the cross field checks when any field is empty or not a number, so without this an empty field elsewhere would let Next pass with a term of 1.
- The "under 1 shilling" message says "over N installments", with N = `count`, and "1 installment" in the singular.
- `ContractPlan` gains `schedule: PlannedInstallment[]`: one entry per installment number, in order, with the shared due date and the summed amount.

The term range stays 1 to 60. Commission rules do not change: payout months still go from 1 to the term, so a cash purchase has one tranche.

**API surface**:

| Endpoint | Method | Key inputs | Key outputs | Auth | Key errors |
|---|---|---|---|---|---|
| `/api/contracts` | POST | unchanged | unchanged | existing chain, any org member | new 422 `fields.termMonths` for DOWNPAYMENT with term 1; the rest unchanged |

The route needs no new logic. It already stores `plan.plots[].installments` and returns plan issues as 422 fields.

**Terms step summary** (AC-9). It shows only when a plan is picked and the term is a whole number from 1 to 60. If `isIsoDate(startDate)` is false, use the line without a date. A real date outside the allowed window still shows, because the date field carries its own error.

| Plan and term | Line | Without a date |
|---|---|---|
| DOWNPAYMENT, T of 2 or more | "12 payments: the downpayment on 15 Jan 2027, then 11 monthly installments" | "12 payments: the downpayment, then 11 monthly installments" |
| DOWNPAYMENT, 1 | the AC-5 message, in place of the summary | same |
| FLAT_RATE, T of 2 or more | "12 monthly installments, the first due 15 Feb 2027" | "12 monthly installments" |
| FLAT_RATE, 1 | "Cash purchase: one full payment due on 15 Jan 2027" | "Cash purchase: one full payment" |

Use the singular for one installment ("then 1 monthly installment"). When the term field has a validation error, show the error only, so the same message never appears twice.

**Other sheet changes** (`new-contract-sheet.tsx`):
- Plan card text. Flat rate: "The full price split into equal monthly installments. A cash purchase is flat rate with a term of 1, due on the start date." Downpayment: "A share of the price due on the start date, counted as the first payment. The rest is split over the remaining months."
- Changing the plan clears any error on the term field, because the AC-5 error depends on both.
- The "Financed" tile reads "Over 11 installments" (N = `monthlyInstallmentCount`), "Over 1 installment" when N is 1, or "One payment" for a cash purchase.
- Review: a compact plot list, then one bordered schedule table built from `plan.schedule`, keeping the "Downpayment" badge for installment 0. The header shows the contract value and the number of payments. Remove the per plot tables.

**Client statement** (`view-contact-form.tsx`, AC-12): `duration` becomes `contract.installments.length`, which already holds only that plot's rows. Keep `termMonths` only when there are no rows.

**Seed scripts** (AC-11): only the count of monthly installments changes. With `count` = term − 1 for DOWNPAYMENT, else term: `financedAmount = monthlyAmt × count`, and the monthly rows run from 1 to `count`. The round demo amounts and the derived downpayment percent stay as they are, so AC-2's rounding does not apply there. Demo tenants already seeded are not touched.

**Value sourcing**:

| Action | Value produced / displayed | Source |
|---|---|---|
| Terms step | number of payments and installments | `termMonths` and `purchasePlan` from the form, through `monthlyInstallmentCount` |
| Terms step | downpayment or cash due date | `startDate` from the form |
| Terms step | first flat rate due date | `addMonthsClamped(startDate, 1)` |
| Review | plot label and agreed price | `plotLabel(plot)` and `plan.plots[].allocatedValue` |
| Review | schedule rows | `plan.schedule` |
| Review | contract value, downpayment, financed | existing `ContractPlan` totals |
| Review | number of payments | `plan.schedule.length` |
| POST | `term_months` | `termMonths` from the body, as typed |
| POST | installment rows | `plan.plots[].installments`, recomputed on the server |
| Client statement | number of payments | `contract.installments.length` for that plot, else `termMonths` |
| Seed scripts | contract value | `downpaymentAmount + monthlyAmt × count`, with `count` = term − 1 for DOWNPAYMENT, else term |

**Key invariants**:
- For a new contract, the number of payments per plot equals `term_months`, on either plan.
- Per plot, the installments add up to `allocated_value`. Across the contract, `plan.schedule` adds up to `total_contract_value`, and `downpayment_amount + financed_amount = total_contract_value`.
- All plots on a new contract share the same installment numbers and due dates, which is what makes the combined schedule valid.
- Code that needs the real number of payments counts installment rows. It never works it out from `term_months`, because older contracts used the other meaning and nothing marks them.

**Security model**: unchanged from spec 0005. The server still recomputes everything and trusts only the agreed prices and terms.

**Critical test scenarios**:
- DOWNPAYMENT, 20 percent of 10,000,000, term 12, from 15 January 2027: 12 payments with the exact amounts and dates in the examples, verifies **AC-1**, **AC-2**.
- DOWNPAYMENT, term 2: the downpayment plus one installment holding all the rest, verifies **AC-1**, **AC-2**.
- DOWNPAYMENT, term 3, from 31 January 2027: due 31 January, 28 February, 31 March, verifies **AC-1**.
- FLAT_RATE, term 1: one payment for the full price on the start date. FLAT_RATE, term 12: same result as before this change, verifies **AC-3**, **AC-4**.
- DOWNPAYMENT, term 1: the sheet blocks Next, and a direct POST gets 422 with no rows stored, verifies **AC-5**.
- DOWNPAYMENT where the amount left on a plot equals T − 1 passes, and one shilling less fails, verifies **AC-6**.
- Three plots with prices that do not divide evenly: each combined row equals the sum of the stored rows for that number, and the rows add up to the contract value, verifies **AC-7**, **AC-8**.
- Change the plan, term and start date: the summary line follows, and changing the plan clears the term error, verifies **AC-5**, **AC-9**.
- Another field is empty while the plan is DOWNPAYMENT with term 1: Next is still blocked on the Terms step, verifies **AC-5**.
- A statement for an older contract (term 12, rows 0 to 12) shows 13, and one for a new contract shows 12, verifies **AC-12**.
- Seed an empty test tenant: each downpayment contract has T payments per plot and adds up, verifies **AC-11**.

## Build plan

Tracer Bullet (the project default): get the new rule working from the sheet to the database first, then improve the screens around it.

1. Change the shared rule: add `monthlyInstallmentCount` and `termPlanIssue`, the new split and due dates, the term 1 check in the body schema and the builder, the reworded limit message, and `schedule` on `ContractPlan`. Correct the `termMonths` comment in the tenant schema, and point the comment at the top of `contracts.ts` to this spec. Satisfies **AC-1**, **AC-2**, **AC-3**, **AC-4**, **AC-5**, **AC-6**, **AC-8**, **AC-10**
2. Review step: the plot list, the single combined schedule, and the corrected "Financed" tile. Save a contract with several plots and compare it with the stored rows. Satisfies **AC-7**, **AC-8**
3. Terms step: the live summary line, the new plan card text, clearing the term error when the plan changes, and the separate term check. Satisfies **AC-5**, **AC-9**
4. Update `seed-tenant.ts` and `seed-tenant-pg.ts` in the same way. Try importing `monthlyInstallmentCount` straight from `packages/shared-schema/src/types/contracts.ts`, since the known loading problem is with the package's index file. If that fails, write the count in the script with a comment pointing to this spec. Satisfies **AC-11**
5. Client statement: show the real number of payments. Satisfies **AC-12**
6. Update `context/progress-tracker.md`, `context/ui-registry.md` and the steps in `docs/specs/0005-sales-contract-creation/verify.md` that describe the old schedule or the per plot review, so the screens and checks match **AC-1**, **AC-3** and **AC-7**

## Consequences

**Positive**:
- The term means one thing, the number of payments, on both plans.
- The last commission month can no longer fall after the last payment on a downpayment contract.
- The statement shows the true number of payments on old and new contracts.

**Negative / tradeoffs**:
- `term_months` means something different on older downpayment contracts, and no column marks which is which.
- A downpayment contract's installments are higher than before for the same term, because the same amount is split over one fewer month.
- A downpayment contract's last payment falls T − 1 months after the start date, not T.
- Review no longer shows each plot's own monthly amounts, only its price.
- A sheet left open from before the release would preview the old schedule while the server saves the new one. This is accepted, because the scope records that no plot has a rate yet, so nothing can be sold.
- The seed scripts may hold a second copy of the count rule, if the direct import does not load.

**Neutral**:
- No migration, no new route, and undoing the code change is enough to go back. Contracts saved in between keep their schedule.

## Follow-up

- [ ] Release this before plot rates are set (feature 21). If rates come first, revisit the old open sheet decision.
- [ ] Payments do not update installments today, so a cash purchase shows as overdue the day after signing even when the money was recorded. Downpayments already have this problem. It belongs with feature 7.
- [ ] `PATCH /api/contracts/:id` lets an admin change the term, plan, start date and amounts without rebuilding the schedule, which can break the invariants above. Decide in feature 23 whether to remove those fields.
- [ ] Feature 33 (contract level statement and letter) can group rows by installment number too, but must handle plots whose due dates were rescheduled separately.
