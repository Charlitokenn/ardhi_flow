# apps/web — the main ArdhiFlow app

## Overview

The product itself: a React 19 SPA and the Hono 4 Cloudflare Worker, built together in one Vite 8 project via `@cloudflare/vite-plugin`. Everything the root `AGENTS.md` describes (tenant middleware chain, Hono RPC, Drizzle scopes, Clerk orgs) lives here. This workspace is also the type source for the other clients: it exports `AppType` so `apps/mobile` and `packages/api-client` can call the same typed API.

## Key files

| File | Owns |
|---|---|
| `src/worker/app.ts` | The Hono `app`, middleware order, route mounting, and `export type AppType = typeof routes` |
| `src/worker/index.ts` | The Worker entry only: `fetch`, `queue`, `scheduled` and the `TenantPresence` class. Anything else exported here becomes a Worker entrypoint |
| `src/worker/routes/` | One kebab-case file per resource (`contacts.ts`, `plots.ts`, …), all mounted under `/api/*` behind `clerkAuth()` then `tenantResolver()` |
| `src/worker/routes/webhooks/` | Clerk (`clerk.ts`) and NextSMS (`nextsms.ts`) webhook handlers, which skip the tenant chain |
| `src/worker/routes/workspace-status.ts` | Is this organization's workspace ready? Runs `clerkAuth()` but not `tenantResolver()` (spec 0006) |
| `src/worker/middleware/` | `clerk-auth.ts` (`verifySession()`, also used by presence), `rate-limit.ts`, `tenant-resolver.ts` (attaches `c.get('tenantDb')`), `require-admin.ts`, `request-log.ts` |
| `src/worker/lib/errors.ts` | Error codes, `apiError()`, the one error handler and `safeErrorInfo()` for logs |
| `src/worker/db/` | Catalog and tenant Drizzle schema access |
| `src/worker/queue/` | Queue consumers: tenant provisioning and its dead letters, `send-sms.ts` (`sms-send` + `sms-send-dlq`), `sms-sweep.ts`. One `queue()` handler in `index.ts` dispatches on `batch.queue` |
| `src/worker/cron/` | Cron handlers behind the `scheduled` export in `index.ts`; every 30 minutes the SMS delivery sweep fan out and the tenant lifecycle sweep |
| `src/worker/lib/tenant-db.ts` | `getTenantDbForOrg()`: the one way to open a tenant DB (the middleware, the NextSMS webhook, queue consumers and cron all use it). Remembers a connection in memory for 60 seconds |
| `src/worker/lib/tenant-lifecycle.ts` | Every change to a tenant's status, as conditional updates on the catalog (spec 0006). Never set `tenant_projects.status` anywhere else |
| `src/worker/lib/tenant-setup.ts` | One resumable setup attempt, shared by the queue consumer and `tenant:admin` |
| `src/worker/lib/operator-alerts.ts` | The only place that emails the operator |
| `src/worker/lib/nextsms.ts` | NextSMS client and status mapping; never fetch NextSMS directly (see `context/library-docs.md`) |
| `src/worker/durable-objects/` | `TenantPresence` DO (one instance per Clerk org) |
| `src/client/lib/api.ts` | The typed RPC client (`hc<AppType>`); never hand-roll fetches to `/api/*` |
| `drizzle.catalog.config.ts` | Catalog schema (`./drizzle/catalog/schema.ts`), needs `CATALOG_DATABASE_URL` |
| `drizzle.tenant.config.ts` | Tenant schema (`./drizzle/tenant/schema.ts`); generate-only, see Gotchas |
| `scripts/` | tsx ops scripts: `tenant-admin.ts` (the operator command, logic in `lib/tenant-admin-actions.ts`), `migrate-tenants.ts` / `migrate-tenants-pg.ts`, `seed-tenant.ts` / `seed-tenant-pg.ts` |
| `wrangler.jsonc` | Worker bindings: KV `TENANT_CACHE`, rate limiter `API_RATE_LIMITER`, R2 bucket, Queue `tenant-provisioning` (+ DLQ), DO `TENANT_PRESENCE` |
| `wrangler.jsonc` (SMS) | Queues `sms-send` (+ `sms-send-dlq`) and `sms-sweep`, cron `*/30 * * * *`, var `NEXTSMS_BASE_URL` (spec 0004) |

## Commands

```bash
# From the repo root (pnpm + turbo)
pnpm -F @ardhiflow/web dev      # Vite dev (Worker runs inside the dev server)
pnpm -F @ardhiflow/web build    # tsc -b && vite build
pnpm -F @ardhiflow/web lint     # eslint .
pnpm -F @ardhiflow/web test     # vitest run (unit and component tests, beside the source)
pnpm -F @ardhiflow/web test:e2e # Playwright; every spec skips without E2E_CLERK_USER_ID
pnpm -F @ardhiflow/web deploy   # build && wrangler deploy

# Database
pnpm -F @ardhiflow/web db:generate:catalog   # drizzle-kit generate (catalog scope)
pnpm -F @ardhiflow/web db:migrate:catalog    # apply to the catalog DB
pnpm -F @ardhiflow/web db:generate:tenant    # emit tenant migration SQL only
pnpm -F @ardhiflow/web tenant:admin list     # approve, retry, lock, restore, purge (docs/runbooks/tenant-lifecycle.md)
pnpm -F @ardhiflow/web migrate:tenants       # fan SQL out to live tenants
pnpm -F @ardhiflow/web rotate:keys           # rotate the tenant connection key (read docs/runbooks/encryption-key-rotation.md first)
```

## Conventions

- All root `AGENTS.md` rules apply verbatim (kebab-case files, middleware chain, soft deletes, typed RPC).
- The client imports the Worker **type-only** (`import type {AppType} from '../../worker'`), so no Drizzle/Neon/Clerk-backend runtime code ever reaches the client bundle.
- `apps/web` exports `./worker` (types only) in `package.json`; that is how `apps/mobile` types its API calls. Keep it.
- A new resource route = a new file in `src/worker/routes/`, registered in `src/worker/app.ts`, listed in `src/worker/permissions.test.ts`, validated with `zValidator` against a `drizzle-zod` schema (from `packages/shared-schema` where shared with mobile).
- A write that spans several tables goes through one `db.batch()` (Neon HTTP runs it as one transaction). Generate child row ids in the Worker (`crypto.randomUUID()`) so rows can reference each other inside the batch; raw `db.execute(sql\`...\`)` statements are batchable too. Map failures by constraint name read from the error (walk `cause`), as `POST /api/contracts` does (spec 0005).
- Plot ownership fields (`availability`, `activeContractId`, `contactId`) change only through the sale write in `POST /api/contracts`; the plot create, update and bulk schemas omit them. `DELETE /api/contracts/:id` is gated with 409 until a cancellation feature exists.
- `clerkAuth()` checks organization membership, not role. An admin only route adds `requireAdmin()` before `zValidator`. In the client, `useIsAdmin()` (`src/client/lib/use-is-admin.ts`) decides what to show: leave out an action the person's role does not allow, never show it disabled or with a reason (spec 0007, AC-16). `api.ts` shows the API's `admin_only` answer itself, for a role that changed while a screen was open.
- Failed requests in the client: throw `ApiError` with the status from a `queryFn` (a 4xx is then never retried), and show failures with `toastError()` (`src/client/lib/api-error.ts`), not `toast.error()`, so one problem never shows two toasts.

## Gotchas

- **Payments do not touch installments.** `POST /api/payments` writes no allocations and leaves installment `amountPaid` and `status` alone. `DELETE /api/payments/:id` removes its allocations by cascade but does not change them either. Client balances are worked out from installments (`src/client/lib/contract-balance.ts`), so they do not move when a payment is saved or deleted.
- **`createdBy` and `isDeleted` never come from the request.** Routes stamp `c.get('userId')` and leave both out of their schemas. Payments and expenses saved before spec 0007 took `createdBy` from the browser, so it does not prove who acted on those older rows.
- **A suspended tenant can keep working for up to 60 seconds**, because `getTenantDbForOrg()` checks `status` only when its in memory copy has expired.
- **`CLERK_ALLOWED_ORIGINS` decides which web addresses may log in.** `wrangler.jsonc` holds the live address. Put `CLERK_ALLOWED_ORIGINS=http://localhost:5173` in `.dev.vars`, or every local request gets 401. The mobile app sends no address and is accepted.
- **Tenant migrations are never applied by drizzle-kit.** `drizzle.tenant.config.ts` points at the catalog URL only to generate SQL; applying that SQL to each tenant DB is the queue consumer's and `scripts/migrate-tenants*.ts`'s job.
- **R2 binding name mismatch.** `wrangler.jsonc` binds the bucket as `ardhi_flow_tenant_files`, but `src/worker/types.ts` declares `TENANT_FILES: R2Bucket`, and no route reads it yet (R2 wiring is a planned scope item). Resolve the name before writing the first upload route.
- **Only `/api/*` reaches the Worker.** `run_worker_first: ["/api/*"]` in `wrangler.jsonc`; anything else gets the SPA fallback from Workers Assets. The presence websocket must live under `/api/party/*`, not `/party/*`.
- **The tenant lifecycle tests need a real Postgres.** `tenant-lifecycle.test.ts` skips unless `LIFECYCLE_TEST_PG_URL` points at a throwaway server, for example `postgres://postgres@127.0.0.1:5432/postgres`. Never point it at Neon, because it creates and drops databases. Run it after any change to `tenant-lifecycle.ts`, `tenant-setup.ts` or `tenant-admin-actions.ts`. The campaign claim tests in `queue/send-sms.test.ts` use the same setting: run them after any change to `claimCampaign()`.
- **Each tenant migration costs a setup one outside request.** The Workers free plan allows 50 per run, and `tenant-setup.test.ts` fails when the total passes 45.
- **A local run can touch real tenants** if `.dev.vars` points at the live catalog. Use a Neon branch of the catalog when you work on provisioning.
- `TENANT_CACHE` KV runs with `"remote": false` locally, with a TODO to return it to `true` in production — do not flip it without checking that note.
- The tsx ops scripts set `NODE_OPTIONS=--dns-result-order=ipv4first` (Neon TLS hangs on IPv6 here); keep it when adding new scripts.
- On Windows, `pnpm -F @ardhiflow/web migrate:tenants` (and the other `NODE_OPTIONS=...` scripts) fails in cmd on that prefix; run `npx tsx scripts/<name>.ts` from `apps/web` instead. The scripts set IPv4 first themselves.
- When a catalog migration adds a `tenant_projects` column, apply it (`db:migrate:catalog`) before fanning out tenant migrations: `migrate-tenants.ts` selects every catalog column and fails until the column exists.
- `drizzle-zod` (0.8 with drizzle-orm 0.45) maps `numeric` columns to a plain string with no number check. Validate money and rate fields explicitly (see `isInvalidPricePerSqm` in `routes/plots.ts`).
- `zValidator` answers 400 on a schema failure. Routes whose contract is 422 pass a hook (see `POST /api/contracts`).
- Queues must exist before a deploy that binds them: `wrangler queues create sms-send`, `sms-send-dlq` and `sms-sweep`. Locally the Vite dev server simulates them.

_Drafted by /audit from the repo, worth a quick human pass. Edit freely: once a line stops matching this draft, later runs treat it as curated and will flag rather than overwrite it._
