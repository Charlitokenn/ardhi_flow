# 0006. Rationale: the tenant provisioning lifecycle

## Context

> ⚠️ Premise note: this covers six gaps, which could look like six decisions. They share one state machine, so they stay in one spec. The admin portal is separate and is left out.

Each customer gets their own Neon database, created by a queue after Clerk reports a new organization. The catalog row is written only at the very end. Before that moment nothing records that a setup is running, so nothing can resume it, show it or limit it.

What the live catalog and code showed on 2026-12-27:
- 3 of 3 automatic setups worked on 14 August 2026, in 5 to 7 seconds each. 0 of 3 worked from 23 to 25 October. Neon rejected the key each time, and all four attempts ran within about 2 seconds.
- Nobody was told. The dead letter queue has no reader and keeps messages for 24 hours.
- TAJ Homes was set up by hand about 27 hours after its failure.
- If a project exists without a catalog row, the retry logs a conflict and stops for good. The manual script looks for `tenant-<name>` while the queue creates `tenant-<orgId>`, so it would make a second project.
- An upsert replaces the connection string but keeps the old project id, which emergency key rotation relies on.
- Rare Designs is gone from Clerk's development instance, but its database is still active.

Forces that shaped the choice: one operator, a Neon free plan with 100 projects, possible Workers free plan limits, and tenant data that includes contracts, payments and personal details. Clerk cannot bring back a deleted organization. Customers cannot delete their own organization in the development instance today, so deletes come from the operator.

Leaving this alone means each fault locks out a new customer silently.

## Options considered

### Option 1: a saved state machine in the catalog, on the existing queue

The row exists from the start, a lease protects it, and the queue, sweep, screen and command all read the same status.

**Pros**: reuses the queue, cron, catalog and Neon helpers. The screen, limits and deletion need the same row anyway.
**Cons**: we write and test the lease and retry rules ourselves.

### Option 2: Cloudflare Workflows

A managed service that runs steps in order, remembers finished ones, and retries with waits.

**Pros**: step memory and retry timing come built in.
**Cons**: a new service to learn and run for one job. The catalog status is still needed for limits, screens and deletion, so the state would live in two places. A repeated project creation still needs the check by name.

### Option 3: patch the current consumer

Resume an existing project, add delays, and read the dead letter queue.

**Pros**: the smallest change, perhaps a day of work.
**Cons**: no status to show, no safe claim between two workers, nothing to count limits on, and no answer for deletion. Most of it would be redone later.

## Rationale

Option 1 wins because the customer screen, the limits and the 30 day hold all need a saved status whatever runs the steps. Once that exists, resuming is mostly a matter of reading it. With one operator and a handful of customers, a second engine (Option 2) adds more to run than it removes. It stays a good later move if setup grows many more steps.

Smaller calls made here:
- **Extend `tenant_projects`** over a second table. It is already one row per organization and already has unused statuses. The cost is two nullable fields that scripts must respect.
- **A lease in the database** over a Durable Object lock. The status write and the claim are then the same statement. Runner up: one Durable Object per organization.
- **An advisory lock for admission** over checking afterwards. Organizations arrive rarely, so waiting in line costs nothing.
- **Count attempts in the database**, not in the queue, so the sweep, Try again and duplicate messages all share one count.
- **Early email on 401 or 403.** The agreed retries still run, but waiting 30 minutes to learn that a key is wrong helps no one.
- **Hold organizations with no known creator.** The limit of one per person cannot be checked for them.
- **`start` as its own POST** over creating a row inside the GET, so that reading a status never changes anything.
- **A 6 minute pause in restore.** A cached connection lives for 5 minutes. Without the pause, new records could land in the database being swapped out.
- **Purge stays manual**, as you chose. A test on the imports keeps it that way.
- **The dead letter reader only alerts.** A leftover duplicate could otherwise mark a working customer as failed.
- **Restore uses a real transaction with row locks**, which the operator command can open. The Worker's HTTP batch cannot stop halfway when a condition is not met.

An independent model cross checked the draft on 2026-12-27 and found 13 gaps, mostly in restore, retries and locking. All 13 fixes are in the spec.
