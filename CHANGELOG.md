# Changelog

All notable changes to this project are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added
- Rate limit of about 600 API requests a minute per user. Above it the API answers 429 `rate_limited` with `Retry-After: 60` (see spec 0007)
- "We could not confirm your sign in" screen with Try again and Sign out, for when the API keeps refusing a session that Clerk still accepts (see spec 0007)
- "Check again" button on the locked workspace screen, so the app opens again after an unlock without a reload (see spec 0007)
- A `code` and a `requestId` on every error raised by the API middleware or not handled by a route. The same `requestId` is in the Worker logs (see spec 0007)
- `CLERK_ALLOWED_ORIGINS` setting, the list of web addresses a login may come from. The API answers 500 `server_config` without it, so local setups need it in `.dev.vars` (see spec 0007)
- Payment summary under the term in the New Contract form. It says how many payments the plan and term make, and when the first is due (see spec 0009)

### Changed
- The term of a new downpayment contract now counts the downpayment. A 12 month term is the downpayment on the start date plus 11 monthly installments, where it used to be 12. Contracts already saved keep their schedule (see spec 0009)
- A flat rate contract with a term of 1 is a cash purchase, due in full on the start date and not a month later (see spec 0009)
- A downpayment plan with a term of 1 is refused. The API answers 422 with the reason on `termMonths` (see spec 0009)
- The review step of a new contract lists the plots with their prices, then shows one payment schedule for the whole contract. It used to show one schedule per plot (see spec 0009)
- The `seed:tenant` and `seed:tenant:pg` scripts count the downpayment inside the term too (see spec 0009)
- Only organization admins can delete contacts, projects, plots, payments and expenses, add, edit or delete bank accounts, edit contracts, and send campaigns. Any member could do these through the API before (see spec 0007)
- Members no longer see actions their role does not allow. Message templates show an Active or Inactive badge in place of the switch, and the organization name in the sidebar is plain text (see spec 0007)
- A follow up comment can be edited or deleted only by its author or an admin (see spec 0007)
- A locked organization loses access to its data within 60 seconds, down from 5 minutes, and an open app switches to the workspace screen on its next request (see spec 0007)
- When a database cannot be reached the API answers 503 with a message that says whether to try again or to check first if the change was saved. It never repeats a failed write by itself (see spec 0007)
- The live app answers only at `https://app.ardhiflow.cc`. The `workers.dev` and preview addresses are off, so webhooks must use the main address (see spec 0007)

### Fixed
- A refused login sent people who were still signed in back and forth between the sign in page and the app. The app now gets a fresh token and tries once more first (see spec 0007)
- A missing or unreadable `CLERK_JWT_KEY` is now reported as a server problem (500) and not as a bad login (401) (see spec 0007)
- Organization settings did not open from the keyboard with Enter or Space
- The comments icon on the Reminder page could not be reached by keyboard and had no name for screen readers (see spec 0007)
- The number of payments on the client statement (Idadi ya Marejesho) left out the downpayment on older downpayment contracts. It now counts the plot's own schedule (see spec 0009)
- Commission payout months in the New Contract form dropped to 1 while you typed a term such as 12, and stayed low after a short term was made longer. The company default or the number you typed now comes back, up to the term (see spec 0005)

### Security
- The API and the online users socket refuse logins made for another web address, and logins with an unfinished session (see spec 0007)
- Tenant connection strings are no longer written to Cloudflare KV, even encrypted. They stay in Worker memory for at most 60 seconds (see spec 0007)
- Create and edit requests can no longer set `isDeleted`, which was a way around the delete rules, or use `createdBy` to choose who recorded a payment or expense or to change who made a contract (see spec 0007)
- Logs no longer contain query values, URL query strings or NextSMS webhook keys (see spec 0007)
