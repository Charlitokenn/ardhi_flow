# Database schemas and migrations

## Overview

Two separate Postgres schemas. `catalog/` is the single control database that tracks organizations. `tenant/` is the schema that every customer gets in their own Neon project.

## Key files

| File | Owns |
|---|---|
| `catalog/schema.ts` | Organizations, tenant projects, provisioning log |
| `tenant/schema.ts` | All business data, with the reasoning in comments |
| `tenant/migrations/` | SQL applied to every tenant, in file name order |
| `../scripts/migrate-tenants.ts` | Applies pending migrations to existing tenants |

## Commands

```bash
# Catalog
npm run db:generate:catalog
npm run db:migrate:catalog

# Tenant: generate, preview, then apply to every active tenant
npm run db:generate:tenant
npm run migrate:tenants -- --dry-run
npm run migrate:tenants

# Same job over the Postgres protocol, if you see "fetch failed"
npm run migrate:tenants:pg
```

## Conventions

- **Never point `drizzle-kit migrate` or `push` at a tenant.** Tenant migrations are tracked in each database's own `_tenant_migrations` table.
- **Do not edit a tenant migration that has shipped.** It is recorded by file name, so tenants that already ran it will not run it again.
- **Existing tenants have data.** Add a column as nullable, backfill it, then lock it to `NOT NULL`. `0006_contract_plots_bucket.sql` is the example.
- **Money and sizes are `numeric`, which arrive as strings.** Convert with `Number()` before doing maths, and send strings to the API.

## How sales and money fit together

- **A contract is a bucket of plots from one project.** `contract_plots` holds each plot and its `allocatedValue`. These must add up to the contract's `totalContractValue`. The app must enforce both rules, the database does not.
- **Plots can be removed from a contract, never added.** Set `cancelledAt` on the `contract_plots` row and keep the row.
- **A plot can sit in only one live contract.** The unique index is on `contract_plots`, where `cancelled_at IS NULL`.
- **Each plot has its own installment schedule.** `installmentNo` 0 is the downpayment. `originalDueDate` never changes, `dueDate` moves when rescheduled.
- **A plot's balance is `allocatedValue` minus the `amountPaid` on its installments.** Do not sum payments, because one payment can cover several plots. Use `src/client/lib/contract-balance.ts`.
- **Commission terms are copied onto the contract at sale time**, so later policy changes do not affect signed contracts.
- **Money going out belongs in `expenses`.** Paying a commission or a vendor job also needs a matching expense row.
- **Land purchase cost comes from `project_acquisitions`.** `projects.acquisitionValue` is the older single deal figure, used only as a fallback.

## Gotchas

- **`plots.activeContractId` has no foreign key anywhere**, neither in the schema nor in a migration. The database will not catch a stale value, so set and clear it together with the contract.

_Drafted by /audit from the repo, worth a quick human pass. Edit freely: once a line stops matching this draft, later runs treat it as curated and will flag rather than overwrite it._
