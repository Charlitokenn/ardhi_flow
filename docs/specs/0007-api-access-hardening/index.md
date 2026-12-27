# 0007. Harden the login and tenant checks on every API request

**Date**: 2026-12-27
**Status**: In Progress

## Summary

Every API request passes two checks: who you are, then which company database you may use. Those checks keep tenants apart today, but they handle failures badly, let a locked tenant in for up to 5 minutes, and let any member delete money records. This spec tightens the login check, stops storing database passwords in the shared cache, cuts access within 60 seconds, makes risky actions admin only, and gives every failure a clear answer. No database change is needed.

## Requirements

**User stories**:
- As the operator, I want a locked tenant to lose access quickly, so that a lock means something.
- As an organization admin, I want only admins to delete records or send campaigns, so that a mistake by one member cannot destroy money records or spend our SMS balance.
- As a member, I want to see only the actions I can use, and to see why something is not working, so that I know whether to wait or sign in again.

**Acceptance criteria**:

Login
- **AC-1**: A token is accepted only if its signature and dates are valid, its user id is present, its session is not `pending`, and its organization id looks like a real one (`org_` plus letters, digits or underscores). An unfilled template such as `{{org.id}}` is refused.
- **AC-2**: A token made for a web address that is not on the allowed list is refused with 401. A token with no web address in it (the mobile app) is accepted. The same rules apply to the online users socket.
- **AC-3**: If the login key is missing or cannot be read as a key, the API answers 500 `server_config`, never 401, and never calls Clerk over the network to work around it.
- **AC-4**: When the API answers 401, the web app gets a fresh token and tries once more. If that fails while Clerk still says the person is signed in, a "We could not confirm your sign in" screen appears with Try again and Sign out. The page never loops between sign in and the app.

Tenant access
- **AC-5**: After a tenant stops being `active`, no request that starts more than 60 seconds later reaches its database, from any Worker instance, queue or webhook.
- **AC-6**: No tenant connection string is written to KV (Cloudflare's shared cache), encrypted or not.
- **AC-7**: If the catalog cannot be read, the lookup is tried twice in total, each for at most 5 seconds. Then the API answers 503 `tenant_unavailable` with a `Retry-After` header. An expired connection is never reused.
- **AC-8**: When an open app gets `tenant_inactive` or `tenant_missing`, it switches to the workspace screen from spec 0006, without a page reload.
- **AC-9**: After a tenant's database password changes, the next request recovers by itself, as spec 0003 AC-10 requires.

Failures and logs
- **AC-10**: Every error raised by the middleware, or not handled by a route, is JSON with `error`, `code` and `requestId`. A database that cannot be reached is 503 `database_unavailable`, and a write is never repeated automatically.
- **AC-11**: Logs never contain query values, customer data, login tokens, webhook keys, URL query strings or connection strings.
- **AC-12**: Any request to `/api/party/*` that is not opening a socket gets 404 and does not wake a presence room.

Limits and roles
- **AC-13**: One user can make about 600 API requests a minute. Above that they get 429 `rate_limited` with `Retry-After: 60`. If the limiter itself fails, requests go through.
- **AC-14**: Only an organization admin can do the actions marked admin in the *Permissions* table. Anyone else gets 403 `admin_only` before anything is read or changed.
- **AC-15**: A follow up comment can be edited or deleted only by its author or an admin.
- **AC-16**: Actions a person's role does not allow are not shown at all: no faded control, no reason text, and nothing left for a keyboard or screen reader to reach. The same goes for edit and delete on another person's comment. Where a control also shows information, that information stays. (Changed 2026-12-27. Before, they were shown disabled with a reason.)
- **AC-17**: No create or edit request can set `isDeleted`. `createdBy` always comes from the login, never from the request.

Front door
- **AC-18**: The live app answers only at `https://app.ardhiflow.cc`. The `workers.dev` and preview addresses are off.
- **AC-19**: Automated tests cover both middlewares through the real Worker entry, and one test fails if a write route is missing from its permission list.

## Decision

**Chosen option**: Option 1: Harden the existing chain in place

Keep `clerkAuth()` then `tenantResolver()`, move the token rules into one shared function, replace the KV connection cache with a 60 second in memory one, and add a rate limit, an admin check and one error handler around them.

**Implementation skills**: none installed in this repo for this area. Read `context/library-docs.md` for the Clerk, Hono and Neon notes first.

## Rationale

Reasoning, evidence and options: see [rationale.md](rationale.md).

## Feature design

Paths are under `apps/web/src/worker/` unless they start with `src/client`.

**Data model**: no change to any table. No migration.

**Request order** for `/api/*` tenant routes:

1. Request log (path only, no query string) and `requestId`
2. `clerkAuth()`
3. `rateLimit()`
4. `tenantResolver()`
5. `requireAdmin()` where the *Permissions* table says so, placed before `zValidator`
6. The route

`/api/workspace-status` runs 1, 2 and 3 only, as spec 0006 allows. Webhooks and `/api/health` run 1 only.

### Login check

`verifySession(token, env)` in `middleware/clerk-auth.ts` is the only place that reads a Clerk token. `clerkAuth()` and `verifyPresenceConnection()` both call it. It returns `{ ok: true, userId, orgId, orgRole }` or `{ ok: false, code }`.

1. **Check the server's own setup.** `CLERK_JWT_KEY` must import as an RSA public key (Web Crypto `importKey`, `spki`, after removing the PEM header, footer and spaces). `CLERK_ALLOWED_ORIGINS` must hold at least one origin. Remember the result per key value in the Worker instance. Failure is `server_config`. This check is needed because Clerk's library reports an unreadable key as an invalid signature, the same as a forged token.
2. **Verify** with `verifyToken({ jwtKey })`. Do not pass `secretKey`, so it can never fall back to a network call.
3. **Check the web address** (`azp` claim) here, not with Clerk's `authorizedParties`. That option refuses tokens with no `azp`, which would lock out the mobile app. Present and not on the list means `invalid_token`.
4. **`sts` is `pending`** means `no_organization`.
5. **Read the organization** from `org_id` and `org_role`. If `org_id` is absent, fall back to Clerk's built in `o` claim: `o.id`, and `org:` plus `o.rol`. This keeps the app working if someone removes the custom claims in the Clerk dashboard. Then test the id against `^org_[A-Za-z0-9_]+$`. Absent or not matching means `no_organization`.

The `Authorization` scheme is matched without regard to case. Any other scheme counts as no token. Each refused token logs its Clerk `reason` and nothing else, so a wrong but readable login key shows up as a run of `token-invalid-signature`.

### Tenant lookup

`getTenantDbForOrg()` in `lib/tenant-db.ts` stays the only way to open a tenant. It changes like this:

- Replace the KV cache with a `Map` in the module: org id to `{ connectionString, expiresAt }`.
- `expiresAt` is 60 seconds after the moment **before** the catalog read started, so a slow read cannot stretch the window.
- Hold at most 500 entries. When full, drop the oldest.
- Store finished strings only. **Never share a pending promise between requests**: Workers does not allow one request to wait on another's network call. Two requests may both read the catalog, which is harmless.
- Store only `active` tenants. Never remember a refusal.
- Read the catalog through `readCatalog(env, fn)`, a new helper in `db/catalog.ts`. Each try builds its own Neon client with a fresh `AbortSignal.timeout(5000)`. Do not put a signal on the shared client from `getCatalogDb()`, because one timeout would then cancel every later query.
- If the failure is "unreachable" (defined under *Errors*), wait 200 ms and try once more. If that fails too, return `{ ok: false, reason: 'unavailable' }`. Any other catalog error is thrown and becomes `internal`. A decryption failure is not retried.
- Queries on a tenant's own database get no time limit, because cutting off a write leaves its result unknown.
- `refresh()` (spec 0003) drops the entry, reads the catalog again and stores the new value.
- Export `forgetTenant(orgId)`. The Clerk delete webhook calls it in place of the KV delete. It clears only the instance it runs in. The 60 seconds covers the rest.
- Remove `tenantCacheKey` and the unused `ctx` parameter from every caller.

`TENANT_CACHE` stays for the SMS webhook keys, the SMS balance and the test send counter, which hold no passwords.

Callers handle the new `unavailable` reason like this:

| Caller | On `unavailable` |
|---|---|
| `tenantResolver()` | 503 `tenant_unavailable` |
| `queue/send-sms.ts`, `queue/sms-sweep.ts` | Throw, so the queue retries. Never mark messages failed |
| `queue/send-sms.ts` dead letter handler | Retry with `delaySeconds: 300`, also for its other errors. Today it retries at once, so a short outage uses up all 3 tries |
| `routes/webhooks/nextsms.ts` | 503. The delivery sweep picks the report up later |

`GET /api/workspace-status` stops reading the cache and always reads the status from the catalog. Otherwise one Worker instance could say "ready" while another refuses. All its reads, including those in `/start` and `/retry`, go through `readCatalog()`. When the catalog is unreachable, including on the writes in those two routes, it answers 503 `tenant_unavailable`. Those writes are not repeated automatically, and pressing the button again is safe. The workspace screen then shows "We could not open your workspace. Try again shortly" with its Try again button.

### Errors

One helper, `apiError(c, status, code, message)`, and one `app.onError` in `index.ts`. The body is `{ error: <message for people>, code: <code below>, requestId }`. Some SMS routes put a code in `error` and the text in `message`. They keep that, and the web app acts only on `code`, which they never send.

| Code | Status | Message | When |
|---|---|---|---|
| `missing_token` | 401 | Please sign in | No bearer token |
| `invalid_token` | 401 | Your session is not valid | Bad signature, dates or web address |
| `no_organization` | 403 | Choose an organization first | No usable organization, or a pending session |
| `admin_only` | 403 | Only an admin can do this | Role check failed |
| `not_author` | 403 | Only the author or an admin can change this comment | Comment rule |
| `tenant_missing` | 404 | This workspace does not exist yet | No catalog row |
| `tenant_inactive` | 409 | This workspace is not available | Any status but `active`. The status itself is not returned |
| `rate_limited` | 429 | Too many requests. Wait a minute and try again | Limit reached |
| `server_config` | 500 | Something is wrong on our side | Login key, allowed addresses, keyring or decryption |
| `internal` | 500 | Something went wrong | Anything else unhandled |
| `tenant_unavailable` | 503 | We could not open your workspace. Try again shortly | Catalog unreachable |
| `database_unavailable` | 503 | Read: "We could not reach your data. Try again shortly". Write: "We could not confirm this was saved. Check before trying again" | Tenant database unreachable, from `app.onError` |

- Both 503 codes send `Retry-After: 5`.
- `app.onError` returns Hono's own `HTTPException` with its original status (malformed JSON stays 400), in the same JSON shape with code `bad_request` for 4xx.
- "Unreachable" is one function, `isDatabaseUnreachable(err)`, used here and by `readCatalog()`. Walk `cause` as `isDatabaseAuthError` does until a `NeonDbError` is found. It is unreachable when it has no `code` and either has a `sourceError` (failed connection or timeout) or its message starts with `Server error (HTTP status 5`. Checked against the installed driver on 2026-12-27. It has no status field, so test this function against the real driver with a stubbed `fetch`, so an upgrade cannot break it silently.
- An error with a Postgres code is `internal`.
- The read message is for `GET`, `POST /campaigns/audience-preview` and `POST /message-templates/preview`. Every other request gets the write message.
- Existing route errors keep their current shape. Adding codes to them is not part of this spec.

### Logs

- Replace Hono's `logger()` with a small one: method, path without the query string, status, time taken, `requestId`. Log `/api/webhooks/nextsms/:key` with the key masked, because that key is a secret.
- Cloudflare's own request logs hide parts of a URL that look like ids. Confirm that a real NextSMS webhook key is hidden there. If it is not, set `invocation_logs` to `false`.
- Add `safeErrorInfo(err)`: error class, Postgres code, constraint and table name. Never `message`, `detail` or `params`, because Drizzle puts the query values in its message.
- Use it in `app.onError` and in the two places in `durable-objects/tenant-presence.ts` that log a whole error.
- Set `observability.redact_query_string` to `true` in `wrangler.jsonc`. The installed Wrangler (4.127.1) does not know this field, so upgrade it within version 4 first and confirm the field is in its config schema.

### Permissions

`requireAdmin()` in `middleware/require-admin.ts` allows only `org:admin`. Every write route is listed here. A route not marked admin is open to any member of the organization.

| Routes | Who |
|---|---|
| `DELETE /payments/:id`, `DELETE /expenses/:id` | Admin |
| `DELETE /contacts/:id`, `/projects/:id`, `/plots/:id` | Admin |
| `POST /accounts`, `PATCH /accounts/:id`, `DELETE /accounts/:id` | Admin |
| `PATCH /contracts/:id`, `DELETE /contracts/:id` | Admin |
| `POST /campaigns/:id/send` | Admin |
| `PUT /company-settings`, `PUT /sms-settings`, writes on `/message-templates` except preview, `POST /workspace-status/retry` | Admin, as today, moved to `requireAdmin()` |
| `PATCH` and `DELETE /installments/:id/comments/:commentId` | Author or admin |
| `POST /campaigns/test-send` | Member, with today's hourly limit |
| `POST`, `PATCH`, `DELETE` on campaign drafts, `POST /campaigns/audience-preview`, `POST /message-templates/preview` | Member |
| `POST` and `PATCH` on contacts, projects and plots, bulk imports, `POST /contracts`, `/payments`, `/expenses`, `/installments/:id/comments`, `/workspace-status/start` | Member |

- `GET /sms-settings` keeps hiding its secrets from members.
- A comment with no `createdBy` can be changed only by an admin.
- The test for this table holds its own list: method, path, and one of `admin`, `author`, `member` or `public`. It compares that list with the write routes in `app.routes`, so a new route fails the test until someone lists it. It then calls every `admin` route as a member and expects 403. The Clerk and NextSMS webhooks are `public`.
- For comments, check in this order: not found (404), not a follow up comment (400), not the author (403).

**Fields the client may not set**: omit `isDeleted` from the create and edit schemas of contacts, projects, plots and accounts. Without this a member could still delete by editing. Omit `createdBy` from payments, expenses and contract edits. Payments and expenses set it from `c.get('userId')`. Unknown fields are dropped silently, as zod does today, so an older open tab keeps working.

### Rate limit

Cloudflare's rate limit binding, `API_RATE_LIMITER`, 600 per 60 seconds, keyed by user id. It is approximate and counts separately in each Cloudflare location. That is enough to stop a runaway script. It is not a billing or security quota.

### Presence socket

- Before the party middleware, answer 404 to any `/api/party/*` request whose `Upgrade` header is not `websocket`. The library's own `onBeforeRequest` hook is not enough, because short or unknown paths never reach it.
- `verifyPresenceConnection()` uses `verifySession()`, then its existing room and tenant status checks.
- The token stays in the socket's URL, because browsers cannot set headers on a socket. It lives 60 seconds, and *Logs* keeps it out of our logs.

### Web app

- **`src/client/lib/api.ts`**: on 401, call `getToken({ skipCache: true })` and send the request once more. This is safe for writes, because a 401 is answered before any route runs. If there is no token, go to `/sign-in` as today. If the second answer is also 401, report a session problem and do not redirect.
- **Session problem screen**: shown by `main.tsx` in place of the router. "We could not confirm your sign in", with Try again (reloads) and Sign out (Clerk `signOut`, then `/sign-in`).
- **`tenant_inactive`, `tenant_missing`**: invalidate the `workspace-status` query for the current organization. The layout then shows the screen from spec 0006. Match on `code`, since other routes also use 409 and 404.
- **`rate_limited`, `tenant_unavailable`, `database_unavailable`**: show the server's message as a toast with a fixed id per code, so repeated failures show one toast. `api.ts` then throws an error marked as already shown, and a shared `toastError()` skips those. Use it in the grids that delete in bulk, which otherwise show one toast per row.
- React Query does not retry `rate_limited` or any 4xx answer.
- Read the body from `response.clone()`, so the caller can still read it.
- Keep `api.ts` free of imports from `router.tsx` (they would form a loop). `main.tsx` registers the two handlers.
- **`useIsAdmin()`**: `has({ role: 'org:admin' })` from Clerk. Replace the two places that already do this by hand.
- **Hidden actions**: leave out what the person's role does not allow. Decide with `useIsAdmin()`, and do not render the control.

  | Place | What a member sees |
  |---|---|
  | Row menus on contacts, projects and transactions | No Delete, and no separator line above it |
  | Row menu on contracts | Only View. Edit and Delete are gone |
  | Plot rows | No delete button |
  | Bulk bar on those five tables | No Delete, and no separator before it. Export stays, so the checkboxes stay |
  | Last step of a campaign | No Send Campaign. The "Review & Send" title, the warnings and the other buttons stay as they are. Add no new text or button |
  | Another person's comment | No actions button at all (`useAuth().userId` against the comment's `createdBy`). Admins and the author still get it |
  | Active switch on message templates | A plain Active or Inactive badge, because the state is still useful to know |
  | New Template on the message templates page | No button. Today a member can fill in the whole form, then the save is refused |
  | Organization name in the sidebar | The same logo, name and slogan in the same layout, but not a button: no hover look, no click, no keyboard focus. Use `SidebarMenuButton asChild` around a `div`, without the `DropdownMenu`. The "Unauthorized" toast goes away |

  - If nothing is left in a menu or a bulk bar, leave out its button or its checkboxes too.
  - Until Clerk has loaded, treat the person as a member, so an action never appears and then vanishes.
  - Controls that are off for another reason keep today's look: a save in progress, a form not filled in, a row being edited. So do sentences that explain a screen, such as "Ask an org admin to connect your NextSMS account".
  - For admins nothing changes. Contract Edit ("coming soon") and Delete (always refused, spec 0005) stay as they are. Bank accounts have no screen yet.
  - If a role changes while the app is open and a request is refused with `admin_only`, show the server's message, "Only an admin can do this", as one toast. Add the code to the ones `src/client/lib/api.ts` already shows itself (fixed id per code, `ShownApiError`). Today most screens only say "Failed to delete".
  - This replaces the "Only admins can manage organization settings" toast in spec 0001 and the disabled Active switch in the verify steps of spec 0002. In spec 0004, the Send button and its low balance rule (AC-10) now concern admins only.
  - Remove what this replaces: `reusable-guarded-action.tsx` and its test, `useAdminOnlyReason()`, and `deleteDisabledReason` on `TableActionBar`.

The shared mobile client (`packages/api-client`) needs no change. It has no redirect, so it cannot loop.

**Value sourcing**:

| Action | Value | Source |
|---|---|---|
| Any request | User, organization, role | Verified Clerk token, through `verifySession()` |
| Any request | Allowed web addresses | `CLERK_ALLOWED_ORIGINS` |
| Any request | `requestId` | `cf-ray` header, or `crypto.randomUUID()` when absent |
| Tenant lookup | Status and connection | Catalog `tenant_projects`, or the in memory copy under 60 seconds old |
| 429 answer | Wait time | Fixed at 60, the limiter's period |
| Comment rule | Author | `contract_events.created_by`, compared with the token's user id |
| Database error text | Read or write | Request method, with the two preview routes counted as reads |
| Payment, expense | `createdBy` | The token's user id |
| Hidden action | Is this person an admin | Clerk's `has()` in the browser. The API decides again |
| Comment actions | Is this person the author | `useAuth().userId` against the comment's `createdBy`. The API decides again |
| Workspace screen | State | Catalog, through `GET /api/workspace-status` |

**Key invariants**:
- The organization id comes only from a verified token, a catalog lookup, or a queue message we wrote.
- A failure to check never becomes permission to enter. The rate limiter is the one exception.
- The browser hides nothing the API does not also refuse.
- Only `lib/tenant-db.ts` holds a decrypted connection, only in memory, for at most 60 seconds.

**Security model**: two roles, `org:admin` and `org:member`, both from Clerk. Any other role counts as a member. A removed member or demoted admin can keep their old access until their token expires, up to about 60 seconds. The data includes names, phone numbers and payments, so logs must follow AC-11.

**Configuration required**:
- `CLERK_ALLOWED_ORIGINS`: comma separated origins. `https://app.ardhiflow.cc` in `wrangler.jsonc`, `http://localhost:5173` in `.dev.vars`.
- `API_RATE_LIMITER`: `ratelimits` entry in `wrangler.jsonc`, `namespace_id` `"7001"`. Confirm no other Worker in the account uses that id.
- `workers_dev: false`, `preview_urls: false`, and a `routes` entry for `app.ardhiflow.cc` with `custom_domain: true`.

**Critical test scenarios**:
- A signed token reaches a route with the right tenant client, verifies **AC-1**, **AC-19**
- Wrong web address refused, no web address accepted, pending session refused, verifies **AC-1**, **AC-2**
- Unreadable and missing login keys both answer 500 with no network call, verifies **AC-3**
- Tenant locked after being remembered: allowed at 59 seconds, refused at 61, verifies **AC-5**
- Catalog down with a remembered tenant, then with an expired one: works, then 503 after two tries, verifies **AC-7**
- A failed insert with a customer name in it: 503, one attempt, and no name in the captured logs, verifies **AC-10**, **AC-11**
- A member deletes a payment: 403 and the row is still there, verifies **AC-14**
- A member opens each place in the *Hidden actions* table: the control is not in the page. An admin still finds it, verifies **AC-16**
- A member edits a contact with `isDeleted: true`: the contact stays, verifies **AC-17**
- The API keeps answering 401 while Clerk says signed in: the screen shows, with no redirect, verifies **AC-4**

## Build plan

Ordered as Tracer Bullet: task 1 to 4 prove one thin path from the catalog to the screen, then later tasks thicken it.

**Slice 1: a locked tenant is cut off, end to end**
1. [x] Add `apiError`, `app.onError`, `requestId` and `safeErrorInfo`, satisfies **AC-10**, **AC-11**
2. [x] Replace the KV connection cache with the 60 second in memory one, with the timed retry, `forgetTenant` and `refresh`. Update every caller, satisfies **AC-5**, **AC-6**, **AC-7**, **AC-9**
3. [x] Make `GET /api/workspace-status` always read the catalog, and switch the open app to the workspace screen on the two tenant codes, satisfies **AC-8**
4. [x] Test both middlewares through the Worker entry with real signed tokens, satisfies **AC-19**. Vitest runs in Node, so mock `hono-party` and `durable-objects/tenant-presence`, sign tokens with a throwaway RSA key, and stub `fetch` for Neon. Update `workspace-status.test.ts`, which relies on the KV cache and a mocked `verifyToken`

**Slice 2: login**
5. [x] Build `verifySession()` with the setup check, and use it in `clerkAuth()` and presence, satisfies **AC-1**, **AC-2**, **AC-3**
6. [x] Add the single retry, the session problem screen and the shared toasts, satisfies **AC-4**, **AC-10**
7. [x] Close requests to `/api/party/*` that are not sockets, and replace the request logger, satisfies **AC-11**, **AC-12**

**Slice 3: permissions**
8. [x] Add `requireAdmin()`, apply the *Permissions* table, and add its test, satisfies **AC-14**, **AC-19**
9. [x] Add the comment rule, and drop `isDeleted` and `createdBy` from client input, satisfies **AC-15**, **AC-17**
10. [x] Add `useIsAdmin()` and the disabled actions with reasons, satisfies the first version of **AC-16**. Task 14 replaces it

**Slice 4: limits and front door**
11. [x] Add the rate limit binding and middleware, satisfies **AC-13**
12. [x] Set the addresses and log settings in `wrangler.jsonc`, following the *Migration plan*, satisfies **AC-11**, **AC-18**
13. [x] Update the text of `tenant:admin lock` (`scripts/lib/tenant-admin-actions.ts` says 5 minutes) and the docs: `AGENTS.md` and `apps/web/AGENTS.md` (KV, permissions), both runbooks (60 seconds in place of 5 minutes, no KV copy), `SCAFFOLD_NOTES.md`, `context/architecture.md`, `context/library-docs.md`, the progress tracker and the UI registry, satisfies **AC-5**, **AC-6**, **AC-18**

**Slice 5: hide instead of disable** (added 2026-12-27)
14. [x] Hide the actions in the *Hidden actions* table, show the `admin_only` toast from `api.ts`, and remove the code it replaces. Change the tests that expect a reason, and add a member and an admin test for every row of the table, including the bulk bar with and without Delete, satisfies **AC-15**, **AC-16**
15. [x] Update the rule in `apps/web/AGENTS.md` and `context/ui-registry.md`, which both say a blocked action stays visible, satisfies **AC-16**

## Migration plan

**Strategy**: change in place, in two deploys. No data moves.

**Phases**:
1. **Before anything**: in Clerk, check that the webhook endpoint uses `https://app.ardhiflow.cc/api/webhooks/clerk`. For each tenant with SMS set up, check that the NextSMS callback uses the same address. The settings page builds that address from whichever one the admin was using, so an old `workers.dev` callback is possible. Correct any that differ.
2. **Deploy 1**: tasks 1 to 11. Make sure `CLERK_ALLOWED_ORIGINS` ships in the same deploy, because the API refuses to run without it. Sign in as an admin and as a member. Old connection entries in KV expire within 5 minutes.
3. **Deploy 2**: task 12. Confirm the app and both webhooks still work, and that the `workers.dev` address no longer answers.

**Rollback**: roll the Worker back to the previous version. For deploy 2, also turn the addresses back on in the Cloudflare dashboard. No data needs undoing.

**Risks**: a webhook still pointing at `workers.dev` fails silently after deploy 2. The desktop app (`VITE_WEB_APP_URL`) and the mobile app (`EXPO_PUBLIC_API_URL`) must be built with `https://app.ardhiflow.cc`. Check both before deploy 2.

## Consequences

**Positive**:
- Locking a tenant takes effect within 60 seconds, not 5 minutes.
- Database passwords leave the shared cache. This settles scope feature 19.
- The connection cache no longer uses KV's daily allowance of 1,000 writes.
- A server fault no longer looks like a bad login.

**Negative / tradeoffs**:
- The catalog is read more often: about once a minute for each active tenant in each Worker instance. Its Neon compute will sleep less.
- If the catalog is down for more than a minute, everyone stops. You chose this over letting a locked tenant in.
- Members who delete records today lose that ability, so tell your customers before deploy 1.
- Preview addresses can no longer be used to try a build.
- A member is not told that a hidden action exists, so they may ask you where it is. You chose a cleaner screen over that hint.

**Neutral**:
- The 6 minute wait in `tenant:admin restore` is now longer than it needs to be. It stays as it is, because it is still safe.

## Follow-up

- [ ] Rerun the emergency drill in spec 0003 after task 2, since the recovery path changes.
- [ ] Email or page the operator on `server_config`: belongs to scope feature 16.
- [ ] Finer roles (accountant, sales agent) need their own spec if two roles stop being enough.
- [ ] Money records are still deleted for good, now only by admins. Reversal and an audit trail belong to the payments spec.
- [ ] Limit request body size and page the long lists: scope feature 26.
