# Runbook: tenant setup, approval, deletion and restore

Spec: [`docs/specs/0006-tenant-provisioning-lifecycle`](../specs/0006-tenant-provisioning-lifecycle/index.md)

Every customer organization has one row in the catalog table `tenant_projects`, and its `status` says where it is. The Worker
sets up new databases, tries again when something fails, and emails you when it needs you. It never deletes a database. Only you
can do that, with the command below.

## At a glance

| Situation | Procedure |
|---|---|
| Turning all this on for the first time | [1. First time setup](#1-first-time-setup) |
| Email: "Waiting for approval" | [2. Approve or refuse](#2-approve-or-refuse) |
| Email: "Setup failed" or "Neon rejected the API key" | [3. A setup that failed](#3-a-setup-that-failed) |
| A customer deleted their organization by mistake | [4. Bring a deleted customer back](#4-bring-a-deleted-customer-back) |
| Email: databases are due for deletion | [5. Delete a due database](#5-delete-a-due-database) |
| An organization is gone from Clerk but its tenant still works | [6. Lock a tenant by hand](#6-lock-a-tenant-by-hand) |

## The command

Run it from your own computer, at the root of the repo:

```bash
pnpm -F @ardhiflow/web tenant:admin list
```

On Windows, run `npx tsx scripts/tenant-admin.ts list` from `apps/web` instead.

It reads `CATALOG_DATABASE_URL`, `NEON_API_KEY`, `TENANT_CONN_KEYRING`, `CLERK_SECRET_KEY` and `DEFAULT_TENANT_REGION` from
`apps/web/.env`. Use the same values as the Worker. The Clerk key must belong to the same Clerk instance as your customers, or
every organization looks deleted.

| Action | What it does |
|---|---|
| `list` | Shows tenants that need you: held, failed, stuck, due for deletion, or left paused |
| `start --org-id` | Sets up an organization the app has never heard of |
| `approve --org-id`, `refuse --org-id` | Decides a held organization |
| `retry --org-id` | Runs a failed setup again |
| `lock --org-id` | Locks a tenant and keeps its database for 30 days |
| `unlock --org-id` | Undoes a lock, while the organization still exists in Clerk |
| `restore --from --to` | Gives a kept database to a new organization |
| `purge --org-id` | Deletes a database whose 30 days are over |
| `sync` | Fills in missing creators and corrects names from Clerk |

## What each status means

| Status | The customer sees | What happens next |
|---|---|---|
| `held` | "Your organization is being reviewed" | You approve or refuse |
| `pending`, `provisioning` | "Setting up your workspace" | It finishes, or tries again by itself |
| `active` | The app | Nothing |
| `failed` | "Setup did not finish" | An admin of the organization presses Try again, or you run `retry` |
| `refused` | "Your organization was not approved" | You can still approve it |
| `suspended` | "This workspace is not available" | Set by hand, or for a few minutes by a restore |
| `pending_deletion` | "This workspace is not available" | Kept for 30 days, then you purge it |
| `deleted` | "This workspace is not available" | Nothing. The row stays as a marker |

## 1. First time setup

Do these in order. The old Worker keeps working after step 1.

1. Apply the catalog migration: `pnpm -F @ardhiflow/web db:migrate:catalog`. It only adds columns and loosens two of them.
2. Run `tenant:admin sync`, so customers from before this feature get their creator filled in.
3. Make sure the Worker's `NEON_API_KEY` works: `npx wrangler secret put NEON_API_KEY`, from `apps/web`.
4. In Cloudflare, turn on email sending for `ardhiflow.cc` and add your own address as a verified destination. Then set it:
   `npx wrangler secret put OPERATOR_ALERT_TO`. Also forward `support@ardhiflow.cc` to your inbox, since customers see that address.
5. Deploy: `pnpm -F @ardhiflow/web deploy`.
6. Only now, in Clerk, add `organization.updated` and `organization.deleted` to the webhook that points at `/api/webhooks/clerk`.
7. Do the practice run below, before you need any of this for real.

**Rolling back**: deploy the previous Worker version. The migration can stay. First check that no tenant is `pending`,
`provisioning`, `held` or `failed`, because the old code does not know those rows.

### Practice run

Use a throwaway organization, never a real customer.

1. Create a new organization in the app. If you already have another one, it is held for the person limit: run
   `approve --org-id <id>` first. Watch the setup screen turn into the dashboard. Add one contact.
2. Delete the organization in Clerk. Access should end within about a minute, and `pending_deletion` should show in the catalog.
3. Create a second throwaway organization. If it is held for the person limit, that is right. Leave it held, which skips the wait.
4. Run `restore --from <first> --to <second>`, open the second organization, and check that the contact is there.
5. Delete the second organization in Clerk. Its 30 days start now, so `purge` refuses. That refusal is part of the practice.
6. To practice the deletion too, set `delete_after` of that one row to yesterday in the catalog, then run `purge`.

## 2. Approve or refuse

An organization is held for one of three reasons:

- `person_limit`: this person already has an organization. Ask them why they need two.
- `daily_limit`: ten organizations were already let in during the last 24 hours. Look for a pattern before you approve.
- `creator_unknown`: Clerk did not say who made it, which is normal for one you created in the Clerk dashboard.

`approve` runs the setup right away and shows how it went. `refuse` deletes nothing, and you can approve later.

## 3. A setup that failed

A setup gets six attempts over about half an hour, then becomes `failed`. Run `list` to see the code.

| Code | Usual cause | What to do |
|---|---|---|
| `neon_..._401`, `neon_..._403` | The Neon API key is wrong or expired | Replace `NEON_API_KEY` on the Worker and in `.env` |
| `neon_create_project_4xx` | Often the project limit of your Neon plan | Check the number of projects in Neon |
| `neon_..._timeout`, `neon_..._network`, `neon_..._5xx` | Neon had trouble | Wait, then retry |
| `duplicate_projects` | Neon has two projects with this tenant's name | Look at both in Neon, and remove the empty one by hand |
| `keyring_invalid` | `TENANT_CONN_KEYRING` is broken | See the [key rotation runbook](encryption-key-rotation.md) |
| `migration_failed`, `database_unreachable` | The new database did not answer, or refused a change | Retry. If it repeats, look at the last migration |

Fix the cause, then run `retry`. It continues on the same Neon project, so nothing is created twice. Your retries do not use up the
customer's own three a day.

## 4. Bring a deleted customer back

You have 30 days from the moment the organization was deleted in Clerk.

**The organization still exists in Clerk** (you locked it by mistake): run `unlock --org-id <id>`.

**It is gone from Clerk** (the usual case): Clerk cannot bring an organization back, so the data moves to a new one.

1. Ask the customer to create a new organization and invite their people again. It may be held. You do not need to approve it.
2. Make sure nobody adds data to it yet.
3. Run `restore --from <old id> --to <new id>`.

If the new organization is already active, the command locks it for 6 minutes first. That is on purpose: it makes sure nobody is
still writing to the database that gets swapped out. If the new organization holds any contact, project or account, the command stops
and moves nothing.

Contacts, contracts, payments and SMS settings all move. The SMS delivery address stays the same, so nothing changes at NextSMS.

**It stopped halfway**: run the same command again, with the same two ids. If your computer crashed, it first waits up to 10 minutes
for the earlier run to expire. Until you finish it, `list` may show the new organization as `suspended`.

## 5. Delete a due database

This cannot be undone from here. Neon itself can recover a deleted project for 7 days.

1. Run `list` and check who is due.
2. Make sure the customer does not want their data. It holds names, phone numbers and payment records.
3. Run `purge --org-id <id>` and type the organization's name when asked.

It refuses before the 30 days are over, and it never deletes a Neon project that another tenant uses. If it stops halfway, run it
again. You get one reminder email a week for as long as anything is due.

## 6. Lock a tenant by hand

For an organization that was deleted in Clerk before the app listened for that, run `lock --org-id <id>` and type its name. It gets
the same 30 days. The command refuses if the organization still exists in Clerk, unless you add `--force`.

The command cannot reach the Worker's memory, so access ends within 60 seconds instead of at once.
