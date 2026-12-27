# Feature coverage review, 27 December 2026

This checks all 27 features in [the scope](../scope/scope.md) against the code. It records gaps, not decisions, so it is not a spec. Each decision still needs its own `/architect` run with you.

**How it was checked:** by reading the Worker routes, queues, schema, scripts, specs and the main screens. Typecheck passes and all 155 unit tests pass. Nothing was run in a browser or against a live tenant, and the larger forms and grids were searched, not read line by line. Paths below are relative to `apps/web/` unless they start with `docs/`.

## The main finding

**The money loop is open.** You can sell a plot, but the app cannot take payment for it.

1. "Record Transaction" opens an empty sheet. The page passes no form to it (`src/client/routes/_authed/_org/finance/transactions.tsx`), and no client code calls the create payment endpoint.
2. If a payment is sent to the API directly, it is saved but no installment changes (`src/worker/routes/payments.ts`). Nothing in the Worker ever writes `amountPaid`, an installment `status`, or a payment allocation.
3. Everything that reads installments is therefore wrong for a client who has paid: balances, the statement, the fully paid confirmation letter, the Reminder page, and SMS reminders.

The SMS part reaches clients. A past due campaign picks every installment not marked `PAID` (`src/worker/lib/message-templates.ts`), so it would chase people who have already paid. **Hold off on real reminder campaigns until payments update installments.**

Features 7, 8, 11, 18, 22 and 23 all depend on this, so it is the first decision to make.

## Problems in features that are already built

Ordered by harm. "Fix" means the answer is clear. "Decide" means it needs your input.

| # | Problem | Where | Next |
|---|---|---|---|
| A | Payments never reach installments, and staff cannot record one | `routes/payments.ts`, Transactions page | Decide |
| B | Any member can permanently delete a payment or expense from the Transactions grid. No reason, no trace | `routes/payments.ts`, `routes/expenses.ts` | Decide (reversal, roles) |
| C | Payment and expense amounts have no number check, so negative or non sensible values reach the database. `createdBy` is taken from the request, so it can be forged. The payment's client is not checked against the contract's client | same | Fix with A |
| D | A sold plot, a project with sales, or a client with a live contract can be deleted. A deleted client also silently drops out of SMS reminders | `routes/plots.ts`, `projects.ts`, `contacts.ts` | Fix: refuse with 409 |
| E | `PATCH /contracts/:id` lets any member change the total, client, commission and `createdBy` without touching plots, installments or tranches. No screen uses it | `routes/contracts.ts` | Fix: restrict or remove |
| F | A sold plot can be moved to another project, and plot, project, contact and account edits accept `isDeleted` | the PATCH routes | Fix |
| G | If provisioning fails after the Neon project is created, the retry sees that project, logs a conflict and stops. The customer stays locked out until someone repairs it by hand | `queue/provision-tenant.ts` | Decide |
| H | The manual repair script names projects `tenant-<name>` but the queue uses `tenant-<orgId>`. Its duplicate check misses the stuck project and creates a second one | `scripts/provision-tenant.ts` | Fix |
| I | When a tenant row already exists, provisioning saves the new connection string but keeps the old `neonProjectId`. Emergency key rotation works from that id | queue and script | Fix |
| J | A new customer lands on the dashboard before their database is ready. No screen explains the wait or a failure | `routes/_authed/onboarding.tsx` | Decide with G |

## Feature by feature

### Foundations

| Feature | Covered | Not covered |
|---|---|---|
| 1. Provisioning | Signature check, queue, retry, encrypted storage, atomic migrations | G, H, I, J. The dead letter queue has no consumer, so nobody is told. The `pending`, `provisioning` and `failed` statuses are never written |
| 2. Auth and tenant scoping | Solid tenant isolation. One way to open a tenant database | Only settings and templates check for admin, so every other write is open to all members. A suspended tenant keeps access for up to 5 minutes |
| 3. App shell | Routing, sign in and organization gates | Quick Actions "Add Sales Contract" and "Add Transaction" show placeholder text, though the real contract sheet exists. Sign in does not return you to the page you wanted |

### Slice 1

| Feature | Covered | Not covered |
|---|---|---|
| 4. Contacts | Matches its spec. Best tested area | D. Single create accepts a blank name and does not flag a duplicate mobile, though bulk import does. On a contract with several plots, a statement lists payments for the whole contract beside one plot's schedule |
| 5. Projects and Plots | List, create, edit, bulk import | D and F. No unique plot number within a project. No tests |
| 6. Contracts | Strong create flow: atomic, safe to retry, guards against selling twice | E. All 51 checks in its `verify.md` are open. No contract tests. Edit says "coming soon", and Delete is offered but always refused |
| 7. Payments | List only | A, B, C. The scope decision covers reconciliation only. Recording a payment, splitting it over installments, overpayment, reversal and receipts are not in any spec |
| 18. Reminders | Follow up comments, calendar | Wrong for paying clients until A is done. Any member can edit or delete another person's comment |
| 21. Bulk price | Not built | Blocks selling existing plots |
| 22. Cancellation | Delete safely refused, columns exist | Not designed. Must also settle unpaid installments and unpaid commission |
| 23. Status lifecycle | Columns exist | Nothing sets `DELINQUENT` or `COMPLETED`. Depends on A |
| 24. Statement rate | Not decided | Small decision |

### Slices 2 to 5

| Feature | Covered | Not covered |
|---|---|---|
| 8. Commissions | Tranches created at sale, listing page | "Pay Commission" opens an empty sheet. Release depends on client payments, so on A |
| 9. Expenses | List, create and delete API, shown in Transactions | No form. B and C |
| 25. Defaults | Read endpoint | No settings tab |
| 10. SMS | Strongest design: no double sends, delivery sweep, cost check, encrypted tokens | 28 checks open, and no real `DELIVERED` report seen yet. No tests for the send, sweep or webhook code. "Today" is UTC, so from midnight to 3am in Tanzania reminders use yesterday. Two campaigns started at the same instant could both pass the "one at a time" check. Any member can spend the SMS balance |
| 11. Dashboard and Reports | An endpoint exists | The page shows "12%" four times and sample rows, and never calls it. The endpoint counts cancelled contracts as owed, ignores money paid out, and misses part paid overdue installments. Fix those before wiring it in |
| 12. Subscription billing | Only a config file of sample plans | The scope says the billing components exist. They were deleted on 30 August 2026 (`df39249`) |

### Hardening

| Feature | State | Not covered |
|---|---|---|
| 13. Migration fan out | Works, run live once | The Worker reads every SQL file but the script reads the journal, so a file missing from the journal reaches only new tenants. Nothing checks for that |
| 14. Provisioning lifecycle | Not built | Widen it to include G and J. Renames are ignored too |
| 15. R2 files | Not built | Binding name in `wrangler.jsonc` does not match `types.ts` |
| 16. Health and observability | Always answers OK | Failures reach logs only, so nobody is alerted |
| 17. Key rotation | Script and runbook built, including SMS tokens | No drill recorded. All 32 checks open |
| 19, 20. Cache, other secrets | Not decided | As described in the scope |
| 26. Lighter contracts list | Not built | Contacts, plots, payments, installments and commissions also load everything. One paging decision should cover them all |
| 27. Plot contract key | Not decided | Best settled alongside 22 |

## Missing from the scope altogether

1. **Roles and permissions.** Who may delete, take payments, cancel, or send SMS.
2. **Bank and wallet accounts.** The API exists but no screen does. Payments and reconciliation need it.
3. **Land purchases and vendor jobs.** Contacts show tabs for both, but no endpoint creates either, so they stay empty for real customers.
4. **Rescheduling, penalties and waivers.** The columns are read and shown. Nothing sets them.
5. **Audit trail.** Contract creation is recorded. Payments, expenses, deletes and edits are not.
6. **Tenant backup, restore and data export.** No tenant data procedure is documented.

## Suggested order

1. `/architect payments recording and allocation` (A, B, C, accounts). Do this before feature 7's reconciliation.
2. `/develop` the clear fixes: D, E, F, H, I, and the reminder date.
3. `/architect roles and permissions`.
4. `/develop bulk set price per sqm`, then `/check verify sales contract creation`.
5. `/architect contract status lifecycle`, then `/architect contract cancellation` (with 27).
6. `/architect provisioning lifecycle completeness`, widened to G and J.
7. Commissions, expenses, then the dashboard, once the numbers can be trusted.
