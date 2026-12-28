# 0008. Rationale: tenant subscription billing

## Context

> ⚠️ Premise note: this feature bills people but does not act when they do not pay. That is on purpose, because features 29 (read only when unpaid) and 30 (plan limits) build on it. It does mean that until feature 29 ships, a customer can keep using the app for free after their trial. Plan the two close together.

ArdhiFlow has customers but no record of what any of them owes. Nothing in the code knows a plan, a trial or an end date. Without one, features 29, 30 and 31 have nothing to stand on, and you would have to track payments in a spreadsheet.

The forces that shape this:
- **Customers pay by bank or mobile money, outside the app.** You confirm by hand for now. The scope puts online payment off to a later version.
- **One person runs it.** Anything that depends on you remembering it will be missed.
- **It is about money.** Wrong dates, double invoices or an unexplained change cost trust, so records must be exact and traceable.
- **The Worker is on or near free plan limits**: 50 outside requests per run, and a Neon driver that cannot hold a transaction open while code decides something.
- **There is no signed in operator role yet.** That is feature 28.
- **Each customer's data sits in its own database**, which can be locked, deleted or moved to another organization (spec 0006).

## Options considered

### Option 1: Our own billing tables in the catalog, with a command for you

Five tables next to `tenant_projects`, shared rules in one module, renewals from the existing 30 minute job, and a `billing:admin` command in the style of `tenant:admin`.

**Pros**:
- Fits hand confirmed payments, TZS and local payment methods exactly.
- Reuses the cron, email alerts, error handling and command style you already run.
- One query across all customers finds who is due.

**Cons**:
- You own the date, numbering and concurrency rules, and must test them well.
- Confirming a payment needs your computer.

### Option 2: A hosted billing service

Let a service such as Clerk Billing or Stripe Billing hold plans, subscriptions and invoices, and mirror its state.

**Pros**:
- Renewals, invoices and later card payments come ready made.
- Clerk is already in the stack and knows the organizations.

**Cons**:
- These services are built around collecting the money themselves. You would work against them to record a bank transfer or Lipa Namba payment.
- Support for TZS and for a business in Tanzania was not checked for this spec, and would have to be confirmed first.
- Another outside service would decide whether a customer is paid up.

### Option 3: Billing records in each tenant database

Keep a customer's subscription and invoices next to their own data.

**Pros**:
- Restore moves billing along with the data for free.
- No new exception to the rule that only a few files touch the catalog.

**Cons**:
- Finding who is due means opening every customer database every 30 minutes, which wakes them all and breaks the request limit.
- One invoice series across customers is not possible.
- A purge would delete your accounts.

### Option 4: Two dates on the tenant row and a spreadsheet

Add a plan and an end date to `tenant_projects`, and keep invoices outside the app.

**Pros**:
- About a day of work.

**Cons**:
- Customers cannot see invoices or pick a plan, so it misses the feature's goal.
- Every renewal depends on you.

## Rationale

Option 1 wins because the hard part here is not collecting money. It is keeping an exact record of payments that arrive somewhere else. A hosted service is strongest at collecting, which you are not doing yet. Tenant databases cannot answer "who is due?" cheaply. Two dates and a spreadsheet leave one person remembering every renewal.

If you add online payment later, it only has to call the same confirm function when a provider says the money arrived. That is the one place to extend, and it would need its own spec, because it reopens AC-18.

**Smaller decisions made while writing**:

| Decision | Why | Runner up |
|---|---|---|
| Work out the subscription state when it is read | A stored state goes stale at midnight, and features 29 and 30 would trust it | A status column updated by the sweep |
| `change_id`, replaced on every write (added after you approved the data model) | The Neon HTTP driver cannot hold a transaction open, and this makes the second of two writers fail cleanly | An advisory lock, as admission uses, which does not protect a decision made before the lock |
| Separate `billing-operator.ts` | A test can prove that the Worker never imports it, like the rule for `deleteNeonProject` | A comment asking people not to |
| `confirm-payment` asks for the amount | Catches a payment put on the wrong invoice before it is saved | Invoice number only |
| Warn about a repeated payment reference, do not refuse | One transfer can rightly pay for two sister companies | A unique index |
| Calendar days in East Africa Time | "Ends on 12 March" has to mean the same day for you and the customer | Exact times in UTC |
| Remember the anchor day | Without it a customer who starts on the 31st slides to the 28th for good after February | Add months to the last date |
| `restart_on_payment` flag (added after the cross check) | Once renewal is resumed, nothing else shows that the customer had left, and they would be billed for the time away | Moving the end date by hand each time |
| A replacement invoice keeps the due date | Otherwise switching plans every week would put off "overdue" for ever | A fresh 7 days each time |
| Keep billing records after a purge | They are your accounts, not the customer's data | Delete with the tenant |
| Chat settings from the API | Changing the widget needs no new build, and an empty value turns the chat off | `VITE_` variables fixed at build time |

**Where you chose differently from my suggestion**:
- *Billing inside the settings window*, not its own page. It keeps organization matters together. The cost is that the window blocks the chat, so the spec closes it first.
- *Chat on every page*, not only after "I have paid". Staff get help anywhere. The cost is an outside script beside customer records, listed under *Security model*.
- *Yearly renewals get 30 days' notice*, not 14. Larger payments need more approval time.

## Cross check

A second model read the draft on 2026-12-28 and found 13 gaps, all now settled in `index.md`. The largest were billing a returning customer for time away, dates after a restore, money that arrives for a cancelled invoice, and `overdue` showing before the invoice was due.

## Evidence

Checked on 2026-12-28 by reading the code, plus the tawk.to JavaScript docs through Context7.

| Finding | How it is known |
|---|---|
| No billing code exists beyond sample data in `billingsdk-config.ts`, which nothing imports | Searched `apps` and `packages` |
| The marketing prices describe RareBooks, and trial lengths there are 2 and 4 days | Read `apps/marketing/src/constants` |
| The marketing site already loads tawk.to and signs identities with `TAWK_API_KEY` | Read `TawkWidget.astro` |
| `login()` takes `userId`, `name`, `email` and a hash of the user id. `logout()`, `maximize()` and `setAttributes()` exist | tawk.to JavaScript docs |
| Attribute keys allow letters, digits and dashes, and values up to 255 characters | tawk.to JavaScript docs |
| The settings window is a modal Radix dialog | Read `team-switcher.tsx` and `ui/dialog.tsx`. That it blocks the chat follows from how modal dialogs work, and was not run |
| A restore swaps databases inside one interactive transaction | Read `tenant-lifecycle.ts` |
| Worst case outside requests per sweep run is about 45 of 50 | Counted from the existing limits plus the ones in this spec, not measured |
