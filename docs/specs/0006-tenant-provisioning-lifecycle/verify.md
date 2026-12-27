# Verify: Tenant provisioning lifecycle · spec 0006 · updated 2026-12-27
_Steps derived from spec 0006 acceptance criteria and its Value sourcing table. `/check verify` runs these; `/test` locks the durable ones._

Before you start: finish steps 1 to 6 of "First time setup" in [`docs/runbooks/tenant-lifecycle.md`](../../runbooks/tenant-lifecycle.md). Use throwaway organizations only. For the failure steps, work on a local Worker with a Neon branch of the catalog, never on the live one.

## UI / manual
- [ ] Create a new organization → "Setting up your workspace" shows, then the dashboard opens by itself → AC-1, AC-7
- [ ] While it is setting up, watch the Network tab → only `/api/workspace-status` requests, no other `/api/*` call → AC-7
- [ ] Switch from a ready organization to one that is being set up → the setup screen shows, and nothing of the first organization stays visible → AC-7
- [ ] Switch between two ready organizations → contacts, projects and the sidebar slogan all belong to the new one → AC-7
- [ ] Turn off the Clerk webhook, create an organization → after about 10 seconds the setup starts anyway → AC-6
- [ ] Put a wrong `NEON_API_KEY` on the local Worker, create an organization → the early email arrives after the first attempt, then six attempts over about 30 minutes, then one "Setup failed" email → AC-4, AC-14
- [ ] On that failed organization, as an admin → "Setup did not finish" with Try again and `support@ardhiflow.cc`; put the right key back and press it → the dashboard opens, and Neon has one project for it → AC-2, AC-8
- [ ] The same screen as a plain member → no button, and a request to wait or ask an admin → AC-8
- [ ] Press Try again twice within 10 minutes → the button is disabled and the screen names the next possible time → AC-9
- [ ] Create a second organization with the same person → "Your organization is being reviewed", with a contact, and an email with the reason `person_limit` → AC-10, AC-11, AC-14
- [ ] From that held screen, switch back to the first organization, and sign out → both work → AC-10
- [ ] Rename an organization in Clerk → `orgs.name` in the catalog changes → AC-22
- [ ] Delete an organization in Clerk while someone has the app open → the online list disconnects, the next request is refused, and the row is `pending_deletion` with a date 30 days away → AC-16
- [ ] Turn on a screen reader on the setup screen → the change from setting up to failed is read out → spec, Customer screen

## Commands
- [ ] `pnpm -F @ardhiflow/web build` → passes → all
- [ ] `LIFECYCLE_TEST_PG_URL=<throwaway Postgres> pnpm -F @ardhiflow/web test` → all pass and none skipped → AC-1 to AC-6, AC-9, AC-11 to AC-22
- [ ] `tenant:admin list` → shows held, failed, stuck and due tenants, or "Nothing needs you" → AC-13
- [ ] `tenant:admin approve --org-id <held>` → it becomes active; `refuse` on another → the customer sees "Your organization was not approved" → AC-10, AC-13
- [ ] `tenant:admin sync` → customers from before this feature get a creator → AC-22
- [ ] `tenant:admin lock --org-id <still in Clerk>` → refused without `--force`; `unlock` brings it back with its data → AC-21
- [ ] `tenant:admin purge` before the date → refused; with a wrong name → refused; when due → the Neon project is gone and the row stays as `deleted` → AC-19
- [ ] `tenant:admin restore --from <deleted> --to <new>` → contacts and SMS settings open in the new organization → AC-20
- [ ] The same restore into an organization with one contact → stops, and nothing moved → AC-20
- [ ] Press Ctrl+C during the 6 minute wait, then run the restore again → it waits for the old run to expire, then finishes → AC-20
- [ ] `migrate:tenants -- --dry-run`, `rotate:keys` in its dry run, and `seed:tenant` with rows that have no database → those rows are skipped with a message → AC-23
- [ ] Lock Rare Designs with `tenant:admin lock` → its row is `pending_deletion` → AC-21

## Value sourcing
- [ ] Admission from the webhook → `tenant_projects.created_by_user_id` and `orgs.name` match Clerk's `created_by` and `name` → AC-1
- [ ] Admission from the screen or `start` → the same values, read from Clerk's `getOrganization` → AC-6
- [ ] Person and daily counts → refused and deleted organizations do not count for the person, and held ones do not count for the day → AC-11, AC-12
- [ ] `state` → with the connection cached it answers `ready` with no catalog read; without it, it follows `tenant_projects.status` → AC-7
- [ ] `canRetry` → true for an admin on a failed tenant within the limits, false for a member → AC-8, AC-9
- [ ] `retryAvailableAt` → last press plus 10 minutes, or after three presses the oldest of them plus 24 hours → AC-9
- [ ] Try again count → two presses at the same moment write one `manual_retry` event → AC-9
- [ ] Retry delay → `next_attempt_at` moves by 30, 60, 240, 600, then 900 seconds → AC-4
- [ ] Setup region → the new Neon project is in `DEFAULT_TENANT_REGION` → AC-1
- [ ] `delete_after` → the time of the delete plus 30 days, and a repeated delete does not move it → AC-16, AC-17
- [ ] Reminder → one email for all due tenants, and no second one within 7 days → AC-18
- [ ] Alert name → the organization's name, or its id when there is no name → AC-14
- [ ] Alert recipient and sender → `OPERATOR_ALERT_TO` and `OPERATOR_ALERT_FROM` → AC-14
- [ ] Contact on every screen → `support@ardhiflow.cc`, and a test email to it reaches you → AC-10
- [ ] Is the target empty → counted in the new organization's own database, soft deleted rows included → AC-20
