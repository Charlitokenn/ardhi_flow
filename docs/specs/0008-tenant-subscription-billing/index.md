# 0008. Tenant subscription billing with payments confirmed by hand

**Date**: 2026-12-28
**Status**: Proposed

## Summary

Every organization gets an ArdhiFlow subscription: a 30 day trial, then one of three plans paid by the month or by the year. The app makes the invoices itself, the customer pays you by bank or mobile money, and you confirm the payment with a command on your computer. Org admins see all of it on a Billing page inside the organization settings window. This feature only records and shows the subscription. It never blocks anyone: features 29 and 30 do that later.

## Requirements

**User stories**:
- As an org admin, I want to see my plan, the days I have left and my invoices, so that I know what I owe and when.
- As an org admin, I want to pick a plan and get payment details at once, so that I can pay without waiting for a reply.
- As an org admin, I want to say that I have paid and send proof, so that my payment is confirmed quickly.
- As the operator (you), I want renewal invoices to make themselves and payments to need one command, so that no customer is forgotten.
- As a staff member, I want to open a chat from anywhere in the app, so that I can get help.

**Acceptance criteria**:

*Trial*
- **AC-1**: When a new organization's workspace becomes ready, it gets a 30 day trial that starts that day. Days spent held or failing setup do not count. If that step fails, the next sweep (the job that runs every 30 minutes) does it.
- **AC-2**: When billing goes live, every organization with a ready workspace gets a fresh 30 day trial. An organization never gets a second trial.

*Billing page*
- **AC-3**: An org admin finds a Billing page above Settings in the organization settings window. It shows the plan or trial, the days left, the end date, any plan change that is waiting, how to pay, and all invoices, newest first.
- **AC-4**: A member who is not an admin never sees the page, and every billing address answers 403 `admin_only`. An admin can only ever reach the billing records of their own organization.

*Plans and invoices*
- **AC-5**: There are three plans: Starter, Growth and Business. You set one monthly price per plan, and yearly is always 10 times that. A plan with no price cannot be picked or invoiced, except by a customer who has an agreed price for it.
- **AC-6**: During or after a trial, an admin picks a plan and period and at once gets one open invoice with the amount, due date and payment details. Pressing twice makes one invoice. If the price changed since the page loaded, nothing is made and the new price is shown.
- **AC-7**: Picking something else before paying cancels the open invoice, which stays in the list, and makes a new one. This is refused while a payment is being checked.
- **AC-8**: For an organization on a paid plan, the app makes the renewal invoice by itself, 30 days before the end for a yearly invoice and 14 days before for a monthly one. It uses the plan and period the admin picked last. Only organizations with a ready workspace are billed.
- **AC-9**: An invoice is due on the day the current period ends, but never sooner than 7 days after it was made. An invoice that replaces another keeps the earlier one's due date, so changing plans never buys more time.
- **AC-10**: An organization has at most one open invoice. When a paid period ends unpaid, the page says payment is due, then overdue once the due date has passed. No more invoices are made until that one is paid or cancelled.
- **AC-11**: Invoice numbers look like `AF-2027-0001`, run in one series across all customers, restart each year, and have no gaps or repeats. An issued invoice keeps its customer name, plan, period and amounts, whatever changes later.
- **AC-12**: Each invoice stores a VAT rate and VAT amount, both 0 today. Nothing about VAT is shown while the rate is 0.
- **AC-13**: A plan change on a paid plan takes effect at the next renewal, with no refunds or part charges. If the renewal invoice already exists, AC-7 applies to it.
- **AC-14**: A price agreed with one customer applies to one plan, for both periods, and replaces the normal price on their later invoices for that plan.

*Paying*
- **AC-15**: When an admin presses "I have paid", the invoice shows "Payment being checked" and you get an email with the exact confirm command. Pressing again changes nothing and sends no second email. A failed email is sent again by the sweep.
- **AC-16**: After that press the chat opens with the organization, invoice number, plan and amount attached. If the chat has not loaded within 8 seconds, the page asks the admin to send proof to `support@ardhiflow.cc` with the invoice number. The payment is marked either way. While it is being checked, the invoice keeps a "Send proof" button that opens the chat again, with the support email beside it.
- **AC-17**: Confirming a payment moves the end date by one period, counted from the old end date. Two late payments start on the day the money arrived instead: a first payment after the trial ended, and the first payment of a customer who comes back after you stopped their renewal.
- **AC-18**: Only the operator command can mark an invoice paid, set a price, or move an end date. No web address can do it, and a test proves this.
- **AC-19**: Undoing the latest payment puts the invoice back to open and restores the end date, plan and period it had before. Undo is refused when the end date or plan has moved since. A plan change the admin picked afterwards is kept.

*Operator command*
- **AC-20**: `billing:admin` can list what needs you, set prices, set a plan, make an invoice now, confirm or undo a payment, clear a payment mark, cancel an invoice, set or clear an agreed price, extend an end date, and stop or resume renewal. Each change is saved in the history with who did it.
- **AC-21**: When renewal is stopped, no new invoice is made, and the page says the plan ends on that date. Resuming after that date lets the customer come back without paying for the time they were gone.
- **AC-22**: Restoring a deleted customer into a new organization moves their subscription, invoices and history with the data, and adds the days they were locked out to the end date. If the new organization has already paid an invoice, or has a payment being checked, the restore stops before changing anything.

*Chat*
- **AC-23**: Every signed in staff member sees the tawk.to chat bubble on every page of the organization area. You see their verified name and email, and their organization. After they sign out, the next person on that browser does not see their chat.
- **AC-24**: If the chat is not set up, is blocked, or fails, the rest of the app works as before.

*Safety*
- **AC-25**: Two changes to one subscription at the same moment never both apply. A repeated command or button press never charges, extends or numbers twice.
- **AC-26**: Money that arrives for a cancelled invoice can still be confirmed, at that invoice's own amount.

## Decision

**Chosen option**: Option 1: our own billing tables in the catalog, with a command for you.

Subscriptions, invoices and history live in the catalog database (the one control database that also tracks tenants). All rules sit in shared functions used by the Worker, the sweep and the operator command.

**New tool**: tawk.to (live chat), same property as the marketing site, with its own widget. No package to install: it is a script tag.

## Rationale

Reasoning and options: see [rationale.md](rationale.md).

## Feature design

### Data model (catalog database only, one migration)

Money is whole TZS in `integer` columns. Every `date` is a calendar day in East Africa Time (`Africa/Dar_es_Salaam`, no summer time). "Today" always means `(now() at time zone 'Africa/Dar_es_Salaam')::date`, worked out by the database.

**`billing_plans`**, seeded by the migration:

| Field | Type | Notes |
|---|---|---|
| `id` | text, primary key | `starter`, `growth`, `business` |
| `name` | text, not null | |
| `monthly_price_tzs` | integer, nullable | Empty until you set it. Check: between 1 and 200,000,000, so yearly fits an integer |
| `sort_order` | integer, not null | |
| `updated_at` | timestamptz, not null | |

**`subscriptions`**, one per organization:

| Field | Type | Notes |
|---|---|---|
| `id` | uuid, primary key | |
| `org_id` | text, not null, unique | Clerk organization id, matched to `tenant_projects.org_id`. No foreign key, because a restore moves it |
| `plan_id` | text, nullable, key to `billing_plans` | Empty until the first payment |
| `billing_period` | enum `monthly`, `yearly`, nullable | Empty exactly when `plan_id` is |
| `trial_started_on` | date, not null | |
| `ends_on` | date, not null | The first day that is not covered |
| `anchor_day` | integer, nullable | 1 to 31, see *Period dates* |
| `next_plan_id`, `next_billing_period` | nullable, both or neither | A change waiting for the next renewal |
| `agreed_plan_id`, `agreed_monthly_price_tzs` | nullable, both or neither | AC-14 |
| `renewal_stopped_at` | timestamptz, nullable | AC-21 |
| `restart_on_payment` | boolean, not null, default false | Set when renewal is resumed after the plan ended. The next period then starts on the payment day |
| `change_id` | uuid, not null | Replaced on every write, see *Writing safely* |
| `created_at`, `updated_at` | timestamptz, not null | |

**`billing_invoices`**:

| Field | Type | Notes |
|---|---|---|
| `id` | uuid, primary key | |
| `number` | text, not null, unique | |
| `subscription_id` | uuid, not null, key to `subscriptions` | |
| `customer_name`, `plan_id`, `plan_name`, `billing_period` | not null | Copied when issued |
| `subtotal_tzs`, `vat_rate`, `vat_amount_tzs`, `total_tzs` | not null | `vat_rate` is numeric(5,2). Check: subtotal + VAT = total |
| `status` | enum `open`, `paid`, `void` | |
| `issued_on`, `due_on` | date, not null | |
| `created_by` | text, not null | Clerk user id, `sweep` or `operator` |
| `payment_reported_at`, `payment_reported_by`, `payment_alerted_at` | nullable | Set by "I have paid". The last one is set once your email went out |
| `paid_on`, `payment_method`, `payment_reference` | nullable | Method is `bank` or `mobile`. Check: all three set exactly when `status` is `paid` |
| `period_start`, `period_end` | date, nullable | The time this payment bought |
| `before_payment` | jsonb, nullable | `endsOn`, `anchorDay`, `planId`, `billingPeriod`, `nextPlanId`, `nextBillingPeriod`, `restartOnPayment`, for undo |
| `voided_at` | timestamptz, nullable | Kept if the invoice is paid after all, so undo knows to make it `void` again |
| `created_at` | timestamptz, not null | |

Partial unique index on `subscription_id` where `status = 'open'`. Index on (`subscription_id`, `created_at`, `id`).

**`billing_invoice_counters`**: `year` integer primary key, `last_number` integer not null.

**`billing_events`** (only ever added to): `id` uuid, `subscription_id` uuid nullable (empty for a price change), `event` text, `detail` text, `actor` text (Clerk user id, `sweep`, or `operator:<computer login name>`), `created_at`. Indexed on `subscription_id`.

**Relationships**: one organization has one subscription (1:1). A subscription has many invoices and many events (1:N). A plan has many subscriptions and invoices (1:N).

### Subscription state (worked out, never stored)

One function, `getSubscriptionState()`, is the only place that decides this. Features 29 and 30 use it too.

| `plan_id` | Renewal | Today before `ends_on` | Today is `ends_on` or later |
|---|---|---|---|
| empty | any | `trial` | `trial_ended` |
| set | running | `active` | `payment_due`, or `overdue` once today is after the open invoice's `due_on` |
| set | stopped, or `restart_on_payment` | `ending` | `ended` |

With no open invoice the state is `payment_due`, never `overdue`: a missing invoice is our delay, not the customer's.

Days left is `ends_on` minus today, never below 0. An open invoice is shown as overdue when today is after `due_on`.

### Invoice states

| From | To | Trigger |
|---|---|---|
| none | `open` | Admin picks a plan, the sweep, or `billing:admin set-plan` or `issue` |
| `open` | `open`, being checked | Admin presses "I have paid" |
| `open`, being checked | `open` | `billing:admin clear-report` |
| `open` | `paid` | `billing:admin confirm-payment` |
| `void` | `paid` | `billing:admin confirm-payment`, after you type the invoice number again (AC-26) |
| `open`, not being checked | `void` | A new choice, `set-plan`, `stop-renewal`, or `void` |
| `open`, being checked | `void` | `billing:admin void` only, after you type the invoice number |
| `paid` | `open`, or `void` if `voided_at` is set | `billing:admin undo-payment`. Clears the payment mark |

### Rules

**Price**: the agreed monthly price if `agreed_plan_id` is the invoiced plan, otherwise `billing_plans.monthly_price_tzs`. Everywhere this spec says a plan has a price, it means this rule gives one, so an agreed price is enough. Yearly is 10 times that. The price is read when the invoice is made.

**Which plan is invoiced**: for a renewal, `next_plan_id` and `next_billing_period` if set, otherwise the current ones. The renewal notice (30 or 14 days) follows the period of the invoice being made.

**Due date**: the later of `ends_on` and `issued_on` + 7 days. An invoice made by an admin's new choice copies the `due_on` of the one it replaces.

**Period dates**, at confirmation:
- `period_start` is `ends_on`. The exception: when `plan_id` is empty or `restart_on_payment` is true, and `paid_on` is after `ends_on`, it is `paid_on`.
- `period_end` is `period_start` plus 1 or 12 months, on `anchor_day`, or on the last day of the month if that month is shorter. So 31 January goes to 28 February, then to 31 March.
- `anchor_day` is set from `period_start` at the first payment and whenever a period starts on the payment day, and from the new end date by `extend` and a restore. Later payments keep it.
- Then `ends_on` = `period_end`, `plan_id` and `billing_period` come from the invoice, and `restart_on_payment` becomes false. The waiting change is cleared if it equals the invoice's plan and period, and kept otherwise.

**A new choice by an admin**:

| Situation | Result |
|---|---|
| The open invoice is being checked | 409 `payment_being_checked` |
| Renewal is stopped | 409 `renewal_stopped`, the page says to contact you |
| No paid plan, same choice as the open invoice | Returns that invoice, changes nothing. The price check is skipped, because the invoice already has its amount |
| No paid plan, new choice | Voids any open invoice, makes a new one |
| Paid plan, no renewal invoice yet | Saves the waiting change, or clears it if the choice equals the current plan. No invoice |
| Paid plan, renewal invoice open | Saves the change, and if the choice differs from the invoice, voids it and makes a new one |

### Writing safely

The Worker talks to Neon over HTTP, so it cannot read, think and write inside one transaction. Every change to a subscription therefore works like this:

1. Read the subscription with its `change_id`, plus its open invoice, plan prices and today's date.
2. Decide in TypeScript, with pure functions that are easy to test.
3. Write one `db.batch()` (one transaction). Its first statement replaces `change_id` with a new random value, only where it still has the value that was read. Every later statement runs only where `change_id` is the new value.
4. If the first statement changed nothing, someone else got there first. Read again and try once more, then answer 409 `billing_changed`.

`set-price` does not touch a subscription, so `change_id` cannot catch it. When an invoice is being made, the first statement therefore also requires that the plan's price is still the one that was read, and locks that plan row (`FOR SHARE`) until the batch ends. The check belongs there and not on the insert, so a mismatch stops everything: no invoice is voided and no number is used. Then read again, and answer `price_changed` when the total no longer matches.

The invoice number is taken inside the same batch: an upsert on the counter row adds 1, and the insert reads it. The row lock makes numbers run one after another, and a failed batch takes no number. Use at least four digits, so invoice 10,000 still works. The history event is written in the same batch, so a change is never saved without it.

The code is split in two, so that AC-18 can be tested:
- `apps/web/src/worker/lib/billing.ts`: rules, reads, trial start, issue, choose and report. Used by the Worker and the command.
- `apps/web/src/worker/lib/billing-operator.ts`: confirm, undo, prices, agreed price, extend, stop and resume, switch plan now, clear mark, void, and moving a subscription for a restore. Only `scripts/` may import it.

### API surface

Billing routes sit in the normal chain: `clerkAuth()`, `rateLimit()`, `tenantResolver()`, then `requireAdmin()` on every one, reads included. They use the catalog through `billing.ts`, never the tenant database.

| Endpoint | Method | Key inputs | Key outputs | Auth | Key errors |
|---|---|---|---|---|---|
| `/api/billing` | GET | none | `state`, `daysLeft`, `endsOn`, `plan`, `period`, `nextChange`, `renewalStopped`, `plans[]` (id, name, monthly and yearly price for this customer), `openInvoice`, `paymentDetails` | admin | 403 `admin_only` |
| `/api/billing/invoices` | GET | `cursor` (opt), `limit` (opt, 20, at most 50) | `invoices[]`, `nextCursor` | admin | 400 bad cursor |
| `/api/billing/choice` | POST | `planId` (req), `period` (req), `expectedTotalTzs` (req) | same as GET `/api/billing` | admin | 409 `price_changed`, `plan_unavailable`, `payment_being_checked`, `renewal_stopped`, `billing_changed` |
| `/api/billing/invoices/:id/report-payment` | POST | none | `invoice` | admin | 404 `not_found` (also for another organization's invoice), 409 `invoice_not_open` |
| `/api/support-chat` | GET | none | `enabled`, and when true `propertyId`, `widgetId`, `userId`, `name`, `email`, `hash` | any member | none: on a problem it answers `enabled: false` |

A subscription that does not exist yet (the first minutes after go live) gives `state: "not_started"`, and the page says billing is being set up. Add the new codes to `lib/errors.ts`, and both POST routes to `permissions.test.ts` as `admin`.

### Operator command

`pnpm -F @ardhiflow/web billing:admin <action>`. It reads only `CATALOG_DATABASE_URL`, so it never needs the Neon key or the encryption keys. Every action prints the before and after, and asks you to confirm before it writes.

| Action | What it does |
|---|---|
| `list` | Payments to check, overdue invoices, trials ending within 7 days or ended, and plans with no price |
| `show --org-id` | One subscription, its invoices and its history |
| `set-price --plan --monthly` | Sets a plan's price for later invoices |
| `set-plan --org-id --plan --period` | No paid plan: makes the invoice, like the admin's choice. Paid plan: switches now, keeps the end date, charges nothing, voids an open invoice and clears the waiting change. Refused while a payment is being checked |
| `issue --org-id` | Makes the renewal invoice now, before the sweep would. Paid plans only |
| `confirm-payment --invoice --amount --method --reference [--paid-on]` | Marks it paid. `--amount` must equal the total. `--paid-on` is today if left out, and cannot be in the future. Warns if the same method and reference was used before. For a cancelled invoice you type its number again, and any other open invoice is voided, unless a payment on that one is being checked |
| `undo-payment --invoice` | AC-19 |
| `clear-report --invoice` | The money never came: empties all three `payment_reported` and `payment_alerted_at` fields, so the next "I have paid" emails you again |
| `void --invoice` | Cancels an open invoice. For a paid plan, the next sweep makes a new one at today's price |
| `agree-price --org-id --plan --monthly`, or `--clear` | AC-14. Tells you if an open invoice still has the old price |
| `extend --org-id --days` or `--to`, with `--reason` | Moves `ends_on`. `--days` counts from `ends_on`, or from today if that has passed. `--to` in the past, or earlier than `ends_on`, asks you to confirm. An open invoice stays, and its `due_on` moves to the new `ends_on` if that is later. Clears `restart_on_payment` |
| `stop-renewal --org-id`, `resume-renewal --org-id` | AC-21. Stopping voids an open invoice, and is refused while a payment is being checked. Resuming on or after `ends_on` sets `restart_on_payment`, and the sweep then makes the invoice |

**Undo is allowed only when** the invoice is the latest paid one, `ends_on` still equals its `period_end`, and the plan still matches. An open invoice made since then is voided first. If that one is being checked, undo is refused. The waiting change is restored from `before_payment` only if none is set now.

### Sweep

A new job in `apps/web/src/worker/cron/billing-sweep.ts`, started by the same 30 minute cron, apart from the other two sweeps. Each step runs even if another fails.
1. Start a trial for every `active` tenant with no subscription (one statement).
2. Make renewal invoices that are due, at most 8 per run: `active` tenant, paid plan, renewal not stopped, no open invoice, price set, and inside the 30 or 14 days.
3. Send missing "payment reported" emails, at most 3 per run, for `open` invoices marked more than 5 minutes ago with no `payment_alerted_at`. The stamp is saved only if `payment_reported_at` is still the value that was read.

The limits matter. All sweeps share the 50 outside requests that one run gets on the Workers free plan. The rest follow 30 minutes later.

### Hooks into spec 0006

- **Trial start**: after `finishSetup()` returns true in `tenant-setup.ts`, call `startTrial()`, which inserts and does nothing on conflict. A failure is logged and never fails the setup.
- **Restore**: `swapDatabasesForRestore()` takes one more callback, `moveBilling(tx)`, and runs it inside its transaction. The restore action in `tenant-admin-actions.ts` passes `moveSubscription()` from `billing-operator.ts`, so the Worker code never imports it. It does this:
  1. If the deleted customer has no subscription, do nothing. The new organization keeps its own.
  2. If the new organization has a paid invoice, or one being checked, throw `RestoreConflictError`. Check the same thing before the pause, so you hear about it early.
  3. Void the new organization's open invoice, if any.
  4. Swap the two `org_id` values through a temporary one, or only move the one if the new organization has no subscription. Invoices and history follow by themselves.
  5. On the moved subscription, add the days between the lock (`status_changed_at` of the deleted tenant, as a day in East Africa Time) and today to `ends_on`. An open invoice's `due_on` becomes the later of the new `ends_on` and today + 7 days.
  6. Give both subscriptions a new `change_id`, so a write that started before the restore fails, and write one event on each.
- **Delete and purge**: billing records are kept, because they are your accounts.

### Billing page

A second `OrganizationProfile.Page` in `team-switcher.tsx`, labelled Billing, placed before Settings. Add `"billing"` to the `organization-settings-events.ts` helper, so feature 29 can link straight to it. The listener always opens the hash `/settings` today, so map `billing` to `/billing`. The page is only mounted for admins, because the whole window already is.

It shows, in order: status with days left and end date, the open invoice with how to pay and "I have paid", the plan choices with a monthly and yearly switch, and the invoice list with "Load more". Use existing `ui/` components and tokens. States to cover: loading, failed with Try again, `not_started`, no plan priced yet (show the support email), no invoices yet, being checked, overdue, and renewal stopped. Status is always in words, never by color alone.

Ask before a new choice voids an open invoice. Show TZS with thousands separators and no decimals.

While an invoice is being checked it shows "Send proof", which runs steps 2 to 4 below, and the support email beside it.

**The settings window blocks the chat.** It is a modal dialog, which stops clicks and typing outside itself, and the chat sits outside. So "I have paid" works in this order:
1. Save the mark.
2. Wait up to 8 seconds for the chat to be ready.
3. Ready: attach the invoice details, close the window, then open the chat.
4. Not ready: keep the window open and show the email instructions (AC-16).

### Chat

Two parts. `support-chat.tsx` is mounted in the `_org` layout once the workspace is ready, and loads the chat. A small watcher at the root of the app outlives it, because signing out removes the layout before the layout could react.
- It reads `/api/support-chat`, adds the tawk.to script once, and calls `Tawk_API.login()` with `userId`, `name`, `email` and `hash`. On any error it does nothing (AC-24).
- `hash` is HMAC SHA-256 of the Clerk user id with `TAWK_API_KEY`, made in the Worker. The browser never gets the key.
- `setAttributes()` sends `organization` at login and when the organization changes. After "I have paid" or "Send proof" it also sends `invoice-number`, `plan` and `amount`. Keys may hold only letters, digits and dashes, and values at most 255 characters, so cut long names.
- When the signed in user changes or signs out, the watcher calls `Tawk_API.logout()` and hides the widget. It also hides the widget outside the organization area.
- Send nothing else to tawk.to: no contacts, contracts or phone numbers.

### Value sourcing

| Action | Value produced or shown | Source |
|---|---|---|
| Any | Organization | `orgId` in the verified token, or `--org-id` |
| Any | Today | Database clock, East Africa Time |
| Start trial | `trial_started_on`, `ends_on` | Today, and today + 30 days |
| Billing page | State, days left | `getSubscriptionState()` from `plan_id`, `renewal_stopped_at`, `ends_on` and today |
| Billing page | Plan prices | *Price* rule: agreed price or `billing_plans` |
| Billing page | Bank and mobile details | `BILLING_*` settings below |
| Billing page | Support email | `appConfig.supportEmail` |
| Make invoice | `customer_name` | `orgs.name` in the catalog |
| Make invoice | Plan and period | The admin's choice, the `set-plan` options, or *Which plan is invoiced* |
| Make invoice | Amounts | *Price* rule. `vat_rate` 0 is a constant in `billing.ts` |
| Make invoice | Number | `billing_invoice_counters`, year of `issued_on` |
| Make invoice | `due_on` | *Due date* rule |
| Report payment | Who and when | `userId` in the token, database clock |
| Operator email | Organization, invoice, amount, command | `orgs.name`, the invoice row, the `confirm-payment` command filled in except for method and reference |
| Confirm payment | Paid day, method, reference | Command options |
| Confirm payment | Period and new end date | *Period dates* rule |
| Undo | Old end date, plan, period | `before_payment` |
| Restore | Days locked out | `tenant_projects.status_changed_at` of the deleted tenant, and today |
| History | Actor | Token, `sweep`, or your computer login name |
| Chat | Name and email | Clerk `users.getUser()` for the token's user, primary email |
| Chat | `hash` | HMAC of the user id with `TAWK_API_KEY` |
| Chat | Organization | Clerk's active organization in the client |

### Key invariants

- One subscription per organization, and at most one open invoice per subscription (unique indexes).
- An issued invoice's name, plan, period and amounts never change. Only its status, payment fields and `due_on` do.
- `ends_on` moves only through confirm, undo, `extend` and a restore, all in `billing-operator.ts`.
- Subtotal plus VAT is the total, and yearly is 10 times monthly.
- Every write to a subscription or invoice checks `change_id` and writes one event. The exceptions: the trial start has no earlier `change_id` to check but still writes its event, and the `payment_alerted_at` stamp does neither.
- Nothing in this feature refuses access to anyone.

### Security model

- **Read and act**: org admins, for their own organization. Every query filters by the subscription found from the token's `orgId`, never by an id from the request alone.
- **Money decisions**: only you, from your computer, with the catalog login.
- **Audit**: `billing_events` records who did what. Never update or delete from it.
- **Compliance**: no card data is handled, so card rules (PCI DSS) do not apply. Names and emails of staff go to tawk.to, so your privacy notice needs to say so (see Follow-up).
- **Third party script**: the tawk.to script runs on pages that show customer records, and could read them if tawk.to were ever compromised. You accepted this for easier support. Leaving the ids empty turns it off.
- **Logs**: use `safeErrorInfo()`. Never log payment references or emails.

### Configuration required

| Name | Kind | Purpose |
|---|---|---|
| `BILLING_BANK_NAME`, `BILLING_BANK_ACCOUNT_NAME`, `BILLING_BANK_ACCOUNT_NUMBER` | `vars` in `wrangler.jsonc` | Bank details on invoices |
| `BILLING_MOBILE_PROVIDER`, `BILLING_MOBILE_NAME`, `BILLING_MOBILE_NUMBER` | `vars` | Mobile money details |
| `TAWK_PROPERTY_ID`, `TAWK_WIDGET_ID` | `vars` | Which chat to load. Empty means no chat |
| `TAWK_API_KEY` | Worker secret | Signs the chat identity |

A payment method with a missing value is left out. If both are missing, the page shows the support email in their place.

**Before the build can be checked live**: create the app's widget in the tawk.to property, copy the property's API key, and allow visitors to send files in the widget's settings.

### Critical test scenarios

- Happy path: a trial admin picks Growth monthly, reports payment, you confirm it, and the end date moves one month past the trial's end, verifies **AC-6**, **AC-15**, **AC-17**
- Dates: first payment before and after the trial end, late renewal, 31 January over several months, a leap day, and a yearly period, verifies **AC-17**
- Renewal: a yearly invoice appears at 30 days and a monthly one at 14, a monthly customer moving to yearly gets 30, and a stopped, locked or unpriced one gets none, verifies **AC-8**, **AC-21**
- Concurrency, on a real Postgres: two choices at once, a choice against the sweep, a confirm against a choice, and 20 invoices at once with no gap in numbers, verifies **AC-10**, **AC-11**, **AC-25**
- Undo: works right after a confirm, keeps a plan change picked since, and is refused after `extend`, a plan switch or a later payment, verifies **AC-19**
- Permission: a member gets 403 on every billing route, and an admin of another organization gets 404 on an invoice, verifies **AC-4**
- Boundary: no file under `src/worker` imports `billing-operator.ts`, and `/api/billing` has exactly the four routes listed, verifies **AC-18**
- Failure: the operator email fails, the mark stays, and the sweep sends the email once, verifies **AC-15**
- Chat: a blocked script shows the email instructions within 8 seconds, and the app still works, verifies **AC-16**, **AC-24**
- Restore: the subscription moves, the locked days are added, it works when either side has no subscription, and a new organization that has paid stops it before the pause, verifies **AC-22**
- Coming back: stop renewal, pass the end date, resume and pay, and the new period starts on the payment day, verifies **AC-17**, **AC-21**
- Cancelled but paid: the old invoice is confirmed at its own amount and the other open one is voided, verifies **AC-26**
- Price race: `set-price` lands between the read and the write, and no invoice is made at the old price, verifies **AC-6**

The database tests follow `tenant-lifecycle.test.ts`: they run only when `LIFECYCLE_TEST_PG_URL` is set.

## Build plan

Tracer Bullet: slice 1 is a thin working thread from the database to the screen. Later slices thicken it.

**Slice 1: trial on a page**
1. [ ] Write the catalog migration for all five tables, with the seeded plans, satisfies **AC-1**, **AC-5**, **AC-10**, **AC-11**, **AC-12**
2. [ ] Build the pure rules in `billing.ts` (state, price, due date, period dates) with unit tests, satisfies **AC-5**, **AC-9**, **AC-14**, **AC-17**
3. [ ] Start trials after setup and in the new sweep, satisfies **AC-1**, **AC-2**
4. [ ] Add `GET /api/billing` and the Billing page with status and days left, satisfies **AC-3**, **AC-4**

**Slice 2: from choice to paid**
5. [ ] Build the safe write path, invoice numbering and issuing, with database tests, satisfies **AC-6**, **AC-10**, **AC-11**, **AC-12**, **AC-25**
6. [ ] Add `POST /choice` and the invoice list route, with the plan picker, open invoice, payment details and list, satisfies **AC-3**, **AC-6**, **AC-7**, **AC-13**
7. [ ] Build `billing-operator.ts` and `billing:admin` with `list`, `show`, `set-price` and `confirm-payment`, plus the boundary test, satisfies **AC-5**, **AC-17**, **AC-18**, **AC-20**

**Slice 3: renewals and the rest of the command**
8. [ ] Make renewal invoices in the sweep, satisfies **AC-8**, **AC-9**, **AC-10**, **AC-13**
9. [ ] Add the other command actions and confirming a cancelled invoice, satisfies **AC-14**, **AC-19**, **AC-20**, **AC-21**, **AC-26**
10. [ ] Move the subscription in a restore, satisfies **AC-22**

**Slice 4: "I have paid" and chat**
11. [ ] Add `report-payment`, the operator email in `operator-alerts.ts`, and its retry in the sweep, satisfies **AC-15**
12. [ ] Add `/api/support-chat` and the chat component, satisfies **AC-23**, **AC-24**
13. [ ] Join them: close the window, open the chat with the invoice attached, or show the email instructions, satisfies **AC-16**

**Slice 5: records**
14. [ ] Write `docs/runbooks/billing.md` (go live steps, each action, common mistakes), and update both `AGENTS.md` files with the new catalog exceptions (`billing.ts`, `billing-operator.ts`), `context/library-docs.md` for tawk.to, the progress tracker and the UI registry. Delete `billingsdk-config.ts`, which nothing uses, satisfies **AC-18**, **AC-20**

## Migration plan

**Strategy**: add only. No existing table changes and no tenant database changes.

**Phases**:
1. Apply the catalog migration: `pnpm -F @ardhiflow/web db:migrate:catalog`. The running Worker ignores the new tables.
2. Set the three prices with `billing:admin set-price`, and fill in the payment and chat settings.
3. Deploy. Within 30 minutes the first sweep starts every current customer's 30 day trial. **The deploy is the go live moment**, so tell customers first.

**Rollback**: deploy the previous Worker. The tables can stay. Trials keep running on the calendar meanwhile, so use `extend` if you were rolled back for more than a few days.

**Risks**: deploying before the prices are set starts trials with nothing to buy. The page then shows the support email.

## Consequences

**Positive**:
- Customers can go from trial to paid without waiting for you, and no renewal is forgotten.
- Features 29, 30 and 31 get one place to ask about a subscription.
- No payment provider, fees or card data.

**Negative / tradeoffs**:
- Every payment needs you to run a command on your computer. Until the admin portal (feature 28), you cannot confirm from a phone.
- Nothing happens to a customer who does not pay until feature 29 ships.
- A customer who pays one month of a long overdue plan that you never stopped may still be overdue afterwards, because the period starts at the old end date. Use `extend` when you want to be generous.
- The tawk.to script loads on every page of the app, next to customer records. It adds weight and a third party risk.
- The catalog now holds your accounts. Losing it would lose your invoices, so its backups matter more.
- The sweeps now come close to the 50 request limit in the worst case.

**Neutral**:
- Someone with several organizations pays for each one.
- Voided invoices stay visible to the customer.

## Follow-up

- [ ] Decide the three monthly prices before go live.
- [ ] The marketing site still shows RareBooks plans, features and prices, and trial lengths of 2 and 4 days. Correct them before go live, so customers do not see two different offers (scope feature 32).
- [ ] Say in your privacy notice that support chat sends staff names and emails to tawk.to.
- [ ] Before you register for VAT, decide whether prices include it or it is added on top, and what a tax invoice in Tanzania must show. Check with your accountant.
- [ ] Check in the tawk.to dashboard that visitors can send files. The JavaScript docs did not say, and the help site could not be reached while this was written.
- [ ] `npx skills find` could not reach its server, and the connector registry has nothing for tawk.to. Search again later if you want an Agent Skill for it.
- [ ] Feature 31: reminders by email or SMS, and PDF invoices. Until then, customers only see an invoice when they open the page.
