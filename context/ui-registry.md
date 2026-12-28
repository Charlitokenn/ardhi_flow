# ArdhiFlow — UI Component Registry

> **Agent rule**: Before building any UI element, check here first.
> After building any UI element, add it here.

Last updated: 2026-12-28 (NewContractSheet, spec 0009)

---

## How to Add an Entry

```
### ComponentName
- **File**: `path/to/component-name.tsx`
- **Purpose**: One sentence — what it renders and when to use it.
- **Props**: List key props with their types.
- **Used in**: Routes or pages that currently use this component.
- **Notes**: Any gotchas, variants, or important usage rules.
```

> **Note**: unlike a greenfield project, ArdhiFlow already has a working app shell and
> several feature areas built. This registry was seeded from the current codebase
> (`src/client/components/`, `components-reusable/`) rather than starting empty — the
> entries below reflect what genuinely exists today. Keep it current from here on.

---

## Registered Components

### AppSidebar
- **File**: `components/app-sidebar.tsx`
- **Purpose**: The main authenticated app shell sidebar — header (org switcher), nav, rail.
- **Props**: `React.ComponentProps<typeof Sidebar>` (spread through to shadcn's `Sidebar`)
- **Used in**: `_authed/_org/route.tsx` layout
- **Notes**: Sources its nav items from `appConfig.sidebarMenu` in `constants/index.tsx` — add new top-level nav sections there, not by hardcoding in this file.

### WorkspaceStatusScreen
- **File**: `components/workspace-status-screen.tsx`
- **Purpose**: What a customer sees while their workspace is not ready: setting up, failed, held, refused or unavailable (spec 0006).
- **Props**: none. It reads `useWorkspaceStatus()` and keeps asking until the state is `ready`.
- **Used in**: `_authed/_org/route.tsx`, in place of the app shell.
- **Notes**: Must never request tenant data. Keeps Clerk's `OrganizationSwitcher` and `UserButton` in its header, so nobody gets stuck. The message area is a live region for screen readers. A locked (`unavailable`) workspace is not polled: its "Check again" button opens the app after an unlock (spec 0007).

### NavMain
- **File**: `components/nav-main.tsx`
- **Purpose**: Renders the sidebar nav list, including collapsible sub-menus (e.g. Finance's Transactions/Reminder/Reconciliation).
- **Props**: `items: { title: string; url: string; icon?: ReactNode; items?: { title: string; url: string }[] }[]`
- **Used in**: `AppSidebar`
- **Notes**: Highlights the active route via `useLocation()` path matching; auto-opens the parent group containing the active sub-route.

### TeamSwitcher
- **File**: `components/team-switcher.tsx`
- **Purpose**: Organization name, logo and slogan in the sidebar header. For admins it is a button that opens Clerk's organization profile. For members it is only a name, not a button.
- **Props**: none (reads Clerk context directly via `useOrganization`/`useClerk`/`useAuth`)
- **Used in**: `AppSidebar`
- **Notes**: Renders nothing if there's no active organization.

### BrandingSettingsForm
- **File**: `components/forms/company/branding-settings-form.tsx`
- **Purpose**: Edits the tenant's document branding (slogan, brand color, email, mobile, address, website, signer title) used by the client statement and confirmation letter PDFs.
- **Props**: none (reads `useOrganization()` and `GET`/`PUT /api/company-settings` itself)
- **Used in**: `OrganizationSettings` "Branding" tab, inside the `TeamSwitcher`'s Clerk `<OrganizationProfile>` "Settings" custom page
- **Notes**: Org name and logo are shown read only at the top, live from Clerk; they are never saved to `company_settings` (spec 0001). Saving needs `org:admin` (`PUT` returns 403 otherwise).

### SmsSettingsForm
- **File**: `components/forms/company/sms-settings-form.tsx`
- **Purpose**: Connects the tenant's own NextSMS account: sender ID, API token (write only), and, after the first save, the webhook URL and verify token to paste into NextSMS, each with a copy button. Shows the live balance.
- **Props**: none (reads `GET`/`PUT /api/sms-settings` and `GET /api/sms-settings/balance` itself)
- **Used in**: `OrganizationSettings` "SMS" tab
- **Notes**: Admin only edits (spec 0004 AC-1, AC-2). The token is never sent back, only `•••• <last 4>`. Shows a warning when a new token means a different NextSMS account. Shares the `["sms-settings"]` query with `useSmsSettings()` (`lib/use-sms-settings.ts`).

### SmsNotConfiguredNotice
- **File**: `components/messaging/sms-not-configured-notice.tsx`
- **Purpose**: The "SMS is not set up" banner at the top of the compose flow.
- **Props**: none
- **Used in**: `BroadcastFlow`
- **Notes**: Admins get "Open SMS settings", which opens the settings dialog on the SMS tab through `openOrganizationSettings("sms")` (`lib/organization-settings-events.ts`, handled by `TeamSwitcher`).

### BroadcastFlow (compose flow) + ContentStep / AudienceStep / SendStep
- **File**: `components/messaging/broadcast-flow.tsx`, `components/messaging/steps/*.tsx`, state shape in `components/messaging/compose-campaign.ts`
- **Purpose**: Builds an SMS campaign: content (name, type, template, text), audience (segment, untick, add a client, skipped with reasons), and review (recipients, skips, cost, balance, test send, Send).
- **Props**: `onBack`, `draft?: DraftRow` (a DRAFT reopened from the dashboard)
- **Used in**: `routes/_authed/_org/messaging/broadcasts.tsx`
- **Notes**: Saves as a draft (POST then PATCH) before Send. Every step reads one shared `useAudiencePreview()` result (`lib/use-audience-preview.ts`, `POST /api/campaigns/audience-preview`). A template locks the type and freezes its reminder timing; `normaliseCampaign` keeps the "due installments" segment from outliving the template. WhatsApp is a preview only.

### CampaignDetailSheet
- **File**: `components/messaging/campaign-detail-sheet.tsx`
- **Purpose**: A sending, sent or failed campaign's results: sent, delivered, failed (same meanings as the grid), raw status counts, skip counts, and a paged recipient list with status, error and time.
- **Props**: `campaignId: string | null`, `onClose`
- **Used in**: `CampaignsDataGrid` (clicking a campaign's name; a DRAFT opens the compose flow instead)
- **Notes**: Polls every 10 seconds while the campaign is `SENDING`.

### ModeToggle
- **File**: `components/mode-toggle.tsx`
- **Purpose**: Light/dark theme toggle switch.
- **Props**: none
- **Used in**: app header/sidebar chrome
- **Notes**: Uses the custom `theme-provider.tsx` context (next-themes-based) + a `Swap` primitive, not a plain button.

### ThemeProvider
- **File**: `components/theme-provider.tsx`
- **Purpose**: `next-themes`-backed context provider for light/dark/system theme, consumed by `ModeToggle`.
- **Used in**: app root
- **Notes**: Pairs with the `.dark` class scope defined in `ui-tokens.md`.

### SessionProblemScreen
- **File**: `components/session-problem-screen.tsx`
- **Purpose**: Full page "We could not confirm your sign in" with Try again and Sign out, for when the API keeps refusing a session Clerk still accepts (spec 0007).
- **Props**: none
- **Used in**: `main.tsx`, in place of the router.

### NetworkStatusBanner
- **File**: `components/network-status-banner.tsx`
- **Purpose**: Polls `/api/health` every 15s and shows an offline banner when the server is unreachable or the browser reports offline.
- **Props**: none
- **Used in**: app shell
- **Notes**: `/api/health` currently returns 200 unconditionally without checking real dependencies (see `SCAFFOLD_NOTES.md`) — this banner only detects total unreachability today, not degraded backend state.

### AnnouncementsBanner
- **File**: `components/announcements-banner.tsx`
- **Purpose**: Dismissible top banner for product announcements, wrapping shadcn's `Banner` primitive.
- **Props**: `title: string`, `description: string`, `showActionButton?: boolean`, `actionButtonText?: string`, `icon: ReactNode`
- **Used in**: app shell (opt-in per page/feature)
- **Notes**: Local `open` state only — dismissal doesn't persist across reloads yet.

### PageHero
- **File**: `components/pageHero.tsx`
- **Purpose**: Larger hero-style page header, for pages that need more than the standard `h1`/`p` title pattern.
- **Used in**: feature pages that opt in
- **Notes**: Prefer the plain title/description pattern (see `ui-rules.md` → Layout) unless a page specifically needs this.

### Loader
- **File**: `components/loader.tsx`
- **Purpose**: Shared loading indicator.
- **Used in**: `main.tsx` while Clerk is loading; available anywhere a loading state is needed.

### Data grids — contacts / contracts / projects / transactions
- **Files**: `components/data-grids/contacts-datagrid.tsx`, `contracts-datagrid.tsx`, `projects-datagrid.tsx`, `transactions-datagrid.tsx`
- **Purpose**: Feature-specific TanStack Table grids built on the `reui/data-grid` wrapper.
- **Notes**: `components/data-grids/datagrid-template.tsx` is the copy-from-scratch starting point for a new resource's grid — mirror its structure rather than building a table from raw markup. Follows the pattern noted in `ui-rules.md`.

### NewContractSheet
- **File**: `components/forms/sales/new-contract-sheet.tsx`
- **Purpose**: The four step New Contract flow (client and project, plots and agreed prices, terms, commission and review with the plot prices and one schedule for the whole contract), saving one sale through `POST /api/contracts`.
- **Props**: `trigger: ReactNode` (the button that opens it)
- **Used in**: `ContractsDataGrid` header ("New Contract")
- **Notes**: The review uses `buildContractPlan` from `@ardhiflow/shared-schema`, the same function the Worker stores with (spec 0005 AC-7), and the form validates with the server's own `createContractBodySchema`, so errors are keyed like the 422 `fields`. A downpayment counts as one of the term's payments (spec 0009): the line under the term field says how many payments the terms make, and the review reads `plan.schedule`, which sums each installment number over every plot. A new contract id (the idempotency key) is made each time the sheet opens; the draft survives closing. A 409 keeps the form, refreshes plots and flags the plots to replace. Its `StepperTrigger`s pass `type="button"` because the sheet body is a `<form>`.

### MessageTemplatesDataGrid
- **File**: `components/data-grids/message-templates-datagrid.tsx`
- **Purpose**: The template list on `/messaging/templates`, with an Active switch and a row actions menu.
- **Used in**: `routes/_authed/_org/messaging/templates.tsx`
- **Notes**: Preview is offered to every staff member. Edit, Duplicate, Delete, New Template and the Active switch are admin only, and members do not see them (they get an Active or Inactive badge). A default template never gets Edit or Delete, only Duplicate (spec 0002 AC-3).

### MessageTemplateForm
- **File**: `components/forms/messaging/message-template-form.tsx`
- **Purpose**: Create and edit form for a message template, closing its own sheet on save via `useSheetControl()`.
- **Props**: `mode: "create" | "edit"`, `template?: MessageTemplateFormValues` (required for edit). Also exports the `ReminderTiming` type.
- **Used in**: `routes/_authed/_org/messaging/templates.tsx` (New Template sheet), `message-templates-datagrid.tsx` (Edit sheet)

### MessageTemplatePreview
- **File**: `components/messaging/message-template-preview.tsx`
- **Purpose**: Client picker plus the rendered SMS text, character count and segment count for one template body, via `POST /api/message-templates/preview`. Renders against the worker's fixed sample client ("Sample client (James)") until a real client is picked.
- **Props**: `body: string`, `reminderTiming: ReminderTiming | null`
- **Used in**: `message-template-form.tsx` (live preview while typing), `message-templates-datagrid.tsx` (read only Preview sheet)
- **Notes**: Debounces `body` itself (400ms). Without a chosen client it shows the raw body and a rough count; the AC-7 placeholder client is still owed by the spec.

### AddEditContactForm
- **File**: `components/forms/contacts/add-edit-contact-form.tsx` (728 lines)
- **Purpose**: The real create *and* edit form for a contact — one component, `mode="add" | "edit"` prop switches behavior. Multi-step (`Stepper`): contact info → address → emergency/next-of-kin.
- **Props**: `mode: "add" | "edit"`, `contactId?: string` (required for edit), `initialData?: ContactRecord` (the full contact record, required for edit — the caller must pass the complete row it already has, e.g. from `contacts-datagrid.tsx`; the form no longer fetches or query-cache-seeds a partial record itself), `onSuccess?: () => void`
- **Used in**: `routes/_authed/_org/contacts/index.tsx` (the page's "New Contact" quick-action sheet, `mode="add"`), `reusable-quick-actions.tsx` (global "Add Contact" quick action), `contacts-datagrid.tsx` (row-level Edit action, `mode="edit"`, passing the full `IContact` row — which now extends `ContactRecord` — as `initialData`)
- **Notes**: This is now the reference pattern for any new multi-step, validated form in this codebase — see `ui-rules.md` → Forms for the pattern it establishes (per-step `zod` schemas, `Stepper`, `UNSET` sentinel for optional Radix `Select`s, self-closing via `useSheetControl()`). `add-contact-form.tsx` and `edit-contact-form.tsx` still exist as empty stub files — they were superseded by this combined component and can be deleted once confirmed unused elsewhere. `view-contact-form.tsx` and `client-statement.tsx` are still empty stubs — the datagrid's "View" action currently renders an inline detail sheet directly in `contacts-datagrid.tsx`, not through `view-contact-form.tsx`.

### PhoneInput
- **File**: `components/reui/phone-input.tsx`
- **Purpose**: Country-code-aware phone number input — flag + country combobox (built on the new `Combobox` primitive) + formatted number field, wrapping `react-phone-number-input`.
- **Props**: `variant?: "sm" | "default" | "lg"`, plus standard controlled-input props (`value`, `onChange`) via `react-phone-number-input`'s API.
- **Used in**: `AddEditContactForm` (mobile number, alt mobile number, next-of-kin mobile fields)
- **Notes**: Pulled from the `@reui` registry — file carries a stray `"use client"` directive at the top, which is a harmless no-op in this Vite SPA (see `code-standards.md` note on registry-sourced files). Use this instead of a plain `Input` for any new phone-number field so formatting/validation stays consistent.

### Stepper (+ StepperNav / StepperItem / StepperTrigger / StepperPanel / etc.)
- **File**: `components/reui/stepper.tsx`
- **Purpose**: Multi-step form/wizard primitive — horizontal or vertical, controlled or uncontrolled active-step state, per-step `active`/`completed`/`inactive`/`loading` visual states.
- **Used in**: `AddEditContactForm`, `NewContractSheet` (with a `StepperNav`)
- **Notes**: This is the intended primitive for any future multi-step flow (e.g. the contract-creation flow noted as unverified in `progress-tracker.md`) — check here before hand-rolling step state.

### Combobox
- **File**: `components/ui/combobox.tsx`
- **Purpose**: Searchable select/autocomplete, built on `cmdk` + Radix `Popover` (shadcn primitive).
- **Used in**: `PhoneInput` (country selector); available generally for any searchable-select need.
- **Notes**: Prefer this over a plain `Select` once an option list gets long enough that scrolling to find an item is annoying (country lists, long enum lists, etc.).

### RadioGroup
- **File**: `components/ui/radio-group.tsx`
- **Purpose**: Standard shadcn radio-group primitive (Radix-based).
- **Used in**: not yet referenced by any feature component as of this update — added as a base primitive, available for use.

### Toggle
- **File**: `components/ui/toggle.tsx`
- **Purpose**: Standard shadcn toggle/pressed-button primitive (Radix-based).
- **Used in**: not yet referenced by any feature component as of this update — added as a base primitive, available for use.

### Billing SDK component suite (`components/billingsdk/`) — scaffolded, not yet integrated
- **Files**: `cancel-subscription-card.tsx`, `cancel-subscription-dialog.tsx`, `invoice-history.tsx`, `payment-card.tsx`, `payment-method-selector.tsx`, `subscription-management.tsx`, `update-plan-card.tsx`, `update-plan-dialog.tsx` — plus matching `*-demo.tsx` files at `components/` root and `lib/billingsdk-config.ts`.
- **Purpose**: A full subscription-management UI kit (current-plan summary, cancel flow, plan upgrade/downgrade dialog, payment-method selector, invoice history) pulled from the new `@billingsdk` registry (`components.json`).
- **Used in**: **Nothing yet.** No route or nav entry references any of these components or the demo files — confirmed by searching `src/client/routes/` and the sidebar nav config. `lib/billingsdk-config.ts` still contains the registry's own placeholder example data (mentions "Liveblocks" pricing tiers, unrelated to ArdhiFlow) — it has not been customized with real ArdhiFlow plan/pricing data yet.
- **Notes**: Given Charles's past PayPal Subscriptions billing work on other projects (RareBooks), this strongly looks like the start of a **tenant-facing self-serve subscription management feature** — i.e. letting an org admin view/manage *their organization's ArdhiFlow subscription* (plan, payment method, invoices), not a customer-facing feature of the land-sale business itself. This is an inference, not confirmed in code or nav — verify intent before building it out further. See `build-plan.md` and `progress-tracker.md` for how this is now tracked. Before wiring these in: (1) replace the demo config in `billingsdk-config.ts` with real plan data, (2) confirm whether billing is PayPal Subscriptions-backed (consistent with Charles's other projects) or something else, (3) delete the `*-demo.tsx` files once real usage replaces them — they're registry scaffolding, not app code.

### Reusable primitives (`components-reusable/`)
- **reusable-empty.tsx** — standard empty-state block (icon + message + optional CTA)
- **reusable-stats.tsx** — metric/stat tile, used for dashboard-style summary numbers
- **reusable-quick-actions.tsx** — quick-action button group
- **reusable-table-action-bar.tsx** — bulk-action bar shown above a data grid when rows are selected. Leave out `onDelete` when the person may not delete, and the button is not shown
- **reusable-sheet.tsx** — side-sheet wrapper (create/edit panels)
- **reusable-tooltip.tsx** — standard tooltip wrapper over shadcn's `Tooltip`
- **Notes**: Use these before building a one-off equivalent — they exist specifically to avoid every feature area growing its own empty-state/stat-tile/tooltip variant.

### shadcn/ui primitives (`components/ui/`)
- 30+ generated primitives (`button`, `dialog`, `dropdown-menu`, `sidebar`, `banner`, `calendar`, `command`, `field`, `input-group`, `combobox`, `radio-group`, `toggle`, etc.) plus two date pickers (`date-range-picker.tsx`, `date-range-picker-alt.tsx`).
- **Never edit these directly** — add/update via `npx shadcn add <component>` so registry-tracked updates aren't lost. If you need a variant that doesn't exist, check the `@diceui`, `@reui`, and `@billingsdk` registries (configured in `components.json`) before building custom.
