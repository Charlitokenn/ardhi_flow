# Verify: Downpayment inside the contract term · spec 0009 · updated 2026-12-28
_Steps derived from spec 0009 acceptance criteria and its Value sourcing table. `/check verify` runs these; `/test` locks the durable ones._

_Run 2026-12-28 on the dev tenant: all passed. The older contract was an 18 month one (it showed 19). The seed scripts ran on a local Postgres, `seed-tenant.ts` through a stand in for Neon's HTTP endpoint._

Before you start, on the dev tenant: one CLIENT contact, one SALES_AGENT contact, and at least five AVAILABLE plots in one project with a price per sqm. Note the row counts of `plot_sale_contracts` and `contract_installments`, and keep a copy of one older DOWNPAYMENT contract's rows.

## UI / manual
- [x] Terms step: no plan or no term → no line under the term field; term 61 → no line → AC-9
- [x] Downpayment, term 12, start 15 Jan 2027 → "12 payments: the downpayment on 15 Jan 2027, then 11 monthly installments"; term 2 → "then 1 monthly installment"; clear the date → the line stays without a date → AC-9
- [x] Flat rate, term 12, start 15 Jan 2027 → "12 monthly installments, the first due 15 Feb 2027"; term 1 → "Cash purchase: one full payment due on 15 Jan 2027" → AC-3, AC-9
- [x] Downpayment, term 1, downpayment percent left empty, press Next → you stay on Terms, and "For a cash purchase, pick Flat rate with a term of 1" shows once → AC-5
- [x] From there, pick Flat rate → the term error clears and the cash purchase line shows → AC-5, AC-9
- [x] Review with three plots whose prices do not divide evenly → one line per plot (label and agreed price), then one schedule; its rows add up to the contract value; the header shows the value and the number of payments → AC-7
- [x] Review with one plot → same layout → AC-7
- [x] The "Financed" tile reads "Over 11 installments" (downpayment, term 12), "Over 1 installment" (downpayment, term 2) and "One payment" (cash purchase) → AC-7
- [x] Save the three plot downpayment contract, then a flat rate term 1 contract → both save and show in the grid → AC-1, AC-3
- [x] Client statement for an older downpayment contract → "Idadi ya Marejesho" is its term plus 1 (13 for 12 months, 19 for 18); for a new 12 month one → 12 → AC-12

## Commands
- [x] `pnpm -F @ardhiflow/web build` and `pnpm -F @ardhiflow/web test` → pass → all
- [x] DB, three plot contract: `select installment_no, min(due_date), max(due_date), sum(amount_due) from contract_installments where contract_id = '<id>' group by 1 order by 1` → numbers 0 to T − 1, one due date per number, and each sum equals the review row → AC-1, AC-7, AC-8
- [x] DB, per plot: `sum(amount_due)` = `allocated_value`, and installment 0 = the agreed percent of the price, rounded half up → AC-2
- [x] A plot at TZS 10,000,000, 20 percent, term 12, from 15 Jan 2027 → 2,000,000, then 10 of 727,272, then 727,280, the last due 15 Dec 2027 → AC-1, AC-2
- [x] Downpayment, term 3, from 31 Jan 2027 → due 31 Jan, 28 Feb, 31 Mar → AC-1
- [x] DB, cash purchase: one row, installment 1, the full price, due on the start date → AC-3
- [x] Flat rate, term 12 → 12 rows numbered 1 to 12, the first due one month after the start → AC-4
- [x] API: POST a DOWNPAYMENT contract with term 1 → 422 with the AC-5 message under `fields.termMonths`, and no new rows → AC-5
- [x] API: DOWNPAYMENT 20 percent on a 10 shilling plot: term 9 is accepted (8 left over 8 installments), term 10 → 422 on `downpaymentPercent` (every plot fails); add a second plot at 1,000,000 → 422 on `plots.0.allocatedValue` instead → AC-6
- [x] DB: the older contract's rows match the copy you kept → AC-10
- [x] Seed an empty test tenant with each seed script → every DOWNPAYMENT contract has `term_months` payments per plot, numbered from 0, and all contracts add up → AC-11

## Value sourcing (one per row of the spec table)
- [x] Terms, number of payments: change the plan, then the term → the line follows each change → Terms step, number of payments
- [x] Terms, downpayment or cash due date: change the start date → the line shows that day, with no shift in another browser time zone (try America/Los_Angeles) → Terms step, due date
- [x] Terms, first flat rate due date: start 31 Jan 2027 → "the first due 28 Feb 2027" → Terms step, first flat rate due date
- [x] Review, plot label and price: a plot with a surveyed number shows "Plot 12 (S-45)", and an edited agreed price shows, not the list price → Review, plot label and agreed price
- [x] Review, schedule rows and payment count: match the DB query above → Review, schedule rows and number of payments
- [x] Review, totals: downpayment + financed = contract value, and match the stored contract → Review, totals
- [x] `term_months` is stored as typed (12, not 11) → POST, `term_months`
- [x] Installment rows are worked out by the server: extra amounts added to the POST body change nothing → POST, installment rows
- [x] Client statement: for a two plot contract, the count is one plot's payments, not both added → Client statement, number of payments
- [x] Seeded contract value = downpayment + monthly amount × monthly count → Seed scripts, contract value

## Acceptance-criteria coverage
- AC-1 covered by the three plot save, the worked example and the 31 January step · AC-2 by the per plot sums and the worked example · AC-3 by the cash purchase steps · AC-4 by the flat rate term 12 step · AC-5 by the blocked Next, plan change and POST steps · AC-6 by the 10 shilling plot step · AC-7 by the review steps · AC-8 by the DB grouping step · AC-9 by the Terms line steps · AC-10 by the older contract step · AC-11 by the seed step · AC-12 by the statement steps
