# ArdhiFlow — Library-Specific Notes

> Before using any library, read its section here for project-specific constraints.
> Then consult the library's own docs for full API details use context7 connector to query the latest docs.
>
> **Verified against official docs**: 2026-08-16, updated 2026-08-17 (new libraries added in the `feat-implement-contact-form` merge)

---

## Hono 4 + Cloudflare Workers

- This Worker exports a combined `{ fetch, queue }` handler (`satisfies ExportedHandler<Env, ProvisionTenantMessage>`) — both the HTTP API and the queue consumer live in the same Worker/deploy. This matches Hono's and Cloudflare's current recommended pattern for a Worker that needs both.
- **RPC pattern**: routes are chained with `.route()` calls (`const routes = app.route('/api', authed)`), and `AppType = typeof routes` is exported — not `typeof app`. Only the *chained* export carries full route-shape inference for the client's `hc<AppType>()`. If you add a new route group, chain it the same way rather than mounting it separately, or the client won't see its types.
- Middleware order matters and is enforced today as `clerkAuth()` → `rateLimit()` → `tenantResolver()` in `src/worker/app.ts`, on every authed sub-route — don't reorder these; `tenantResolver()` reads `c.get('orgId')`, which only exists after `clerkAuth()` runs.

---

## Clerk (Organizations) — `@clerk/react`, `@clerk/backend`, `@clerk/ui`

- **Networkless JWT verification on Workers**: `CLERK_JWT_KEY` (Dashboard → API Keys → PEM Public Key) is passed to `verifyToken()` on its own, in `verifySession()` (`middleware/clerk-auth.ts`). Do not add `secretKey`: without it Clerk's library can never fall back to a network call. A missing or unreadable key answers 500 `server_config`, because the library would report it as a bad token.
- **The web address check is ours, not Clerk's `authorizedParties`**, which refuses tokens with no `azp` claim and so would lock out the mobile app. The allowed list is `CLERK_ALLOWED_ORIGINS` (spec 0007).
- The session token must be customized in the Clerk dashboard (Sessions → Edit) to include `org_id`, `org_role`, and `org_slug` claims — without this, `clerkAuth()` has no `org_id` to key tenant resolution on. This is a dashboard-side config step, not something fixable in code.
- A webhook endpoint for `organization.created`, `organization.updated` and `organization.deleted` must be registered in the Clerk dashboard pointing at `/api/webhooks/clerk`. Every handler can run twice for the same event, and an error answers 500 on purpose so that Clerk sends the event again.
- An organization made in the Clerk dashboard may have no `created_by`. It is then held until you approve it (spec 0006).
- Client-side: `useAuth()` (`isSignedIn`, `orgId`, `getToken`) and `useOrganization()` are the primitives in use — `getToken()` is threaded into `apiClient()` to attach a Bearer token to every RPC call. `@clerk/ui`'s `shadcn` theme preset is used so Clerk's own components (sign-in, sign-up, org switcher) match the app's design tokens automatically.

---

## Cloudflare rate limit binding (`API_RATE_LIMITER`)

- Set under `ratelimits` in `wrangler.jsonc`. `namespace_id` must be unique in the Cloudflare account, and `period` can only be 10 or 60.
- It is approximate and counts separately in each Cloudflare location, so use it to stop runaway scripts, not for billing or exact quotas.
- `observability.redact_query_string` needs a Wrangler that knows the field. 4.153.0 does, 4.127.1 does not.

---

## Cloudflare Queues (`TENANT_PROVISION_QUEUE`)

- **Per message ack and retry**: `handleTenantProvisionQueue` acks when there is nothing left to do and calls `message.retry({ delaySeconds })` with the wait stored in the catalog. The catalog decides whether an attempt is due, so an early or repeated message does nothing.
- Cloudflare Queues guarantees **at-least-once** delivery, never exactly-once — a message can be redelivered even after successful processing (e.g. an ack that doesn't land before a crash). Every consumer must be idempotent by design, not as an afterthought.
- This is exactly why `findProjectsByName()` runs before creating a Neon project: that `POST` is not safe to repeat blindly. An existing project is continued, not refused. Two projects with the same name stop the setup with `duplicate_projects`.
- `tenant-provisioning` runs with `max_batch_size: 1`, because one setup uses about half of the outside requests the Workers free plan allows per run. `max_retries: 10` is only spare room. Its dead letter queue has a consumer that alerts the operator and never changes a status.
- **One `queue()` handler serves every queue** (`src/worker/index.ts`), so it switches on `batch.queue`: `tenant-provisioning`, `tenant-provisioning-dlq`, `sms-send`, `sms-send-dlq`, `sms-sweep`. A new queue means a new `case` there, a producer binding and consumer block in `wrangler.jsonc`, a typed binding in `types.ts`, and `wrangler queues create <name>` before deploying.
- `Queue.sendBatch` takes at most 100 messages per call; chunk anything bigger (see `cron/sms-delivery-sweep.ts`).

## Cloudflare email (`OPERATOR_EMAIL`)

- A `send_email` binding, used only by `src/worker/lib/operator-alerts.ts` for emails to the operator. The recipient (`OPERATOR_ALERT_TO`, a secret) must be a verified destination address in Cloudflare, and the sender must match `allowed_sender_addresses` in `wrangler.jsonc`.
- A send that fails never fails the work it reports on. The 30 minute sweep sends it again.
- It is not for customer email.

## NextSMS (SMS provider, spec 0004) — `src/worker/lib/nextsms.ts`

- **Each tenant uses its own NextSMS account.** There is no ArdhiFlow wide token: the API token and webhook verify token live encrypted in that tenant's `sms_settings` row (`encryptSecret`, bound to `<orgId>|<purpose>|<keyId>`). Never log them, never put them in KV, never return the API token (admins see its last 4 characters only). `rotate:keys` re-encrypts them.
- **v2 API, Bearer auth.** Base URL from the `NEXTSMS_BASE_URL` var (`https://messaging-service.co.tz`), so local development can point at a mock. Always send `Accept: application/json`: without it NextSMS answers validation errors with a redirect instead of JSON.
- **Go through `createNextSmsClient`, never a raw fetch.** It returns typed results that separate `refused` (401, 422, other 4xx: nothing was sent, safe to fail) from `unknown` (network, timeout, 429, 5xx: it may have landed, never resend blindly).
- **`messageId` is a 64 bit number** in NextSMS JSON. Parse replies with `parseJsonKeepingIds`, which keeps it as a string; plain `JSON.parse` rounds it.
- **Limits:** `/text/multi` takes at most 500 messages; `/reports` at most 200 ids; `reference` at most 50 characters, no spaces. NextSMS refuses a whole request whose first message equals the first message of a request in the last 24 hours, which is why identical text goes through `/text/single` with many numbers.
- **The webhook never retries** and waits only 5 seconds: answer 200 first, do the database work in `waitUntil`, and rely on the 30 minute sweep (`queue/sms-sweep.ts`) for anything missed.
- **`/test/text/single` validates without sending or charging**; its `messageId`s are not real. It is how sender IDs are checked and how prices are estimated. Whether it returns a real `price`, and the exact `sentSince` format `/v2/logs` expects, were still unconfirmed at build (spec 0004 Follow-up).
- Map statuses only through `mapSendReplyStatus` (the send reply) and `mapReportStatus` (webhook and sweep). Final statuses (`DELIVERED`, `UNDELIVERED`, `FAILED`, `EXPIRED`) are never overwritten.

---

## Tailwind CSS v4 + shadcn/ui

- **No `tailwind.config.ts` exists or is needed** — Tailwind v4 uses CSS-first configuration via `@theme` blocks directly in `index.css`. Don't create a JS/TS config file; add new design tokens as CSS custom properties + a `@theme inline` alias instead (see `ui-tokens.md`).
- shadcn/ui style in use is **`radix-mira`** (`components.json`) — a newer registry style alongside the more common `new-york-v4`. It has at least one known upstream issue as of early 2026: `CommandDialog` in this style doesn't wrap its children in `<Command>`, which throws at runtime if you use `CommandInput` inside a `CommandDialog` without patching it locally. If you add command-palette-style UI, check for this before assuming a crash is your own bug.
- Three registries are configured (`components.json` → `registries`): the default shadcn registry, `@diceui` (diceui.com), and `@reui` (reui.io). `npx shadcn add <name>` resolves against whichever registry the component's namespace points to — check `ui-registry.md` first so you don't rebuild something already pullable.
- Icon library is locked to `lucide-react` project-wide (`iconLibrary: "lucide"`) — don't introduce a second icon set.

---

## Neon (serverless Postgres) + Drizzle ORM

- This project uses `drizzle-orm/neon-http` (via `@neondatabase/serverless`'s `neon()` HTTP client), not `drizzle-orm/neon-serverless` (WebSocket-based `Pool`/`Client`). HTTP is the right choice here because the Worker only ever needs single, non-interactive queries per request — no multi-statement session transactions. If a future feature genuinely needs an interactive transaction across multiple queries, that requires switching to the WebSocket driver for that code path, not assuming `neon-http` supports it silently.
- **Project-per-tenant, not schema-per-tenant or row-level multi-tenancy**: every org gets a dedicated Neon *project* (`tenant-{orgId}`), created via the Neon Management API (`lib/neon-api.ts`, keyed by `NEON_API_KEY`). The catalog DB is itself just another Neon project — the "control plane."
- Drizzle Kit config is intentionally split into two files — `drizzle.catalog.config.ts` and `drizzle.tenant.config.ts` — with matching npm scripts (`db:generate:catalog`, `db:migrate:catalog`, `db:generate:tenant`). Always generate/migrate against the correct config for the schema you're actually changing; running the wrong one is a common mistake with a two-schema setup like this.
- `drizzle-zod`'s `createInsertSchema(table)` is the only source of request-body validation schemas (see any file in `src/worker/routes/`) — never hand-write a parallel Zod schema for a table that already has a Drizzle definition; it will drift.
- Note the two schema-generation script names in `package.json`: `db:generate:tenant` passes `--name=init` (there's only ever one canonical tenant migration set generated fresh per schema change, applied to every tenant), whereas `db:generate:catalog` does not.

---

## TanStack Router (file-based) + TanStack Query

- File-based routing via `@tanstack/router-plugin`'s Vite plugin — the route tree is auto-generated into `src/client/routeTree.gen.ts`. Never hand-edit that file; add/remove files under `src/client/routes/` instead and let the plugin regenerate it.
- Pathless layout routes (prefixed with `_`, e.g. `_authed`, `_org`) are used for auth/org gating without adding a URL segment — `_authed` requires a signed-in Clerk session, `_org` (nested inside it) requires an active Clerk organization and renders the sidebar shell. Any new authenticated page goes under `_authed/_org/`.
- `RouterAuthContext` (`isSignedIn`, `orgId`, `getToken`) is threaded into the router via the `context` prop on `<RouterProvider>` in `main.tsx`, only after Clerk's `useAuth().isLoaded` resolves — route `beforeLoad` guards can rely on this context being fully resolved, never `undefined`, by the time they run.
- **Query keys carry the organization by themselves.** `router.tsx` sets `queryKeyHashFn` to `hashKeyForActiveOrg` (`lib/org-query-key.ts`), so `["contacts"]` is stored apart for each organization. Write keys without the org id, and do not set your own `queryKeyHashFn`.
- `_org/route.tsx` checks `workspace-status` in `beforeLoad`, so no loader below it runs until the workspace is ready. Put tenant requests in loaders or components under `_org`, never above it.
- TanStack Query's `staleTime` defaults to 30s globally (`router.tsx`) — don't override per-query without a specific reason.

---

## react-phone-number-input (+ `reui/phone-input.tsx` wrapper)

- The underlying value format is E.164 (`+255712000111`) — always store/compare phone numbers in this format, don't try to reformat or strip the `+` before persisting.
- The library ships its own `isValidPhoneNumber()` helper for real validation (checks against actual per-country number-length rules via `libphonenumber-js` under the hood). `add-edit-contact-form.tsx` currently validates phone fields with a **hand-rolled regex** (`PHONE_REGEX`) instead — this is looser than `isValidPhoneNumber()` (e.g. it won't catch a syntactically plausible but non-existent number). Worth switching to `isValidPhoneNumber()` for a correctness improvement, but that's a deliberate choice to make, not something to silently "fix" as a bug.
- Country flags are imported from `react-phone-number-input/flags` and rendered through the project's own `Combobox` primitive (not the library's bundled country-select UI) — this is why `reui/phone-input.tsx` exists as a wrapper rather than using the package's default export directly.

## reui `Stepper`

- Supports both controlled (`activeStep`/`onStepChange` props) and uncontrolled (internal state) usage, horizontal or vertical orientation, and per-step visual states (`active`/`completed`/`inactive`/`loading`) via `StepIndicators`.
- `add-edit-contact-form.tsx` is the first real usage in this codebase — treat it as the reference implementation for step composition (`StepperNav` + `StepperItem` + `StepperTrigger` for the step headers, `StepperPanel` + `StepperContent` for each step's field group) until a second usage establishes any variation.

## Billing SDK (`@billingsdk` registry, `components/billingsdk/`)

- Pulled from `https://billingsdk.com/r/{name}.json` (added to `components.json` registries in this merge). It's a component *registry* (like shadcn's own), not an npm package — there's no `billingsdk` entry in `package.json`; each component is copied into the repo via `npx shadcn add @billingsdk/<name>` the same way `@reui`/`@diceui` components are.
- **Not yet wired to anything** — `lib/billingsdk-config.ts` still holds the registry's own demo data (a "Liveblocks"-themed pricing config), and no route/nav references any billingsdk component. Before using these: replace the demo `plans`/`CurrentPlan` config with real ArdhiFlow subscription-plan data, and confirm the payment backend these should talk to (Charles has an existing PayPal Subscriptions integration pattern from other projects — check whether this billing UI is meant to sit on top of that or something new before wiring in real API calls).
- The suite covers: current-plan summary + cancel flow (`cancel-subscription-card`/`-dialog`), plan change (`update-plan-card`/`-dialog`), payment method selection (`payment-method-selector`, `payment-card`), and billing history (`invoice-history`). Each has a matching `*-demo.tsx` at `components/` root showing default usage with the placeholder config — delete the demo files once real integration replaces them, don't ship them as-is.

## PostHog (`posthog-js`)

- PostHog Self-driving is configured for this project (GitHub App integration, org-level AI data processing consent granted) with error tracking (`capture_exceptions: true`), a custom conversion funnel on the plot-creation flow, and GitHub Issues sync for `Charlitokenn/ardhi_flow`. Session replay and Support/Conversations were flagged as needing server-side toggle verification in the PostHog dashboard as of the last setup run — check `posthog-self-driving-report.md` at the repo root before assuming those are live.
- Client init is in `src/client/routes/__root.tsx`. Capture meaningful business events (`plot_created`, `plot_creation_failed`, etc.) via `usePostHog()`'s `capture()` on mutation success/error paths — this is what feeds the conversion-funnel monitoring, not a nice-to-have.

---

## Zod v4

- This project is on **Zod v4** (`^4.4.3`), which changed several APIs from v3 — most visibly, string-format validators moved to top-level functions: `z.email()`, not the v3-style `z.string().email()`. `add-edit-contact-form.tsx`'s `emailOptional` schema uses the correct v4 form (`z.email().safeParse(v)`) — follow that, not v3-era examples you might recall or find in older tutorials/blog posts.
- Both the server (`drizzle-zod`-generated schemas, via `@hono/zod-validator`) and the client (hand-written per-step schemas in complex forms) are on this same v4 — no version mismatch between the two, just no schema *sharing* between them (see `code-standards.md`).

## Electron + electron-builder (`apps/desktop`)

- The desktop app loads the web app **by URL** (dev server in dev, `VITE_WEB_APP_URL` when packaged). Don't try to bundle the SPA into the app with `loadFile`: relative `/api/*` calls and Clerk both break on `file://`.
- Under pnpm, nothing is hoisted: every desktop package declares `electron` itself, and `@ardhiflow/electron-versions` resolves the binary with `createRequire(...)('electron')` rather than `npx electron`. Template docs and upstream examples assume npm workspaces (`npm run -ws`, `@npmcli/map-workspaces`); don't copy those back in.
- electron-builder (26.x) collects third-party production deps through its pnpm-aware collector. Our own workspace packages are excluded from `node_modules/@ardhiflow/**` and re-added as `dist/**` + `package.json` only (see `electron-builder.mjs`).

## Version Lock

| Library | Locked Version | Reason |
|---------|---------------|--------|
| React | ^19.2.8 | Whole app assumes React 19 semantics (no legacy `use client` concerns since this is a plain SPA, but React 19-specific APIs may be used going forward) |
| Tailwind CSS | ^4.3.3 | v4's CSS-first config is structurally different from v3 — do not follow v3-era tutorials/config patterns |
| drizzle-orm | ^0.45.2 | `uniqueIndex().where()` (used for the "one active contract per plot" constraint) requires drizzle-orm >= 0.31 — don't downgrade below that |
| Hono | ^4.13.1 | RPC chaining pattern (`AppType = typeof routes`) verified against this major version's docs |
| wrangler | ^4.120.0 | `compatibility_date: "2026-08-01"` in `wrangler.jsonc` is pinned deliberately — bumping it can change Workers runtime behavior; treat as a considered decision, not a routine update |
