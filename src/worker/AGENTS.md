# Worker (API, provisioning, presence)

## Overview

One Cloudflare Worker that serves the `/api/*` routes, runs the queue consumer that provisions tenants, and hosts the online presence Durable Object. General API conventions live in [context/code-standards.md](../../context/code-standards.md). This file only holds what they leave out.

## Key files

| File | Owns |
|---|---|
| `index.ts` | Route mounting, middleware order, the `AppType` export |
| `types.ts` | `Env` bindings and the Hono context variables |
| `middleware/clerk-auth.ts` | Session check, sets `userId`, `orgId`, `orgRole` |
| `middleware/tenant-resolver.ts` | Finds the tenant database, sets `tenantDb` |
| `queue/provision-tenant.ts` | Creates and migrates a new tenant database |
| `lib/run-migration.ts` | Applies tenant migrations, reference for `db.batch()` |
| `durable-objects/tenant-presence.ts` | Who is online, one room per organization |

## Conventions

- **Related writes go in one `db.batch([...])`.** `tenantDb` uses the Neon HTTP driver, which has no interactive transactions. A batch is all or nothing. You cannot read a result halfway through, so create ids first with `crypto.randomUUID()` when later rows need them.
- **Middleware checks membership, not role.** Any member of the organization passes `clerkAuth()`. A route that needs an admin must check `c.get('orgRole') !== 'org:admin'` itself. `PUT /company-settings` is the only one that does today.
- **Register fixed paths before `/:id`**, for example `/bulk`, or the word is read as an id.
- **Bulk imports report per row**: `{ created, results: [{ row, status, reason?, id? }] }`. One bad row does not fail the file.

## Gotchas

- **Deletes are not all soft.** Contacts, projects, plots and accounts set `isDeleted`. Contracts, payments and expenses remove the row, and those tables have no `isDeleted` column.
- **Payments only touch their own table.** `POST /payments` creates no allocations and does not update installments or commissions. `DELETE /payments/:id` removes the allocations by cascade but leaves `amountPaid` and `status` unchanged on the installments.
- **`POST /contracts` returns 501 on purpose.** It needs the contract, its plots and every installment written together.
- **Authorship fields are not set by the server.** `createdBy` and `addedBy` are accepted from the request body, so do not treat them as proof of who acted.
- **The R2 binding names do not match.** `types.ts` says `TENANT_FILES`, `wrangler.jsonc` says `ardhi_flow_tenant_files`. Fix this before using file storage, or `c.env.TENANT_FILES` is undefined.
- **A suspended tenant can keep working for up to 5 minutes**, because `tenantResolver()` checks `status` only when the KV cache misses.
- **Presence must stay under `/api/party/*`.** Other paths return the web app instead of reaching the Worker. Its token arrives in the query string because browsers cannot set headers on a WebSocket.

_Drafted by /audit from the repo, worth a quick human pass. Edit freely: once a line stops matching this draft, later runs treat it as curated and will flag rather than overwrite it._
