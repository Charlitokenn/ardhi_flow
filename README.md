# ArdhiFlow

ArdhiFlow is a multi-tenant SaaS platform for land-plot sales and receivables management, built for land-sale and property companies in Tanzania. It replaces the spreadsheets and paper files used to track plots, installment contracts, client payments, agent commissions, expenses and SMS reminders.

Each customer company is a Clerk organization with its own Neon Postgres database, created automatically when the organization signs up. One company's data never shares a database with another's.

## Status

ArdhiFlow is in active development and is not production ready. [`docs/scope/scope.md`](docs/scope/scope.md) is the source of truth for feature status.

| Area | State |
|---|---|
| Tenant provisioning, auth, app shell | Built |
| Contacts (statements, confirmation letters, CSV import) | Built, verified and tested |
| Projects and plots | Built |
| Sales contracts and installment schedules | Creation built, not yet verified end to end. Cancellation is not built |
| Transactions | Listing built. Recording a payment works in the API only, and it does not update installment balances yet |
| Installment reminders and receivables calendar | Built |
| SMS templates and campaigns (NextSMS) | Built, send flow not yet verified |
| Commissions | Listing built. Recording a payout is not |
| Expenses | API only, no screen yet |
| Dashboard, reports, reconciliation, subscription billing | Placeholder screens or components only |

## Repository layout

This is a pnpm and Turborepo monorepo.

| Path | What it is |
|---|---|
| [`apps/web`](apps/web/AGENTS.md) | The product: a React SPA and a Hono API, deployed as one Cloudflare Worker |
| [`apps/web/drizzle`](apps/web/drizzle/AGENTS.md) | Catalog and tenant database schemas and migrations |
| [`apps/marketing`](apps/marketing/AGENTS.md) | Astro marketing site, deployed as its own Worker |
| [`apps/desktop`](apps/desktop/AGENTS.md) | Electron shell that loads the web app by URL |
| [`apps/mobile`](apps/mobile/AGENTS.md) | Expo app, at an early stage (sign-up screen only) |
| [`packages/api-client`](packages/api-client/AGENTS.md) | Shared typed API client and React hooks |
| [`packages/shared-schema`](packages/shared-schema/AGENTS.md) | Zod schemas and contract maths shared by client and API |
| `context/` | Architecture, UI rules, code standards and library notes |
| `docs/` | Scope, feature specs and runbooks |

## Tech stack

- **Web:** React 19, Vite 8, TanStack Router and Query, Tailwind CSS v4, shadcn/ui
- **API:** Hono 4 on Cloudflare Workers, with KV, Queues, Durable Objects and a cron trigger
- **Data:** Neon Postgres with Drizzle ORM
- **Auth:** Clerk Organizations
- **SMS:** NextSMS, with a separate account per tenant
- **Analytics:** PostHog

## How it works

1. A new Clerk organization triggers a webhook, which queues a provisioning job.
2. The job creates a Neon project, applies the tenant schema, and saves the encrypted connection string in a central **catalog** database.
3. Each authenticated API request passes through `clerkAuth()` and then `tenantResolver()`, which attaches a database client for that organization only.

The client calls the API through Hono RPC, so types run from the Drizzle tables to the React call sites. See [`context/architecture.md`](context/architecture.md) for the details.

## Getting started

### Prerequisites

- Node.js 22.12 or later (the desktop app needs 23 or later)
- pnpm 9.15.0
- A Clerk application with Organizations enabled
- A Neon account, with one project for the catalog database

### 1. Install

```bash
pnpm install
```

### 2. Configure

Create two untracked files in `apps/web`. There are no example files to copy, and neither file should ever be committed.

`.dev.vars` holds the Worker's secrets:

| Variable | Purpose |
|---|---|
| `CATALOG_DATABASE_URL` | Connection string for the catalog database |
| `NEON_API_KEY` | Creates tenant projects |
| `CLERK_SECRET_KEY` | Clerk backend key |
| `CLERK_JWT_KEY` | Clerk JWT public key, used to verify sessions |
| `CLERK_WEBHOOK_SECRET` | Verifies Clerk webhooks |
| `CLERK_ALLOWED_ORIGINS` | Web addresses that may log in. Use `http://localhost:5173`, or every local request gets 401 |
| `TENANT_CONN_KEYRING` | JSON keyring that encrypts tenant connection strings. See the [format](docs/runbooks/encryption-key-rotation.md#the-keyring) |

`.env` holds the client's settings and the values the database scripts need:

| Variable | Purpose |
|---|---|
| `VITE_CLERK_PUBLISHABLE_KEY` | Clerk key for the browser |
| `VITE_PUBLIC_POSTHOG_PROJECT_TOKEN`, `VITE_PUBLIC_POSTHOG_HOST`, `VITE_PUBLIC_POSTHOG_ASSETS_HOST` | PostHog analytics |
| `CATALOG_DATABASE_URL`, `NEON_API_KEY`, `TENANT_CONN_KEYRING`, `CLERK_SECRET_KEY` | Same values as in `.dev.vars` |
| `DEFAULT_TENANT_REGION` | Optional. Neon region for new tenants, same value as in `wrangler.jsonc` |

In the Clerk dashboard, add the `org_id`, `org_role` and `org_slug` claims to the session token.

### 3. Set up the databases

```bash
# Create the catalog tables
pnpm -F @ardhiflow/web db:migrate:catalog

# Create a database for an existing Clerk organization
pnpm -F @ardhiflow/web tenant:admin start --org-id org_xxx

# Optional: add sample data
pnpm -F @ardhiflow/web seed:tenant --org-id=org_xxx
```

In a deployed environment, provisioning runs by itself once a Clerk webhook for `organization.created`, `organization.updated` and `organization.deleted` points to `/api/webhooks/clerk`. The [tenant lifecycle runbook](docs/runbooks/tenant-lifecycle.md) covers approvals, failed setups, deletion and restore.

On Windows, the tenant scripts fail in `cmd`. Run them from `apps/web` with `npx tsx scripts/<name>.ts` instead.

### 4. Run

```bash
pnpm dev:web
```

The app and API run together at `http://localhost:5173`.

## Commands

Run these from the repository root.

| Command | What it does |
|---|---|
| `pnpm dev:web` | Run the web app and API |
| `pnpm dev:marketing` | Run the marketing site |
| `pnpm dev:desktop` | Run the desktop app (start `dev:web` first) |
| `pnpm -F @ardhiflow/mobile start` | Run the mobile app (needs `EXPO_PUBLIC_API_URL` and `EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY` in `apps/mobile/.env`) |
| `pnpm build` | Typecheck and build the workspaces |
| `pnpm lint` | Lint. Existing code already has errors, so aim for no new ones |
| `pnpm -F @ardhiflow/web test` | Unit and component tests |
| `pnpm -F @ardhiflow/web test:e2e` | Playwright tests. They skip unless `E2E_CLERK_USER_ID` is set |

No CI runs these checks, so run the build, tests and lint yourself before merging.

### Changing the tenant schema

Every tenant has its own database, so a schema change has to be applied to each one:

```bash
pnpm -F @ardhiflow/web db:generate:tenant          # write the migration SQL
pnpm -F @ardhiflow/web migrate:tenants --dry-run   # list what is pending
pnpm -F @ardhiflow/web migrate:tenants             # apply it to every tenant
```

Never point `drizzle-kit migrate` or `push` at a tenant database. Read [`apps/web/drizzle/AGENTS.md`](apps/web/drizzle/AGENTS.md) first.

## Deployment

The web app and the marketing site are separate Cloudflare Workers, and Cloudflare builds both from `main`. To deploy by hand:

```bash
pnpm -F @ardhiflow/web run deploy
pnpm -F ardhi-flow-marketing run deploy
```

Before the first web deploy, create the KV namespace, R2 bucket and queues named in [`apps/web/wrangler.jsonc`](apps/web/wrangler.jsonc). Set each secret from `.dev.vars` with `wrangler secret put <NAME>`.

## Further reading

- [`AGENTS.md`](AGENTS.md): project rules and conventions, for people and coding agents
- [`context/project-overview.md`](context/project-overview.md): the problem, users and v1 goals
- [`docs/specs`](docs/specs): feature specs
- [`docs/runbooks/encryption-key-rotation.md`](docs/runbooks/encryption-key-rotation.md): rotating the tenant encryption key
- [`SCAFFOLD_NOTES.md`](SCAFFOLD_NOTES.md): known gaps
