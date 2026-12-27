# Review, claude/eager-ramanujan-m1sck3, 2026-12-27

**Reviewed by**: a different Claude model from the one that wrote the code
**Scope**: 43 files, branch vs base (origin/main, merge base 10a455a)
**Verdict**: Approve with nits

## Summary

The change stops showing members the actions they may not use, where before they saw them faded with a reason. I checked each row of the "Hidden actions" table in spec 0007 against the code and found every one done, with the old shared component and props fully removed. Admins see the same controls as before, and the new `admin_only` message is handled without a second toast on the delete and send paths I read. I found no blocker or major problem in what this change adds. There is one older keyboard problem in code this change rewrote, and a few stale notes.

Checks I ran: `npx tsc -b` passes. `npx vitest run` gives 422 passed and 44 skipped. Lint over the web app shows 79 errors, which equals the known baseline.

## Minor

### An admin cannot open the organization settings from the keyboard (older problem), `apps/web/src/client/components/team-switcher.tsx:75`

**Problem**: The admin button is still wrapped in a `DropdownMenu` that has no menu content. The Radix trigger handles Enter and Space itself and calls `preventDefault()`, so the button never gets a click and `onClick` never runs. A mouse works. I confirmed this with a short probe test in a throwaway copy of the repository: focus the button, press Enter or Space, and the settings do not appear. Both cases failed.

**Why it matters**: An admin who uses a keyboard cannot reach branding or SMS settings from the sidebar. A screen reader is also told the button opens a menu, and it does not. The same wrapper was there before this change, so this change did not cause it. The change did rewrite this block, and the new test at `team-switcher.test.tsx:46` only clicks, so it cannot catch it.

**Suggested fix**: Remove the `DropdownMenu` and `DropdownMenuTrigger` around the admin button, so it is a plain button. Add a test that opens the settings with Enter.

### The tracker and scope notes disagree with the verify file (this change), `context/progress-tracker.md:113`

**Problem**: The last commit ticks the AC-16 runtime steps in `docs/specs/0007-api-access-hardening/verify.md`. The progress tracker still says the next step is `/check verify` for AC-16, and `docs/scope/scope.md` still says verify is "open again for AC-16".

**Why it matters**: The next person or agent will either run the check again or not trust the ticks.

**Suggested fix**: Update both notes to match what was really run. If some steps were not run, untick them.

## Nits

- `docs/specs/0001-contacts-completion/0001-company-branding-settings.md`, Follow-up list: the open item about a real admin getting the "Unauthorized" toast while Clerk loads is now stale, because the toast is gone (this change).
- `apps/web/src/client/components/data-grids/role-actions.test.tsx:131`: the refused delete test covers only the bulk delete on contacts. The single row path on contacts has its own error code (`contacts-datagrid.tsx`, the `isAlreadyShown` line in `handleConfirmDelete`) and no test for this case.
- `apps/web/src/client/components/forms/company/sms-settings-form.tsx:155`: the view for non admins can only be reached if the role changes while the dialog is open, because only an admin can open the dialog (older, the same was true before).
- `apps/web/src/client/components/data-grids/datagrid-template.tsx:425`: the placeholder table on the dashboard still offers Delete to members. It holds sample data and calls no API, so nothing is at risk, but it will look like a missed case (older).

## Strengths

- The hiding is simple and the same everywhere: one hook, `useIsAdmin()`, and no control is rendered for members. The separator goes with the item, so no empty lines are left.
- The role tests check the exact list of menu items for each role and check both roles, so they would fail if an action were hidden from admins or left visible to members.
- Adding `admin_only` to the codes `api.ts` shows itself gives one clear message when a role changes while a screen is open, and the row comes back.
- The comment rule in the screen matches the API rule, including comments with no known author.

## Test coverage

Each row of the "Hidden actions" table has a test for member and admin: row menus, plot rows, bulk bars, the send button, comments, the template switch, New Template and the sidebar name. The gaps are keyboard use of the admin sidebar button and the single row version of the refused delete. The new worker tests add checks for sign in, tenant isolation, outages and configuration; no worker application code changed. I did not run the Playwright specs or any live step, so the ticked lines in `verify.md` are unconfirmed by this review.
