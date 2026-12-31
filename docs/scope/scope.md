# Scope: ArdhiFlow

ArdhiFlow is a multi tenant SaaS platform for land plot sales and receivables management, built for land sale and
property companies in Tanzania. Each customer organization gets its own isolated tenant database, and staff use it to
manage plot inventory, installment contracts, payments, commissions, expenses, and client communication in one place.

**Build approach:** Tracer Bullet (each feature is proven end to end through the database, API, and UI before the next
one starts; later slices thicken segments of the same working thread rather than building one layer across everything).
**Workflow:** Beta (after `/develop` builds a feature, run `/check verify` against the real app, then `/test` it; no
separate model review by default). `/architect` is the recommended first stop for any feature tagged `needs a decision`,
skippable when you already know the build. Any feature can carry its own tag to do more or less than this default.

These are recommendations to keep the build orderly, not requirements. Skip anything that does not fit: if you already
know how to build a feature, use `/develop` and skip `/architect`. You decide when a feature is `done`.

## At a glance

| #  | Feature                               | Phase      | Status      |
|----|---------------------------------------|------------|-------------|
| 1  | Multi tenant provisioning pipeline    | Foundation | existing    |
| 2  | Auth and tenant scoped API middleware | Foundation | in-progress |
| 3  | App shell and routing                 | Foundation | existing    |
| 4  | Contacts                              | Slice 1    | done        |
| 5  | Projects and Plots                    | Slice 1    | existing    |
| 6  | Sales / Plot Sale Contracts           | Slice 1    | in-progress |
| 7  | Payments and Reconciliation           | Slice 1    | in-progress |
| 8  | Commission tracking                   | Slice 2    | in-progress |
| 9  | Expenses                              | Slice 2    | in-progress |
| 10 | SMS messaging (NextSMS)               | Slice 3    | in-progress |
| 11 | Dashboard and Reports                 | Slice 4    | in-progress |
| 12 | Tenant subscription billing           | Slice 5    | in-progress |
| 13 | Migration fan out for live tenants    | Hardening  | existing    |
| 14 | Provisioning lifecycle completeness   | Hardening  | in-progress |
| 15 | R2 wiring for tenant files            | Hardening  | planned     |
| 16 | Real health checks and observability  | Hardening  | planned     |
| 17 | Encryption key rotation strategy      | Hardening  | in-progress |
| 18 | Installment reminders and collections | Slice 1    | existing    |
| 19 | Cached connection string protection   | Hardening  | in-progress |
| 20 | Rotation for other Worker secrets     | Hardening  | planned     |
| 21 | Bulk set price per sqm                | Slice 1    | planned     |
| 22 | Contract cancellation                 | Slice 1    | planned     |
| 23 | Contract status lifecycle             | Slice 1    | planned     |
| 24 | Statement and letter rate alignment   | Slice 1    | planned     |
| 25 | Commission and contract defaults      | Slice 2    | planned     |
| 26 | Lighter contracts list endpoint       | Hardening  | planned     |
| 27 | Database key on plot active contract  | Hardening  | planned     |
| 28 | Operator admin portal                 | Hardening  | planned     |
| 29 | Unpaid workspace grace and read only  | Slice 5    | planned     |
| 30 | Plan limits and feature access        | Slice 5    | planned     |
| 31 | Billing reminders and PDF invoices    | Slice 5    | planned     |
| 32 | Marketing site prices and trial       | Slice 5    | planned     |
| 33 | Contract level statement and letter   | Slice 1    | planned     |
| 34 | Downpayment inside the contract term  | Slice 1    | done        |

## Foundations

### 1. Multi tenant provisioning pipeline · existing

Clerk `organization.created` webhook to Cloudflare Queue to Neon project creation to schema migration to catalog write,
with an idempotency guard against duplicate Neon projects.
code in `src/worker/queue/provision-tenant.ts`, `src/worker/routes/webhooks/clerk.ts`, `src/worker/lib/tenant-setup.ts`

### 2. Auth and tenant scoped API middleware · in-progress · GA

`clerkAuth()` verifies the Clerk session JWT, then `tenantResolver()` resolves the org to its tenant Neon connection and
attaches a scoped Drizzle client, on every authed route.
The chain works today. Spec 0007 hardens it. **Done when:** a locked tenant loses access within 60 seconds, only admins can
delete records or send campaigns, and every failure gets a clear answer that leaks nothing.
spec: [0007](../specs/0007-api-access-hardening/index.md)
code in `src/worker/middleware/clerk-auth.ts`, `src/worker/middleware/tenant-resolver.ts`

- [x] Design the hardening (spec): [0007](../specs/0007-api-access-hardening/index.md)
- [x] Build it: `/develop auth and tenant scoped API middleware`
    - [x] Clear errors, 60 second tenant cutoff, workspace screen, middleware tests (AC-5 to AC-11, AC-19)
    - [x] Login check, session problem screen, presence and request log (AC-1 to AC-4, AC-10 to AC-12)
    - [x] Admin and author rules, locked down fields, disabled actions (AC-14 to AC-17, AC-19)
    - [x] Rate limit, one front door, log settings, docs (AC-5, AC-6, AC-11, AC-13, AC-18)
    - [x] Hide actions a role does not allow, in place of showing them disabled (AC-15, AC-16)
- [ ] Verify it: `/check verify auth and tenant scoped API middleware` (done 2026-12-27, open again for AC-16)
- [x] Test it: `/test auth and tenant scoped API middleware`
- [x] Review it: `/check review auth and tenant scoped API middleware`
- [x] Document it: `/document changelog`

### 3. App shell and routing · existing

Full TanStack Router file based tree, sidebar shell, mobile slide over, and Clerk themed auth screens.
code in `src/client/routes/`

## Slice 1: Core sales and collections loop

### 4. Contacts · done

Directory of clients, land sellers, agents, auditors, surveyors, and ICT support, with next of kin details. List,
create, edit, view, client statement, confirmation letter, and CSV bulk import are all wired to real data, per the
accepted spec below. Verified and gated 2026-10-27. **Done when:** viewing a contact goes through a working
`view-contact-form.tsx` sheet, a client statement and a confirmation letter can both be generated for a contact, and the
CSV bulk uploader actually creates contacts.

- [x] Design the remaining pieces (spec): [0001](../specs/0001-contacts-completion/index.md)
- [x] Build it: `/develop contacts`
    - [x] Company branding settings: tenant settings table, `GET`/`PUT /api/company-settings`, "Branding" tab on the
      Clerk "Settings" custom page (spec 0001)
    - [x] Contact view sheet fix and the shared contact detail endpoint (spec 0002)
    - [x] Client statement PDF: real branding, sales agent, and download (spec 0003)
    - [x] Confirmation letter PDF: new document, gated on a fully paid contract (spec 0004)
    - [x] CSV bulk import backend and results summary (spec 0005)
- [x] Verify it: `/check verify contacts` (2026-10-27; four edge cases accepted unverified for lack of seed
  fixtures, left unticked in [verify.md](../specs/0001-contacts-completion/verify.md))
- [x] Test it: `/test contacts` (2026-10-27; Vitest 49 passing, `pnpm test`; Playwright bulk import flow 2 passing,
  `pnpm test:e2e` with `E2E_CLERK_USER_ID` set)
  code in `src/client/components/data-grids/contacts-datagrid.tsx`,
  `src/client/components/forms/contacts/view-contact-form.tsx`,
  `src/client/components/forms/contacts/client-statement.tsx`,
  `src/client/components/forms/contacts/confirmation-letter.tsx`,
  `src/client/components/forms/company/branding-settings-form.tsx`, `src/worker/routes/contacts.ts`,
  `src/worker/routes/company-settings.ts`

### 5. Projects and Plots · existing

Land acquisitions tracked as projects, broken into individually sellable plots, with survey and TP status and
availability tracking. List and create are wired to the real API.
code in `src/worker/routes/projects.ts`, `src/worker/routes/plots.ts`

### 6. Sales / Plot Sale Contracts · in-progress · GA

Installment contracts against one or more plots of a project, flat rate or downpayment plans, with a database level one
active contract per plot constraint. The listing grid is wired to real data. Contract creation is built to spec 0005: a
price per sqm on each plot, a four step "New Contract" sheet on the Sales page, and one atomic `POST /contracts` write of
the contract, installments, commission tranches and plot status (migration applied to both live tenants 2026-10-29).
Not yet driven end to end in a browser. No existing plot has a rate yet, so nothing can be sold until rates are set
(feature 21).
**Done when:** a user can open "New Contract", complete the multi step flow, and see the new contract and its
installment schedule in the grid.

- [x] Design the creation flow (spec): [0005](../specs/0005-sales-contract-creation/index.md)
- [x] Build it: `/develop sales contract creation`
    - [x] Price per sqm on plots, default cancellation fee, and plot schema hardening (AC-4)
    - [x] Shared schedule function and the atomic `POST /contracts` with `GET /commission-settings` (AC-6, AC-7, AC-8, AC-9, AC-10, AC-11, AC-12, AC-13, AC-14)
    - [x] Thin New Contract sheet: client, project, plots, terms, save, grid refresh (AC-1, AC-2, AC-3, AC-5)
    - [x] Commission step and review step with schedule preview and error handling (AC-6, AC-7, AC-10, AC-11, AC-13)
- [x] Verify it: `/check verify sales contract creation` (best after feature 34, which changes the schedule and review step)
- [x] Test it: `/test sales contract creation` (2026-12-31; Vitest 633 passing)
- [ ] Review it: `/check review sales contract creation`
- [ ] Document it: `/document changelog`
  code in `src/worker/routes/contracts.ts`, `src/client/components/data-grids/contracts-datagrid.tsx`, `src/client/components/forms/sales/new-contract-sheet.tsx`, `packages/shared-schema/src/types/contracts.ts`

### 7. Payments and Reconciliation · in-progress · needs a decision · GA

Client payments recorded against installments. Transactions listing and a "Record Transaction" action are wired to real
data. Reconciliation is a bare page header only, with a "New Reconciliation" button wired to nothing, and its nav entry
is commented out (unreachable even by clicking around). **Done when:** an account's incoming and outgoing transactions
can be reconciled against its real balance, with the reconciliation state visible per account.

- [ ] Design the reconciliation flow (spec): `/architect payments reconciliation`
  code in `src/client/routes/_authed/_org/finance/transactions.tsx`

### 18. Installment reminders and collections · existing

A staff facing follow up tool for installments, in the sidebar nav under Finance → Reminder.
`InstallmentsReminderDataGrid` lists every installment, real data via `GET /api/installments`, flattened with client,
plot, and project, and lets staff log and edit follow up comments per installment (`contractEvents`,
`eventType: 'FOLLOWUP_COMMENT'`). A "Receivables Calendar" sheet gives a calendar view of the same data. It used to also have a "Message
Broadcast" sheet opening the same compose flow UI tracked under SMS messaging (feature 10); spec 0003 removes that
sheet in favor of the dedicated `/messaging/broadcasts` page, once built. Predates this workflow, so `/develop` and
`/sync` leave the rest of it alone.
code in `src/client/routes/_authed/_org/finance/reminder.tsx`,
`src/client/components/data-grids/installments-reminder-datagrid.tsx`, `src/worker/routes/installments.ts`

### 21. Bulk set price per sqm · from spec 0005

Today a rate can only be typed one plot at a time, and no existing plot has one, so no plot can be sold. Let staff set
one price per sqm on many plots of a project at once from the project's plots grid. **Done when:** staff can select
plots in a project (or all of them), enter one rate, and every selected plot stores it, with the same whole number check
the single plot edit uses.

- [ ] Build it: `/develop bulk set price per sqm`

### 22. Contract cancellation · needs a decision · GA · from spec 0005

`DELETE /api/contracts/:id` is gated with 409 because the old delete hard deleted the contract, cascaded its
installments and payments, and left its plots SOLD. A real cancellation keeps history, applies the cancellation fee,
records any refund, and frees the plots for resale (`contract_plots.cancelled_at` set, the plot's `active_contract_id`
cleared). **Done when:** staff can cancel a contract or drop one plot from it, the fee and refund are recorded, the plots
show AVAILABLE again, and nothing is hard deleted.

- [ ] Design the cancellation flow (spec): `/architect contract cancellation`

### 23. Contract status lifecycle · needs a decision · from spec 0005

Contracts start ACTIVE but nothing moves them to DELINQUENT or COMPLETED yet, and a backdated contract is born with
installments already overdue. **Done when:** a contract's status follows its payments (delinquent past the threshold,
completed when fully paid) and backdated contracts are handled by an explicit rule.

- [ ] Design the status rules (spec): `/architect contract status lifecycle`

### 24. Statement and letter rate alignment · needs a decision · from spec 0005

The client statement and the confirmation letter still derive price per sqm as contract value divided by size, which
drifts from the stored plot rate when a discount was given. **Done when:** both documents show a rate that is decided
and consistent (the stored rate, the effective rate, or both with the discount shown).

Best decided together with feature 33, because a combined document can hold plots with different rates.

- [ ] Decide which rate the documents show (spec): `/architect statement and letter rate alignment`

### 33. Contract level statement and letter · needs a decision

The client statement and the confirmation letter are picked by plot today, so a client who bought several plots under one
contract gets a separate document for each. Make both work per contract: staff pick a contract, and every plot on it shows
together with one combined schedule, one set of payments and one balance. The letter unlocks only when the whole contract
is fully paid (decided 2026-12-28), not when a single plot is. This changes the per plot rules in spec 0001. How prices
show when plots differ is still open (feature 24).
**Done when:** a contract with several plots gives one statement and one letter naming all its plots, installments with
the same number show as one row with the summed amount, totals match the whole contract, the letter stays locked while any
plot still owes money, and a contract with one plot still reads correctly.

- [ ] Design the combined documents (spec): `/architect contract level statement and letter`

### 34. Downpayment inside the contract term · done · GA

Two changes to the New Contract sheet. First, the downpayment counts as one of the payments in the term: 12 months with a
downpayment means the downpayment plus 11 equal installments, 12 payments in all, where today it makes 13. The
installments split what is left after the downpayment is taken from the contract value. Second, the review step shows one
combined schedule for the whole contract instead of one per plot. Decided 2026-12-28: a cash purchase is flat rate with a
term of 1, due on the start date, a downpayment plan needs at least 2 months, and rounding shillings land on the last
installment. This changes AC-5, AC-7, AC-9 and AC-11 in spec 0005. Release it before plot rates are set (feature 21).
**Done when:** a 12 month downpayment contract previews and stores the downpayment plus 11 installments that add up to the
contract value, a cash purchase is one payment due on the start date, other flat rate contracts are unchanged, schedules
already saved are not touched, and a contract with several plots shows one schedule in review whose rows sum all its plots.
spec: [0009](../specs/0009-downpayment-inside-contract-term/index.md)

- [x] Design the schedule change (spec): [0009](../specs/0009-downpayment-inside-contract-term/index.md)
- [x] Build it: `/develop downpayment inside the contract term`
    - [x] Shared schedule rule: downpayment inside the term, cash purchase due date, term check, combined schedule (AC-1, AC-2, AC-3, AC-4, AC-5, AC-6, AC-8, AC-10)
    - [x] Review step: plot price list and one schedule for the whole contract (AC-7, AC-8)
    - [x] Terms step: live payment summary and term check (AC-5, AC-9)
    - [x] Seed scripts and the payment count on the client statement (AC-11, AC-12)
  code in `packages/shared-schema/src/types/contracts.ts`,
  `apps/web/src/client/components/forms/sales/new-contract-sheet.tsx`
- [x] Verify it: `/check verify downpayment inside the contract term`
- [x] Test it: `/test downpayment inside the contract term`
- [x] Review it (fresh model): `/check review downpayment inside the contract term`
- [x] Document it: `/document changelog`

## Slice 2: Commission and expense tracking

### 8. Commission tracking · in-progress · needs a decision

Per contract commission snapshot at sale time, split into payout tranches released as the client actually pays. Schema
(`commission_settings`, `commission_payouts`) and relations are fully built. A real listing page now exists at
`/finance/commissions` (in the sidebar nav under Finance), wired to `GET /api/commissions`, showing each contract's
payout schedule and status. Its "Pay Commission" button opens an empty sheet; recording a payout is still not wired to
anything. **Done when:** an agent or manager can see commission owed and paid per contract, and a payout can be recorded
against a tranche.

- [ ] Design how recording a payout works (spec): `/architect commission tracking`
  code in `src/client/routes/_authed/_org/finance/commissions.tsx`,
  `src/client/components/data-grids/commissions-datagrid.tsx`, `src/worker/routes/commissions.ts`

### 9. Expenses · in-progress · needs a decision

Cash outflows categorized by type (land acquisition, salaries, rent, commissions, and more), attributable to a project
or company wide overhead. Schema and a worker route already exist. No client route or UI exists in the current nav yet.
**Done when:** an expense can be recorded, categorized, and listed against a project or as overhead, from a real page in
the nav.

- [ ] Design the expenses screen (spec): `/architect expenses`
  code in `src/worker/routes/expenses.ts`

### 25. Commission and contract defaults · from spec 0005

The default commission percent, payout months and cancellation fee prefill every new contract but can only be changed in
the database. Add an admin settings tab for them, next to Branding and SMS. **Done when:** an org admin can view and
change the three defaults from the settings dialog, and the New Contract sheet picks up the new values.

- [ ] Build it: `/develop commission and contract defaults`

## Slice 3: Client communication

### 10. SMS messaging (NextSMS) · in-progress

Templated payment reminder, overdue notice, and marketing campaigns with per message delivery tracking. Schema
(`sms_campaigns`, `sms_messages`, `sms_delivery_events`) is fully modeled. Reusable message templates (create, store,
and preview reminder text) are built — schema, API, and UI (spec 0002) — but not yet verified or tested. The old bare
`/messaging` page is gone, replaced by `/messaging/broadcasts` and `/messaging/templates` in the nav; connecting
`/messaging/broadcasts` to a real dashboard (real campaign list, working navigation into the existing compose flow,
and retiring the Reminder page's now-duplicate entry point) is speced as spec 0003. The compose flow itself
(`broadcast-flow.tsx`) still holds only local state — nothing calls a real send endpoint, and no NextSMS API
integration exists. **Done when:** a campaign can be created from a template, sent to a selected contact list through
NextSMS, and its delivery status tracked per message.

- [x] Design message templates (spec): [0002](../specs/0002-message-templates/index.md)
    - [x] Build it: `/develop message-templates`
        - [x] Schema, seeded defaults, and the render/grouping engine (AC-1, AC-2, AC-5, AC-6, AC-8, AC-11)
        - [x] CRUD + preview API, admin gated (AC-1, AC-3, AC-4, AC-10)
        - [x] Template management screen with live preview (AC-1, AC-3, AC-4, AC-7)
        - [x] "Use a template" picker in the compose flow (AC-9)
        - [x] Sample client preview when no client is picked (AC-7, spec build plan step 7)
    - [x] Verify it: `/check verify message-templates`
    - [x] Test it: `/test message-templates`
- [x] Design connecting the broadcast dashboard (spec): [0003](../specs/0003-connect-broadcast-dashboard/index.md)
    - [x] Build it: `/develop connect-broadcast-dashboard`
        - [x] Read-only campaigns endpoint (AC-2, AC-5)
        - [x] Dashboard shows real campaign data (AC-1, AC-2)
        - [x] Dashboard <-> compose flow navigation folded into the route (AC-1, AC-3, AC-4)
        - [x] Reminder page's duplicate entry point removed (AC-4)
        - [x] Quick Actions menu's own duplicate entry point removed too (found during build, not in the original spec — same fix, applied consistently)
    - [x] Verify it: `/check verify connect-broadcast-dashboard`
    - [x] Test it: `/test connect-broadcast-dashboard`
- [x] Design the send flow and NextSMS integration (spec): [0004](../specs/0004-sms-send-flow/index.md)
    - [x] Build it: `/develop sms-send-flow`
        - [x] One message end to end: migrations, encrypted SMS settings page, NextSMS client, test send, delivery webhook (AC-1, AC-2, AC-3, AC-4, AC-15, AC-18)
        - [x] Campaign drafts and audience: batched due items, segments and skip rules, draft CRUD, preview with cost and balance, real compose flow (AC-5, AC-6, AC-7, AC-8, AC-9, AC-10)
        - [x] Background sending: send endpoint, send queue with crash safety and finalise (AC-11, AC-12, AC-13, AC-14)
        - [x] Delivery tracking: campaign detail sheet, cron and per tenant sweep, docs (AC-13, AC-16, AC-17, AC-18)
    - [ ] Verify it: `/check verify sms-send-flow`
    - [ ] Test it: `/test sms-send-flow`

## Slice 4: Reporting

### 11. Dashboard and Reports · in-progress

Dashboard has real layout (KPI tiles, date range picker, data table pattern) but hardcoded placeholder values and
commented out data loading calls. A `dashboard.ts` worker route already exists. Reports is a bare page header only.
**Done when:** dashboard KPI tiles and the reports page show real aggregated numbers from `dashboard.ts`, not
placeholders.

- [ ] Wire the real data: `/develop dashboard and reports`

## Slice 5: Tenant subscription billing

### 12. Tenant subscription billing · in-progress · GA

Give every organization a real ArdhiFlow subscription: a plan, a free trial, a renewal date and invoices. In the first
version the customer pays you by bank or mobile money, outside the app, and you confirm the payment. An org admin sees
it all on a billing page. This feature only records and shows the subscription; features 29 and 30 act on it.
**Done when:** a new organization starts on a trial, an org admin sees their plan, days left and invoices on a Billing
page in the organization settings window, and you can set a plan, issue an invoice and mark it paid, which moves the
renewal date forward.
spec: [0008](../specs/0008-tenant-subscription-billing/index.md)

- [x] Design it (spec): [0008](../specs/0008-tenant-subscription-billing/index.md)
- [ ] Build it: `/develop tenant subscription billing`
    - [ ] Trial for every organization, shown on the Billing page (AC-1 to AC-5, AC-9, AC-14, AC-17)
    - [ ] Pick a plan, get an invoice, and confirm a payment with `billing:admin` (AC-3, AC-5 to AC-7, AC-10 to AC-13,
      AC-17, AC-18, AC-20, AC-25)
    - [ ] Automatic renewals, the rest of the command, and restore (AC-8 to AC-10, AC-13, AC-14, AC-19 to AC-22, AC-26)
    - [ ] "I have paid", the email to you, and support chat (AC-15, AC-16, AC-23, AC-24)
    - [ ] Billing runbook and docs (AC-18, AC-20)
- [ ] Verify it: `/check verify tenant subscription billing`
- [ ] Test it: `/test tenant subscription billing`
- [ ] Review it (fresh model): `/check review tenant subscription billing`
- [ ] Document it: `/document tenant subscription billing`

### 29. Unpaid workspace grace and read only · needs a decision · GA

When a trial or paid period ends without payment, warn the organization for a grace period, then make its workspace read
only. Staff can still see their sales records, but cannot change them. Needs feature 12.
**Done when:** an unpaid organization sees warnings during grace, then the API refuses its changes while every record
stays readable, and confirming the payment restores full access without a manual fix.

To settle in the spec: the length of the grace period, whether SMS sending stops too, and how read only sits beside the
`suspended` status, which blocks a workspace completely (spec 0006).

- [ ] Design it (spec): `/architect unpaid workspace grace and read only`

### 30. Plan limits and feature access · needs a decision · GA

Offer plans in tiers that differ by usage (such as number of staff) and by feature (such as sales CRM and dunning, which
means chasing overdue installments). Needs feature 12.
**Done when:** an organization at its staff limit cannot add more staff, a feature outside its plan is refused by the API
and shown as an upgrade in the app, and moving to a higher plan opens it.

To settle in the spec: which limits and features belong to each plan, what "sales CRM" covers (no feature on this scope
has that name), whether dunning means today's reminders page (feature 18) or something new, and what happens to an
organization already over the limit of a lower plan.

- [ ] Design it (spec): `/architect plan limits and feature access`

### 31. Billing reminders and PDF invoices · needs a decision

Tell org admins about trials that are ending and invoices that are due or overdue, outside the app, and let them download
their invoices and receipts. Needs feature 12.
**Done when:** an org admin gets each reminder once, at the right time, reminders stop once the invoice is paid, and any
invoice or receipt downloads as a correct PDF.

- [ ] Design it (spec): `/architect billing reminders and pdf invoices`

### 32. Marketing site prices and trial · from spec 0008

The marketing site still shows RareBooks plans, features and prices, and trials of 2 and 4 days. Replace them with the
three ArdhiFlow plans and the 30 day trial. Needs your final prices.
**Done when:** the plans, prices and trial length on the marketing site match what the app offers, before billing goes
live.

- [ ] Build it: `/develop marketing site prices and trial`
- [ ] Verify it: `/check verify marketing site prices and trial`
- [ ] Test it: `/test marketing site prices and trial`

## Hardening

### 13. Migration fan out for live tenants · existing

A job that applies a schema change to every already provisioned tenant project, with per org dry run, apply, and schema
version tracking. First live run 2026-10-29 (migration `0009_contract_creation`, both tenants, dry run first).
code in `scripts/migrate-tenants.ts`, `scripts/migrate-tenants-pg.ts`

### 14. Provisioning lifecycle completeness · in-progress · GA

Give every tenant a saved setup status, so a failed setup resumes and tells you, customers see a setup screen, new
organizations are limited, and a deleted organization is locked and kept for 30 days. **Done when:** a setup stopped at
any step finishes on the same Neon project, a burst of new organizations cannot exhaust the Neon project quota, and
deleting an org in Clerk locks its tenant until you remove or restore it.
spec: [0006](../specs/0006-tenant-provisioning-lifecycle/index.md)
code in `src/worker/lib/tenant-lifecycle.ts`, `src/worker/lib/tenant-setup.ts`, `src/worker/routes/workspace-status.ts`, `src/client/components/workspace-status-screen.tsx`, `scripts/tenant-admin.ts`, `docs/runbooks/tenant-lifecycle.md`

- [x] Design the cleanup and abuse protection approach (spec): `/architect provisioning lifecycle completeness`
- [ ] Build it: `/develop provisioning lifecycle completeness`
    - [x] Saved status end to end: catalog migration, claimed setup, setup screen (AC-1, AC-3, AC-7, AC-23)
    - [x] Recovery and alerts: resume, spaced retries, sweep, emails, Try again (AC-2, AC-4 to AC-6, AC-8, AC-9, AC-14, AC-15)
    - [x] Limits and approvals, with the operator command (AC-10 to AC-14)
    - [ ] Deletion: lock, unlock, reminders, purge, restore, runbook (AC-16 to AC-22)
- [ ] Verify it: `/check verify provisioning lifecycle completeness`
- [ ] Test it: `/test provisioning lifecycle completeness`
- [ ] Review it: `/check review provisioning lifecycle completeness`
- [ ] Document it: `/document changelog`

### 15. R2 wiring for tenant files

Wire the already declared `TENANT_FILES` R2 binding into the tenant resolver's context, the same way `tenantDb` is,
scoped to `tenant.r2Prefix`. **Done when:** a route can read and write tenant scoped files through R2 using the same
context pattern as `tenantDb`.

- [ ] Build it: `/develop r2 wiring for tenant files`

### 16. Real health checks and observability · needs a decision

`/api/health` currently returns 200 unconditionally. Add real checks against the catalog DB, KV, and R2, plus structured
logging and error tracking beyond Hono's basic request logger. **Done when:** `/api/health` reflects the real state of
its dependencies, and a provisioning failure is both logged and visible somewhere beyond the `provisioning_events`
table.

- [ ] Design what to check and how to log it (spec): `/architect real health checks and observability`

### 17. Encryption key rotation strategy · in-progress · GA

The keys in `TENANT_CONN_KEYRING` encrypt every tenant's connection string, so losing every copy loses access to all of
them. The script and runbook exist, but the drills are still open. Designed in spec 0003: a versioned keyring, an operator script for scheduled and emergency rotation,
and a runbook. **Done when:** a rotation procedure exists and has been exercised at least once without breaking any
tenant connection.
code in `src/worker/lib/crypto.ts`, `src/worker/lib/resilient-neon.ts`, `src/worker/lib/neon-api.ts`, `src/worker/middleware/tenant-resolver.ts`, `scripts/rotate-keys.ts`, `drizzle/catalog/schema.ts`, `docs/runbooks/encryption-key-rotation.md`

- [x] Design the rotation and backup procedure (spec): [0003](../specs/0003-encryption-key-rotation/index.md)
- [ ] Build it: `/develop encryption key rotation`
    - [x] Keyring crypto module, versioned format, and call site switch (AC-1, AC-2, AC-3, AC-12)
    - [x] Catalog run table, rotation script, and first run on dev data (AC-5, AC-6, AC-7, AC-8, AC-15)
    - [ ] Scheduled rotation drill with a request loop (AC-4, AC-14)
    - [ ] Emergency mode, Neon helpers, resolver retry, and their drills (AC-9, AC-10, AC-11, AC-14)
    - [ ] Runbook, drill log, and leftover cleanup (AC-13, AC-14, AC-15)
- [ ] Verify it: `/check verify encryption key rotation`
- [ ] Test it: `/test encryption key rotation`
- [ ] Review it: `/check review encryption key rotation`
- [ ] Document it: `/document changelog`

### 19. Cached connection string protection · in-progress · from spec 0003

The tenant resolver keeps each tenant's decrypted connection string in KV for 5 minutes, outside the protection that the
key rotation in spec 0003 adds. **Done when:** a decision is recorded on whether to encrypt cache values, shorten the
time to live, or accept the exposure, and any chosen change is built.

Decided in spec 0007: stop storing the connection in KV and keep it only in memory, for 60 seconds. It is built with
feature 2, so there is no separate build here.
spec: [0007](../specs/0007-api-access-hardening/index.md)

- [x] Design the cache protection (spec): [0007](../specs/0007-api-access-hardening/index.md)
- [x] Built and verified with feature 2 (AC-5, AC-6)

### 20. Rotation for other Worker secrets · needs a decision · GA · from spec 0003

`CLERK_SECRET_KEY`, `CLERK_WEBHOOK_SECRET`, `NEON_API_KEY`, and `CATALOG_DATABASE_URL` have no rotation procedure. Spec
0003 covers only the tenant connection encryption key. **Done when:** each secret has a documented rotation procedure
that has been exercised once without breaking sign in, provisioning, or tenant access.

- [ ] Design the rotation procedures (spec): `/architect other secrets rotation`

### 26. Lighter contracts list endpoint · needs a decision · from spec 0005

`GET /api/contracts` loads every installment of every contract into the Sales grid, which grows fast once real sales
exist. **Done when:** the grid loads a paged per contract summary, and full schedules load only when a contract is
opened.

- [ ] Design the list shape and paging (spec): `/architect lighter contracts list endpoint`

### 27. Database key on plot active contract · needs a decision · from spec 0005

`plots.active_contract_id` has no real foreign key: the schema leaves it out on purpose, and no migration adds it.
**Done when:** a recorded decision either adds the constraint (with a check that existing rows satisfy it) or accepts
going without it. (The docs no longer claim the key exists.)

- [ ] Decide on the constraint (spec): `/architect plot active contract foreign key`

### 28. Operator admin portal · needs a decision · from spec 0006

A signed in screen for you, the operator, to see tenants and approve, refuse, retry, lock, restore or remove them,
replacing the local `tenant:admin` command. It reuses the functions in `tenant-lifecycle.ts`. **Done when:** a held
organization can be approved from a phone, and nobody but the operator can open the portal.

- [ ] Design it (spec): `/architect operator admin portal`

## Deferred

Out of scope for v1, kept so the plan stays honest.

- **Client config cleanup**: remove the unused server secret entries (`catalogDbUrl`, `neonApiKey`, `clerkSecretKey`,
  `clerkJwtKey`) from the two client `env` objects. Vite does not expose them today (raised by spec 0003).
- **Staging catalog for drills**: decide whether to keep a separate staging catalog and Worker before the first live
  tenant, since later emergency drills would reset real passwords (raised by spec 0003).

- **Client facing self service portal**: contacts already carry an optional `clerkUserId` for this, but no portal UI
  exists yet.
- **Scheduled and recurring SMS campaigns**: `SCHEDULED` stays unused; needs its own spec for cron pickup and East
  Africa Time (raised by spec 0004).
- **One off "send with template" from the Reminders page**: reuses the spec 0004 pipeline with no campaign (raised by
  spec 0004).
- **Rate limit the NextSMS delivery webhook** alongside the provisioning webhook abuse item in feature 14 (raised by
  spec 0004).
- **SMS or confirmation letter on contract creation**: send the client a message or letter when a sale is saved (raised
  by spec 0005).
- **Online subscription payments and automatic renewal**: customers pay inside the app, by mobile money or card. The
  first version of billing (feature 12) uses payments you confirm by hand.
- **Cancel a subscription in the app**: for now an admin contacts you to stop renewing (left out of feature 12).
- **Mobile apps**: not part of v1.
- **Multi currency support**: not part of v1.
- **Full double entry accounting**: expenses are a cash ledger, not a chart of accounts, for v1.
- **Full test coverage and CI**: `apps/web` has Vitest and Playwright tests for part of the app, but no CI workflow
  beyond a PR labeler, called out as its own hardening
  concern but explicitly out of scope for v1 in `project-overview.md`.

## Legend

**The decision box.** Every feature tagged `needs a decision` carries exactly one sub task ending in `(spec)`. Every
other box is an execution box.

**Feature lifecycle:**

| State                        | Set by                            | The feature shows                                                                                              |
|------------------------------|-----------------------------------|----------------------------------------------------------------------------------------------------------------|
| `planned` · needs a decision | `/scope`                          | one box: `Design it (spec): /architect <feature>`                                                              |
| `in-progress` (designed)     | `/architect` at spec capture      | `Design it` ticked, spec linked, `Build it: /develop <feature>` plus milestones, then the tier's closing boxes |
| `in-progress` (building)     | `/develop`                        | milestone sub boxes tick one by one, code pointer filled                                                       |
| `in-progress` (verified)     | `/check verify`                   | build and milestones ticked, `Verify it` ticked                                                                |
| `done`                       | you, when you decide it is        | the tier's last stage (`Beta` here means after `/test`) is the suggested point to call it done                 |
| `existing`                   | `/scope` at brownfield enrollment | predates this workflow, `/develop` and `/sync` leave it alone                                                  |

- **Next step** = the first unticked box, always a command.
- **needs a decision** = run `/architect` first, otherwise straight to `/develop`. The tag drops once the spec is
  captured.
- **Status**: `planned` to `in-progress` to `done`, plus `existing` (pre workflow) and `dropped` (de scoped, kept for
  history, none yet).
