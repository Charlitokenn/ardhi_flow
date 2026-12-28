# Review, claude/eager-ramanujan-m1sck3, 2026-12-28

**Reviewed by**: a different model from the one that wrote the code
**Scope**: 16 files, one feature on the branch (`git diff f305074 HEAD`)
**Verdict**: Approve with nits

## Summary
The term now counts every payment, including the downpayment. A flat rate term of 1 is due on the start date. Review shows one schedule for the whole contract. I checked the money sums, the due dates and the term edges in the code and found no blockers and no majors. There is one minor point about commission payout months.

## Minor
### 🟡 Payout months stay low after the term gets longer again, `apps/web/src/client/components/forms/sales/new-contract-sheet.tsx:471`
**Problem**: On reaching step 4, the sheet writes the lowered number into the form. It never restores it. This also happens when no agent is picked and the field is hidden.

Failing case. The company default is 3 months. Pick Flat rate, term 1, and press Next to step 4. The hidden value becomes 1. Press Back, change the term to 12, and press Next. Now pick an agent. The field shows 1, not 3.

**Why it matters**: The whole commission can be saved as due in the first month when the user never chose that. The value is visible on review, so the user can catch it. The old code also never restored the value, and spec 0005 AC-6 only asks for lowering. So this is not a new break.

**Suggested fix**: Keep what the user or the company default set. Apply the limit only to the value shown and sent. Or lower it only once an agent is picked. Add a test that shortens the term and then lengthens it.

## Nits
* ⚪ `apps/web/src/client/components/forms/sales/new-contract-sheet.tsx:1151`, the `aria-live` element appears at the same moment as its text, so some screen readers may stay silent the first time. Keep the element mounted and change only its text.
* ⚪ `packages/shared-schema/AGENTS.md:13`, the row for `contracts.ts` names only spec 0005. The schedule rules now live in spec 0009. A `/sync` run can fix this.

## What I checked
* Per plot sums. The base is rounded down and the last installment takes the rest. Each plot adds up to its agreed price. The 1 shilling limit keeps every payment above 0.
* Combined schedule. All plots share the same numbers and dates, so summing by position is safe. It stays empty when the term is refused, with no divide by zero.
* Due dates. Each date is worked out from the start date, so month end clamping does not drift. 31 January gives 28 February, then 31 March.
* Term 1. The body check, the builder and the sheet all refuse a downpayment plan. The sheet also refuses it when other fields are still empty.
* Commission. The last payout month cannot fall after the last payment.
* Readers of the rows. Reminders, message templates, the dashboard, contact grids and the statement count rows or group by number. I found none that depends on the old meaning of `termMonths` for new contracts.
* Old contracts. No saved row is rewritten. The statement counts their real rows.
* Seed scripts. The new count is used for the amounts and the rows, so each contract still adds up. The direct import loads under `tsx`. I did not run the seeds.

## Strengths
* The count rule and the term check each live in one shared function used by the server, the sheet and the seeds.
* The tests assert exact amounts and dates, and one loops over every allowed term up to 60.
* The payout fix is correct for the reported case. Typing 12 no longer passes through 1 and loses the default.

## Test coverage
The full web suite passes (479 passed, 46 skipped). `tsc -b` passes. Lint on the changed web files shows no errors and one warning in `view-contact-form.tsx`, on a hook this change does not touch.

The shared rule, the POST route, the sheet steps and the statement count are covered. The seed scripts have no automated test, which the progress tracker already says. No test covers a term that is shortened and then lengthened. The route tests stub the database, so they do not prove what Postgres enforces, and they say so.
