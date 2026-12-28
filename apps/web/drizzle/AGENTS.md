# apps/web/drizzle: database schemas and migrations

## Overview

Two separate Postgres schemas. `catalog/` is the one control database that tracks organizations and their Neon projects. `tenant/` is the business schema every customer gets in their own Neon project, so a tenant schema change has to reach many databases.

## Key files

| File | Owns |
|---|---|
| `catalog/schema.ts` | Organizations, tenant projects and their setup status, provisioning events, key rotation runs. A tenant row can have no database yet (or no longer), so check `encrypted_connection_string` for null |
| `tenant/schema.ts` | All business data, with the reasoning in comments |
| `tenant/migrations/` | SQL applied to every tenant, in file name order |
| `tenant/migrations/meta/_journal.json` | The list the ops scripts read (see Gotchas) |
| `../src/worker/lib/run-migration.ts` | Applies pending tenant migrations, each as one atomic batch |

## Commands

```bash
# From the repo root
pnpm -F @ardhiflow/web db:generate:tenant          # write the SQL only
pnpm -F @ardhiflow/web migrate:tenants --dry-run   # list what is pending per tenant
pnpm -F @ardhiflow/web migrate:tenants             # apply to every tenant
pnpm -F @ardhiflow/web migrate:tenants:pg          # same job over the Postgres protocol, if you see "fetch failed"
```

## Conventions

- **Never point `drizzle-kit migrate` or `push` at a tenant.** Each tenant database records its own applied migrations in `_tenant_migrations`.
- **Do not edit a tenant migration that has shipped.** It is recorded by file name, so tenants that already ran it will not run it again. Add a new one.
- **Live tenants have data.** Add a required column as nullable, backfill it, then set `NOT NULL`. `0006_contract_plots_bucket.sql` is the example.
- **Money and sizes are `numeric`, which arrive as strings.** Convert before doing maths.

## How sales and money fit together

- **A contract is a bucket of plots from one project.** `contract_plots` holds each plot and its `allocatedValue`, which must add up to the contract's `totalContractValue`. The app enforces both rules, the database does not.
- **Plots can leave a contract, never join it later.** Removing one sets `cancelledAt` on its `contract_plots` row and keeps the row. The unique index on rows where `cancelled_at IS NULL` stops a plot sitting in two live contracts.
- **Each plot has its own installment schedule.** `installmentNo` 0 is the downpayment. `originalDueDate` never changes, `dueDate` moves on a reschedule.
- **Count installment rows, not `termMonths`, for the number of payments.** On new contracts `termMonths` counts every payment, the downpayment included. On downpayment contracts made before spec 0009 it leaves the downpayment out.
- **Commission terms are copied onto the contract at sale time**, so later policy changes do not touch signed contracts.
- **Money going out belongs in `expenses`.** Paying a commission or a vendor job also needs a matching expense row.

## Gotchas

- **`plots.activeContractId` has no foreign key anywhere.** The schema leaves it out to avoid a circular table init, and no migration adds it (scope item 27). The database will not catch a stale value. `sms_campaigns.template_id` is the working example of the pattern: its key is hand written in `0008_sms_send_flow.sql`.
- **The Worker and the scripts find migrations differently.** The Worker bundles every `migrations/*.sql` file, the scripts read `_journal.json`. A hand written file with no journal entry reaches new tenants but never existing ones.
- **Not every table can be soft deleted.** Only `contacts`, `projects`, `accounts`, `plots`, `sms_campaigns` and `message_templates` have `isDeleted`.

_Drafted by /audit from the repo, worth a quick human pass. Edit freely: once a line stops matching this draft, later runs treat it as curated and will flag rather than overwrite it._
