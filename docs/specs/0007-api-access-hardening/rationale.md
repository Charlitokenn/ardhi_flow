# Rationale: 0007. Harden the login and tenant checks on every API request

## Context

> ⚠️ Premise note: "Make the middleware robust" covers two things that fail differently: the checks themselves, and what each role may do. They share the same request path, so they are designed together here. Custom roles are left out on purpose. They would be a separate decision.

ArdhiFlow gives each customer organization its own database. Two middlewares guard every tenant route. `clerkAuth()` reads the organization from a signed Clerk token. `tenantResolver()` finds that organization's database. If either is wrong, one company could see another's clients and payments, or everyone could be locked out at once.

The isolation itself holds. The organization never comes from the request, every tenant route sits behind both checks, and an encrypted connection copied into another tenant's row does not decrypt. The weak part is everything around that: failures, timing, logs and roles.

The app runs on Cloudflare Workers with Neon databases, on or near free plan limits, and is run by one person. Anything added has to be cheap and easy to understand during an outage. The data includes names, phone numbers and payment records.

## Evidence

Checked on 2026-12-27 by reading the code, by running the real Worker entry against signed test tokens, and by reading the live Clerk and Cloudflare settings. The test was removed afterwards.

| Finding | How it is known |
|---|---|
| An unreadable or missing `CLERK_JWT_KEY` gives 401 | Ran it. Clerk's library reports an unreadable key as `token-invalid-signature` |
| That 401 makes the web app loop | Read: `api.ts` redirects to `/sign-in`, which sends signed in people back. Not run |
| Tokens with a `pending` session, a foreign web address, or an unfilled `{{org.id}}` pass the login check | Ran it |
| Clerk's `authorizedParties` refuses a token with no `azp` | Ran it |
| A failing KV read or catalog read gives a plain text 500 | Ran it |
| Drizzle puts query values in its error message, and the default handler logs it | Ran it: the organization id appeared in the log |
| The request logger prints full URLs, including the socket's token | Read in Hono's source. Cloudflare's own request logs already hide values named `token` |
| Plain requests to `/api/party/*` skip the login check | Read in `hono-party` and `partyserver`. Not run |
| One busy tenant can cause about 288 KV writes a day (one every 5 minutes). The free plan allows 1,000 | Worked out from the code and Cloudflare's limits |
| A delete can be undone by a request that read the catalog just before it and writes to KV just after | Read. Not reproduced |
| Neon's driver gives unreachable errors no code, only a `sourceError` or a message with the HTTP status | Ran it with stubbed answers |
| Members can delete through an edit, because the edit schemas accept `isDeleted` | Read in the route schemas |
| The live app answers at `app.ardhiflow.cc`, `workers.dev` and preview addresses | Read from the Cloudflare account |
| Both Clerk instances add `org_id` and `org_role` to the token | Read from the Clerk settings |

## Options considered

### Option 1: Harden the existing chain in place

Keep the two middlewares and their order. Tighten the token rules, move the connection cache into memory, and add small pieces around them for limits, roles and errors.

**Pros**:
- The part that works, tenant isolation, is not rebuilt.
- No new service to run, and rollback is one step.

**Cons**:
- Touches many routes and screens for the admin rule.
- Reads the catalog more often.

### Option 2: Hand the login check to Clerk's `authenticateRequest()`

Use Clerk's higher level function, which its docs recommend over `verifyToken()`.

**Pros**:
- Clerk maintains the rules, including new token versions.

**Cons**:
- It mainly adds cookie and redirect handling that this token only API does not use.
- It would still need our setup check and our own rule for tokens with no web address.
- It does nothing for the tenant lookup, the roles or the errors.

### Option 3: One Durable Object per tenant as the gatekeeper

Send each tenant's requests through one small stateful object that holds its status and connection, so a lock takes effect at once everywhere.

**Pros**:
- Access ends immediately, and rate limits could be exact.

**Cons**:
- Every request gains an extra hop, and that object becomes a new thing that can fail.
- Much more to build and run than a 60 second delay justifies.

## Rationale

The problems are at the edges of a sound design, so replacing it would add risk without adding safety. Option 1 fixes each finding where it occurs. Option 2 solves the smallest part of the problem, and Option 3 buys the last 60 seconds at the price of a new failure point on every request.

**Why memory and not KV.** The cache saves a catalog read. KV does that across all Worker instances, but it keeps passwords outside the encryption that spec 0003 built, can take up to a minute to notice a delete, and counts against a small daily write limit. Memory has none of those problems. Its cost is more catalog reads, which a small number of tenants can afford. Encrypting the KV copy was the runner up. It would fix only the passwords.

**Why 60 seconds.** A Clerk token also lives 60 seconds, so a removed member and a locked tenant now lose access on about the same clock. Checking on every request would be stricter, but would slow every call and keep the catalog database awake.

**Why stop during a catalog outage.** Reusing an old connection would hide a short outage, but it would also let in a tenant locked during it. The choice was to fail closed, meaning refuse when unsure.

**Why the rate limiter fails open.** It protects against overload, not against intruders. Locking everyone out because a counter is broken would be worse than the problem it solves.

**Why two roles.** Clerk already provides admin and member, and the app already uses them in four places. That is enough to protect money records today without a permissions screen.

**Smaller calls made here**: `requireAdmin()` as route middleware over checks inside each handler, because a test can then see it. The limit counts per user and not per IP address, because an office shares one.

**Why hide and not disable (changed 2026-12-27).** The first version showed blocked actions faded, with "Only an admin can do this". You asked for them to be hidden. A member can never use them, so on every row they are only noise, and hiding also removes the code that kept them reachable by keyboard. The cost is that members do not learn who could do it. Hiding protects nothing by itself: the API still refuses with 403 (AC-14).
