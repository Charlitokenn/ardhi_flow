# Verify: API access hardening · spec 0007 · updated 2026-12-27
_Steps derived from spec 0007 acceptance criteria and its Value sourcing table. `/check verify` runs these; `/test` locks the durable ones._

Before you start: put `CLERK_ALLOWED_ORIGINS=http://localhost:5173` in `apps/web/.dev.vars`. You need one admin and one plain member in the same throwaway organization. Do the lock and outage steps on a local Worker with a Neon branch of the catalog, never on the live one.

## UI / manual
- [x] Sign in as an admin and open contacts, projects, contracts and payments → everything loads as before → AC-1, value: user, organization, role
- [x] In the browser console, make every API call answer 401 (a local override or a wrong `CLERK_ALLOWED_ORIGINS`) and reload → "We could not confirm your sign in" shows with Try again and Sign out, and the address never jumps between sign in and the app → AC-4, value: allowed web addresses
- [x] On that screen press Sign out → you land on the sign in page → AC-4
- [ ] With the app open, lock the organization with `tenant:admin lock` → within 60 seconds the workspace screen replaces the page, without a reload → AC-5, AC-8, value: status and connection, workspace screen state
- [x] Unlock it and press the button on the screen → the app opens again → AC-8
- [ ] Reset the tenant's database password with `npm run rotate:keys -- --emergency --org-id <org>`, then use the app → no error shows → AC-9
- [x] Point `CATALOG_DATABASE_URL` at a closed port and open the app → "We could not open your workspace. Try again shortly" with Try again, and one message, not a stack of them → AC-7, AC-10
- [ ] As a member, open the row menu on contacts, projects, transactions and contracts → there is no Delete (and no Edit on contracts), and no leftover line → AC-16, value: is this person an admin
- [ ] As a member, select rows on each table, and open the plots of a project → the bar has Export but no Delete, and plot rows have no delete button → AC-16
- [ ] As a member, move through those screens with the keyboard → nothing hidden takes focus → AC-16
- [ ] As a member, look at message templates and the organization name in the sidebar → a badge in place of the switch, no New Template button, and the name is not a button → AC-16
- [ ] As an admin with a table open, have your role changed to member in Clerk, then press Delete before the page updates → one toast, "Only an admin can do this", and the record stays → AC-14, AC-16
- [ ] As an admin, open the same places → every action is there and works → AC-16
- [ ] As a member, go to the last step of a campaign → there is no Send Campaign, and Save draft works → AC-14, AC-16
- [ ] As a member, open a comment you wrote → edit and delete work; look at one written by someone else → it has no actions button → AC-15, value: comment author
- [ ] As an admin, delete a contact, edit a contract and change someone else's comment → all work → AC-14, AC-15
- [x] As a member, record a payment and an expense → `created_by` in the database is your own user id → AC-17, value: `createdBy`
- [ ] Two people open the app → both show in the online list → AC-2, AC-12

## Commands
- [ ] `pnpm -F @ardhiflow/web test` → all pass, the 44 database tests are skipped → AC-1 to AC-4, AC-7, AC-8, AC-10 to AC-17, AC-19
- [x] `pnpm -F @ardhiflow/web build` → passes → all
- [x] Call `/api/contacts` with a token whose `azp` is another site → 401 `invalid_token`; with no `azp` → accepted → AC-2
- [x] Put a broken `CLERK_JWT_KEY` in `.dev.vars` → 500 `server_config`, not 401 → AC-3
- [x] As a member, send `DELETE /api/payments/<id>` → 403 `admin_only`, and the payment is still there → AC-14
- [x] As a member, send `PATCH /api/contacts/<id>` with `{"isDeleted": true}` → the contact is still in the list → AC-17
- [x] Send 650 requests in a minute with one token → about 600 pass, then 429 `rate_limited` with `Retry-After: 60` → AC-13, value: wait time
- [x] `curl -i <app>/api/party/tenant-presence/<org>` → 404, no presence room starts → AC-12
- [x] Stop the tenant database, then load a list and save a record → 503 `database_unavailable` both times, the wording fits a read and a write, and the write was sent once → AC-10, value: read or write
- [x] List the keys in the `TENANT_CACHE` KV namespace a few minutes after the deploy → no connection strings → AC-6

## Live, after deploy 1
- [x] Take the `requestId` from an error answer and search the Cloudflare logs → you find that request → AC-10, value: `requestId`
- [x] Read a few minutes of logs → no names, phone numbers, tokens, query strings or connection strings → AC-11
- [ ] Find a NextSMS delivery report in Cloudflare's own request logs → the key in its address is hidden. If it is not, set `invocation_logs` to `false` in `wrangler.jsonc` → AC-11

## Live, after deploy 2
- [ ] Open the `workers.dev` address and a preview address → neither answers → AC-18
- [ ] Open `https://app.ardhiflow.cc`, send a Clerk test webhook and a test SMS → all three work → AC-18
