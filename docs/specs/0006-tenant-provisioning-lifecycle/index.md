# 0006. Make the tenant provisioning lifecycle recover, limit and clean up

**Date**: 2026-12-27
**Status**: In Progress

## Summary

Setting up a new customer's database works today only when nothing goes wrong. This spec gives every customer a saved status from the first moment, so a failed setup picks up where it stopped, waits longer between tries, and emails you if it still fails. Customers see a clear setup screen, each person gets one organization before you must approve more, and a deleted organization is locked at once and kept for 30 days. No automatic code can ever delete a customer database: you run that command yourself.

## Requirements

**User stories**:
- As a new customer, I want to see that my workspace is being set up, so that I do not land on a page full of errors.
- As a customer admin, I want to try again when setup fails, so that a short outage does not lock me out.
- As the operator (you), I want to be told about failures, held organizations and deletions that are due, so that nobody waits unnoticed.
- As the operator, I want limits on new organizations and a safe delete process, so that my Neon projects and my customers' records are protected.

**Acceptance criteria**:

*Setup and recovery*
- **AC-1**: A person's first organization reaches `active` with no action from anyone, and the customer goes from the setup screen to the dashboard by themselves.
- **AC-2**: When an attempt stops at any step after the Neon project exists, the next attempt reuses that project, applies only the missing migrations, and finishes. One organization never ends with two projects.
- **AC-3**: Two messages for the same organization handled at the same moment create one project. The same message delivered again after success changes nothing.
- **AC-4**: A failed attempt is retried 5 times, after 30 seconds, then 1, 4, 10 and 15 minutes. If the sixth attempt fails or crashes, the status becomes `failed`. Duplicate messages never bring an attempt forward.
- **AC-5**: A setup left behind by a crash or a lost queue message is picked up again within 60 minutes with no action from anyone.
- **AC-6**: If Clerk's `organization.created` message never arrives, the setup screen starts the setup itself, under the same limits as AC-11 and AC-12.

*Customer screen*
- **AC-7**: Until the status is `active`, every page inside the organization area is replaced by a full page screen for that status. No tenant data request is sent before then.
- **AC-8**: The failed screen says setup did not finish and that you have been told, and shows `support@ardhiflow.cc`. Admins see Try again. Other members are asked to wait. No technical detail is shown.
- **AC-9**: Try again works at most once every 10 minutes and 3 times in any 24 hours. A blocked press says when it will work again. A member who is not an admin gets 403 from the server.
- **AC-10**: The held screen says the organization is being reviewed. The refused screen says it was not approved. Both show the contact and neither gives the reason.

*Limits*
- **AC-11**: If the creator already has an organization whose status is anything except `refused` or `deleted`, a new one becomes `held` and no Neon project is created.
- **AC-12**: Once 10 organizations have been let in automatically in the last 24 hours, the next one becomes `held`. Requests arriving together cannot slip past either limit.
- **AC-13**: The operator command lists held organizations and can approve one (setup then runs) or refuse one.

*Alerts*
- **AC-14**: You get one email when an organization becomes `failed`, and one when it becomes `held`. If the first attempt is rejected by Neon as unauthorized (401 or 403), you get an email at once, while the retries go on.
- **AC-15**: An alert that could not be sent is tried again by the next sweep, and never blocks or fails the setup itself.

*Deletion*
- **AC-16**: When Clerk reports `organization.deleted`, the tenant becomes `pending_deletion`, its cached connection is cleared, and `delete_after` is set 30 days ahead. Access normally stops within about a minute, and always within 6 minutes. This includes the open connection that shows who is online.
- **AC-17**: A late or repeated `organization.created` message for a deleted organization creates nothing. A repeated delete message does not move `delete_after`.
- **AC-18**: When `delete_after` passes, you get an email. Until you act, you get one summary a week.
- **AC-19**: Only the operator command deletes a Neon project. It refuses before `delete_after`, asks you to type the organization's name, then clears the connection details and leaves a `deleted` marker row. A purge that stopped halfway can be run again and finishes.
- **AC-20**: The restore command attaches a kept database to a new organization, with all records and SMS settings readable. If the new organization already has a database holding any contact, project or account, it stops and changes no data. A restore that stopped halfway can be run again and finishes.
- **AC-21**: The operator can lock a tenant whose organization is already gone from Clerk (first use: Rare Designs), and can unlock one locked by mistake while its organization still exists in Clerk.

*Records*
- **AC-22**: Renaming an organization in Clerk updates `orgs.name`.
- **AC-23**: Key rotation, migration fan out and the seed scripts skip rows with no stored connection, and still work for every other row.

## Decision

**Chosen option**: Option 1: a saved state machine in the catalog, on the existing queue.

`tenant_projects` holds one row per organization from the moment we hear of it. Every change of status goes through one shared module, and a lease (a short lived claim on the row) lets only one worker set up an organization at a time.

## Rationale

Reasoning and options: see [rationale.md](rationale.md).

## Feature design

### Data model (catalog database only)

`tenant_projects`: primary key `id`, unique `org_id`, one row per Clerk organization.

| Field | Type | Change |
|---|---|---|
| `neon_project_id` | text, unique | drop NOT NULL |
| `encrypted_connection_string` | text | drop NOT NULL |
| `status` | `provisioning_status` enum | add `held`, `refused`, `pending_deletion`, `deleted` |
| `created_by_user_id` | text, nullable | new, indexed. Clerk user id |
| `attempts` | integer, not null, default 0 | new. Attempts in the current round |
| `lease_token` | text, nullable | new |
| `lease_expires_at` | timestamptz, nullable | new |
| `last_error` | text, nullable | new. A fixed code such as `neon_create_project_401` |
| `held_reason` | text, nullable | new. `person_limit`, `daily_limit` or `creator_unknown`. Kept after approval |
| `next_attempt_at` | timestamptz, nullable | new. No attempt starts before it |
| `status_changed_at` | timestamptz, not null, default now | new. Moves only when `status` changes |
| `restore_paused_at` | timestamptz, nullable | new. Set while a restore has paused this tenant |
| `delete_after` | timestamptz, nullable | new |

`orgs`: 0 or 1 per tenant row, matched on `clerk_org_id`. No schema change.
`provisioning_events`: many per organization, matched on `org_id`. No schema change. It stays the history, and also records `manual_retry`, `alert_sent` (with the kind of alert) and `deletion_reminder_sent`. Counts and reminders read these events, so for these three the write must succeed. It is not best effort like the log entries.

`neon_project_name` (`tenant-{orgId}`) and `r2_prefix` (`tenants/{orgId}/`) are known up front, so they are filled when the row is created. No tenant database changes.

### State transitions

| From | To | Trigger |
|---|---|---|
| no row | `pending` or `held` | Admission: Clerk webhook, or the setup screen when the webhook is missing |
| no row | `deleted` | `organization.deleted` for an organization we never saw |
| `held`, `refused` | `pending` | Operator approves |
| `held` | `refused` | Operator refuses |
| `pending` and due, or `provisioning` with an expired lease | `provisioning` | A worker claims the lease and `attempts` is under 6; it goes up by 1 |
| `provisioning` | `active` | All steps done |
| `provisioning` | `pending` | Attempt failed, retries remain |
| `pending`, `provisioning` | `failed` | Sixth attempt failed, or a claim finds `attempts` already at 6 after a crash |
| `failed` | `pending` | Try again, or operator retry; `attempts` goes back to 0 |
| `active` | `suspended` and back | By hand as today, or a restore pause (`restore_paused_at` set). Restore only ends its own pause |
| any except `deleted`, with no project and `attempts` = 0 | `deleted` | `organization.deleted`, or operator lock |
| any other except `pending_deletion`, `deleted` | `pending_deletion` | `organization.deleted`, or operator lock |
| `pending_deletion` | `active`, or `pending` if setup never finished | Operator unlock |
| `held`, `failed`, `pending`, `active` | `active` | Restore attaches a kept database to it |
| `pending_deletion` | `deleted` | Operator purge, or restore into an organization that had no project |

A delete or lock leaves the lease fields as they are, so a setup in progress can still save the project id it just created.

### Admission

One `db.batch()` (a single transaction):
1. `pg_advisory_xact_lock` on a fixed key (a lock that makes admissions run one after another).
2. Insert the row with `ON CONFLICT (org_id) DO NOTHING`. The status is worked out inside the insert:
   - creator missing: `held`, `creator_unknown`
   - creator has another row not in `refused` or `deleted`: `held`, `person_limit`
   - 10 or more rows with `created_at` in the last 24 hours and no `held_reason`: `held`, `daily_limit`
   - otherwise `pending`, with `next_attempt_at` set to now
3. Upsert the name in `orgs`.

Then, if the row is `pending`, due and has no lease, send the queue message. If sending fails, the webhook answers 500 so that Clerk sends again. An extra message is harmless because of the claim rules below.

### One setup attempt

Runs in the queue consumer, and in the operator command, through the same function. Migrations are passed in, because the Worker bundles them and the script reads them from disk.

1. **Claim**: one conditional `UPDATE ... RETURNING` sets `provisioning`, a random `lease_token`, and `lease_expires_at` 10 minutes ahead. It needs `next_attempt_at` to have passed and `attempts` to be under 6. If nothing comes back:
   - `attempts` is 6 and no lease is live: set `failed`, alert, ack.
   - due within the next 60 seconds: retry with the time that remains.
   - anything else: ack. Either the message that set the schedule is still on its way, or the sweep covers it.
2. **Check the keyring** before touching Neon, so a bad key cannot leave a project behind.
3. **Find the project**: use `neon_project_id` if set. Otherwise look for the exact name `tenant-{orgId}`. None: create it. One: use it. More than one: stop with `duplicate_projects`.
4. **Save `neon_project_id` at once**, matched on `lease_token` whatever the status, so a delete that lands in the middle still knows the project.
5. **Get the connection string**: from the create response, or for an existing project from `getDefaultBranchId`, `getTenantDatabase` and `getConnectionUri` (already in `neon-api.ts`). The password is not reset.
6. **Wait until it answers**: `select 1`, up to 5 tries, 3 seconds apart.
7. **Apply missing migrations** with `applyPendingMigrations`.
8. **Finish**: write the encrypted connection string, `schema_version` and `active`, and clear the lease and `last_error`, only where `lease_token` matches and the status is still `provisioning`. If no row matches, stop quietly.

On failure, only where `lease_token` matches and the status is still `provisioning`: store the error code, release the lease, then set `pending` with `next_attempt_at` and call `message.retry({ delaySeconds })`, or set `failed`, alert and ack. The count is `attempts` in the database, not the queue's own.

Limits that must hold:
- Every Neon API call times out after 20 seconds, and each migration after 60. No step starts after 5 minutes, so an attempt always ends before its 10 minute lease.
- `max_batch_size` for `tenant-provisioning` drops from 5 to 1. The Workers free plan allows 50 outside requests per run, and one setup uses about 25 with 10 migrations. A test fails when the migration count would push it past 45.
- `max_retries` rises to 10, as spare room only.

### API surface

| Endpoint | Method | Inputs | Outputs | Auth | Key errors |
|---|---|---|---|---|---|
| `/api/webhooks/clerk` | POST | signed Clerk event | `received` | Svix signature | 400 bad signature, 500 so Clerk retries |
| `/api/workspace-status` | GET | none | `state`, `canRetry`, `retryAvailableAt` | session with organization | 401, 403 |
| `/api/workspace-status/start` | POST | none | same as GET | session with organization | 404 not in Clerk, 502 Clerk unreachable |
| `/api/workspace-status/retry` | POST | none | same as GET | `org:admin` | 403, 409 not `failed`, 429 with `retryAvailableAt` |

`state` is one of: `missing`, `setting_up` (`pending`, `provisioning`), `ready` (`active`), `failed`, `held`, `refused`, `unavailable` (`suspended`, `pending_deletion`, `deleted`).

The Clerk webhook handles three events: `organization.created`, `organization.updated` (name only) and `organization.deleted`.

The status routes are registered in `src/worker/index.ts` before the `authed` app, so `tenantResolver()` never runs for them, and are chained into `routes` so that `AppType` includes them and the typed client can call them.

**Operator command**: `pnpm -F @ardhiflow/web tenant:admin <action>`

| Action | Does |
|---|---|
| `list` | Shows held, failed, stuck and due tenants |
| `start --org-id` | Admits an organization that has no row, reading it from Clerk |
| `approve --org-id`, `refuse --org-id` | Decides a held organization. Approve then runs the setup |
| `retry --org-id` | Restarts a failed setup. Does not count toward the customer's 3 |
| `lock --org-id` | Same as a Clerk delete, after you type the name. Refuses if the organization still exists in Clerk, unless `--force` |
| `unlock --org-id` | Undoes a lock while the organization still exists in Clerk. Applies missing migrations first, and stops if the SMS secrets do not open for this organization (finish the restore instead) |
| `restore --from --to` | Attaches a kept database to a new organization |
| `purge --org-id` | Deletes a due Neon project after you type the name, or the organization id if no name is stored |
| `sync` | Fills missing `created_by_user_id` and stale names from Clerk |

The command runs on your computer, so it cannot reach the Worker's cache or queue:
- `start`, `approve` and `retry` set `pending`, then run the setup right there. If that attempt fails, the sweep carries on with the rest, so those waits round up to the next half hour.
- `lock` cannot clear the cache, so access ends when the cached copy expires, within 5 minutes.

**Purge**: after you type the name, claim the lease and check the status and `delete_after` again. Then search Neon for the exact name `tenant-{orgId}` as well as the saved project id, show you every match, and delete them. This also finds a project whose id was lost in a crash. Skip any project that another row points to. A 404 from Neon counts as already deleted. Last, write the `deleted` marker.

It replaces `provision:tenant`, whose script is removed (it searched for the wrong project name). The actions are thin wrappers over `tenant-lifecycle.ts`, so the later admin portal calls the same functions.

### Restore, step by step

1. Check that `--from` is `pending_deletion` with a stored connection. Check that `--to` exists in Clerk and is `held`, `failed`, `pending` or `active`, or is `suspended` with `restore_paused_at` set (an earlier restore that stopped).
2. Claim the lease on both rows, or stop. Renew it every 2 minutes while the command runs. After a crash, a rerun waits for it to expire.
3. If `--to` is `active`: set it to `suspended` and set `restore_paused_at`. Whether this is a first run or a rerun, wait until 6 minutes after `restore_paused_at`. That outlasts the 5 minute connection cache, so nobody can write to the database being swapped out.
4. If `--to` has a database, count its `contacts`, `projects` and `accounts`, soft deleted rows included. Any row: end the pause and stop. A `--to` that failed before its tables existed counts as empty.
5. Apply missing migrations to the kept database, since locked tenants are skipped by the fan out.
6. Encrypt the SMS secrets in `sms_settings` again for the new organization id, which they are tied to. A rerun accepts values already converted.
7. In one interactive transaction, lock both rows with `SELECT ... FOR UPDATE` and check that both leases are still ours and both statuses are what we left. If not, roll back and stop, so a delete that arrived during the pause wins. Then clear the unique fields on both rows and move the project id, name, region, connection string (encrypted again for the new id), `schema_version`, `r2_prefix` and `sms_webhook_key` to `--to`. Set it `active` and clear the pause. `--from` takes the other database, with its connection string encrypted again for the `--from` id, and a fresh 30 days, or becomes `deleted` if there was none.

### Sweep and alerts

The existing 30 minute cron also runs `tenant-lifecycle-sweep`, separately from the SMS sweep, so neither can break the other. It:
- queues again any `pending` row more than 5 minutes past `next_attempt_at`, and any `provisioning` row whose lease has expired
- sends any missing `failed` or `held` alert (no `alert_sent` event of that kind since `status_changed_at`)
- sends any missing early alert, for an unfinished row whose `last_error` is a 401 or 403 (no `auth_rejected` alert in the last 24 hours)
- emails one list of due deletions when a due row has no reminder yet, or its last one is over 7 days old

A consumer for `tenant-provisioning-dlq` (messages the queue gave up on) alerts you if the tenant is not `active`, and acks. It never changes a status. The sweep does the repair. Give this queue its own case in the `queue` handler in `src/worker/index.ts`: the `default` case there runs the provisioning code, so without one a dead message would start a setup.

Alerts go through one function in `operator-alerts.ts`, using Cloudflare's email binding. They carry the organization name and id, the status and the error code. Never a connection string or a raw reply from Neon.

### Who is online

`TenantPresence` keeps a websocket open and checks only the login token today. It must refuse a tenant that is not `active` when someone connects, and check again every 5 minutes while anyone is connected, closing every socket if the status changed. The webhook delete also tells it to close at once. The check reads the status straight from the catalog through `tenant-lifecycle.ts`, not from the cache.

### Customer screen

`_authed/_org/route.tsx` reads `workspace-status` first and shows the normal layout only when the state is `ready`. The check runs before any page loader, and the company settings prefetch moves behind it. The status and all tenant data queries carry the organization id in their key, so a `ready` answer never carries over when someone switches organization.
- `setting_up`: a spinner and "Setting up your workspace". Asks again every 2 seconds for the first minute, then every 10.
- `missing`: looks the same. After 10 seconds it calls `start` once.
- `failed`, `held`, `refused`, `unavailable`: a message and the contact. Failed adds Try again for admins.
- Request failed: "We could not check your workspace", with a button to check again.

All screens keep a way to switch organization and sign out, so nobody gets trapped. The app has no switcher today: `team-switcher.tsx` only opens organization settings (and loads company settings from the tenant database), and `/onboarding` sends anyone with an active organization back to the dashboard. So this is new: use Clerk's `OrganizationSwitcher` on these screens, with personal accounts hidden, returning to `/dashboard` after a switch. Status changes are announced to screen readers. Once `ready`, the answer is kept for that organization for the session, and the server answers from the connection cache without a catalog read.

### Value sourcing

| Action | Value | Source |
|---|---|---|
| Admission from webhook | organization id, name, creator | `data.id`, `data.name`, `data.created_by` in the Clerk event |
| Admission from screen or `start` | the same | id from the session token (or `--org-id`); name and creator from Clerk's `getOrganization` |
| Admission | person count, daily count | `created_by_user_id`, `status`, `created_at`, `held_reason` |
| Status | `state` | `tenant_projects.status`; a cached `conn:{orgId}` means `ready` |
| Status | `canRetry` | `org_role` in the token, `status`, and `manual_retry` events in the last 24 hours |
| Status | `retryAvailableAt` | newest `manual_retry` event plus 10 minutes or, once there are 3 in the last 24 hours, the oldest of those plus 24 hours, whichever is later |
| Try again | the daily count | `manual_retry` events in the last 24 hours. The event is written in the same transaction that moves `failed` to `pending`, so two presses together count once |
| Retry | delay, `next_attempt_at` | fixed list, indexed by `attempts` |
| Setup | region | `DEFAULT_TENANT_REGION` |
| Delete | `delete_after` | time the event is handled plus 30 days |
| Reminder | last sent | newest `deletion_reminder_sent` event for that organization |
| Alert | organization name | `orgs.name`, or the organization id when there is none |
| Alert | recipient, sender | `OPERATOR_ALERT_TO` secret, `OPERATOR_ALERT_FROM` var |
| Screens | contact | one client constant, `support@ardhiflow.cc` |
| Restore | is it empty | row counts in the new organization's own database |

### Key invariants

- Every status change goes through `src/worker/lib/tenant-lifecycle.ts`, as a conditional update naming the status it expects.
- `active` always has both a project id and a stored connection string (a CHECK constraint in the catalog).
- Once a tenant is `active`, `neon_project_id` and `encrypted_connection_string` always describe the same project. Only key rotation may change the connection string alone.
- `deleteNeonProject` is never called from code the Worker runs. A test checks the imports.
- A `deleted` row is never removed or reused.
- Restore and purge hold the lease on every row they change.

### Security model

- **Rule exception**: `/api/workspace-status` runs `clerkAuth()` but not `tenantResolver()`, since the tenant may not exist yet. It reads only the row for the `orgId` in the verified token, and never returns a connection, project id, error code or held reason. Add it to the exceptions in the root `AGENTS.md`, along with `tenant-lifecycle.ts` touching the catalog.
- `retry` needs `org:admin`. Any member can call `start`, because it only does what the webhook should have done, under the same limits.
- Unsigned webhooks are rejected before any database work.
- Operator actions need your `.env` secrets. Nothing is reachable from the internet.
- Tenant databases hold names, phone numbers and payment records. Purge is logged in `provisioning_events`, which outlives the database.

### Configuration required

- `OPERATOR_ALERT_TO` (secret): your alert address. Must be a verified destination in Cloudflare.
- `OPERATOR_ALERT_FROM` (var): `alerts@ardhiflow.cc`
- `OPERATOR_EMAIL` (`send_email` binding in `wrangler.jsonc`)
- In `.env` for the operator command: `CATALOG_DATABASE_URL`, `TENANT_CONN_KEYRING`, `NEON_API_KEY`, `DEFAULT_TENANT_REGION` (same value as the Worker), and `CLERK_SECRET_KEY` from the same Clerk instance as the tenants
- Cloudflare: turn on email sending for `ardhiflow.cc`, and forward `support@ardhiflow.cc` to your inbox
- Clerk webhook: also subscribe to `organization.updated` and `organization.deleted`

### Critical test scenarios

- Happy path: new organization, setup screen, dashboard. Verifies **AC-1**, **AC-7**
- Stop after each numbered setup step, then run again: one project, `active`. Verifies **AC-2**
- Two consumers claim together: one wins. Verifies **AC-3**
- Neon answers 401 every time: early email, six attempts on schedule, `failed`, one failure email. Verifies **AC-4**, **AC-14**
- Eleven admissions at once from different people: 10 `pending`, 1 `held`. Two at once from one person: 1 and 1. Verifies **AC-11**, **AC-12**
- A duplicate message during a 15 minute wait: no early attempt. An attempt killed six times: `failed` and one email. Verifies **AC-4**, **AC-14**
- A leftover dead letter message for an `active` tenant: nothing changes. Verifies **AC-3**
- Switch from a ready organization to one being set up: setup screen, no tenant request. Verifies **AC-7**
- A person whose second organization is held can switch back to the first. Verifies **AC-10**
- Member presses retry: 403. Fourth press in a day: 429. Verifies **AC-9**
- Delete arrives during setup, and before create: locked, or nothing created. Verifies **AC-16**, **AC-17**
- Lock a tenant with someone connected to presence: the socket closes. Verifies **AC-16**
- Purge one day early: refused. Purge again after stopping halfway: finishes. Verifies **AC-19**
- Restore into held, empty and non empty organizations, again after stopping at each step, and with a delete arriving during the pause. Verifies **AC-20**

## Migration plan

**Strategy**: change in place. The catalog change only adds or loosens, so today's Worker keeps running on it.
**Phases**:
1. Apply the catalog migration, then run `tenant:admin sync` to fill the creator for TAJ Homes.
2. Create the email setup and secrets, then deploy slices 1 to 3.
3. Add the two Clerk events only after slice 4 is deployed.
4. Lock Rare Designs.

**Rollback**: deploy the previous Worker version. The schema can stay, but check for unfinished rows first: the old code does not know about them and could stop on their existing projects.
**Risks**: local development may point at the live catalog, so a local run can process real rows. Use a Neon branch of the catalog for building and testing.

## Build plan

Tracer Bullet: slice 1 is a thin working thread through catalog, queue, API and screen. Each later slice thickens it.

**Slice 1: a saved status, end to end**
1. [x] Catalog migration for the full model above, with the CHECK constraint and creator index. Make the rotation, fan out and seed scripts skip rows without a connection. Satisfies **AC-23**
2. [x] `tenant-lifecycle.ts` with admission (limits come in slice 3), claim and finish. Rewrite the consumer around the lease. Batch size 1. Satisfies **AC-1**, **AC-3**
3. [x] `GET /api/workspace-status`, the setup screen and the organization switcher on it. Satisfies **AC-1**, **AC-7**

**Slice 2: recovery and alerts**
4. [x] Resume an existing project, error codes in place of raw Neon replies, timeouts. Satisfies **AC-2**
5. [x] Spaced retries, `failed`, the dead letter consumer with its own queue case, the sweep. Satisfies **AC-4**, **AC-5**
6. [x] `operator-alerts.ts` with early, failed and repeat sending. Satisfies **AC-14**, **AC-15**
7. [x] `retry` and `start` endpoints, failed and missing screens, organization id in the query keys. Satisfies **AC-6**, **AC-8**, **AC-9**

**Slice 3: limits**
8. [x] Person and daily limits under the lock, held and refused screens, held alert. Satisfies **AC-10**, **AC-11**, **AC-12**, **AC-14**
9. [x] `tenant:admin` with `list`, `start`, `approve`, `refuse`, `retry`, `sync`. Remove `provision:tenant`, and update every mention of it: `README.md`, `apps/web/AGENTS.md`, `SCAFFOLD_NOTES.md`, and `architecture.md`, `code-standards.md` and `library-docs.md` in `context/`. Satisfies **AC-13**

**Slice 4: deletion**
10. [x] Handle `organization.deleted` and `organization.updated`, clear the cache, `lock` and `unlock`, status checks in `TenantPresence`. Satisfies **AC-16**, **AC-17**, **AC-21**, **AC-22**
11. [x] Due reminders and `purge`. Satisfies **AC-18**, **AC-19**
12. [x] `restore`. Satisfies **AC-20**
13. [ ] Runbook `docs/runbooks/tenant-lifecycle.md`, a practice run of lock, restore and purge on a throwaway organization, then lock Rare Designs. Satisfies **AC-19**, **AC-20**, **AC-21**

## Consequences

**Positive**:
- A failed setup repairs itself, or tells you, usually within about 35 minutes (at once for a rejected key).
- Your 100 Neon projects cannot be used up overnight.
- A mistaken delete can be undone for 30 days, plus Neon's own 7 day recovery after a purge.

**Negative / tradeoffs**:
- Approving and purging need your computer until the admin portal exists. A held customer waits for you.
- The first page load of a session makes one more request before anything shows.
- A tab already open when a tenant is locked shows ordinary load errors until it is refreshed.
- While anyone has the app open, the presence check reads the catalog every 5 minutes, which uses some Neon compute time on the free plan.
- A setup that crashes, rather than fails, takes up to about 4 hours to be marked `failed`, because each crash waits for the lease and the sweep.
- Restoring into an active organization takes at least 6 minutes, with that organization paused.
- Someone who honestly runs two companies must wait for approval.
- Organizations you create in the Clerk dashboard may carry no creator, so they will be held.

**Neutral**:
- The first page of the organization area now depends on the catalog when the cache is empty, as every tenant request already does.
- The mobile app is not covered. It gets the same status route when it is built.

## Follow-up

- [ ] Before building: create a throwaway organization to learn whether the live Worker's `NEON_API_KEY` works. Every automatic setup since October failed with 401.
- [ ] Spec the admin portal, reusing the functions in `tenant-lifecycle.ts`.
- [ ] When files go live (scope feature 15), `purge` must also remove the tenant's files.
- [ ] Production uses a test Clerk key today. Recheck the webhook events and `CLERK_SECRET_KEY` when moving to the production instance.
- [ ] Neon's free plan stops at 100 projects, and locked ones count. Plan the upgrade before about 80 customers.
