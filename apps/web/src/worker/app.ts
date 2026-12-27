// The API itself: its middleware order and every route. index.ts is the Worker
// entry around it. Kept apart because anything index.ts exports by name becomes
// a Worker entrypoint, and permissions.test.ts needs the route list.

import {Hono} from "hono";
import {partyserverMiddleware} from "hono-party";
import type {Env, Variables} from "./types";
import {handleError, knownError} from "./lib/errors";
import {clerkAuth} from "./middleware/clerk-auth";
import {rateLimit} from "./middleware/rate-limit";
import {requestLog} from "./middleware/request-log";
import {tenantResolver} from "./middleware/tenant-resolver";
import webhooksRoute from "./routes/webhooks/clerk";
import nextsmsWebhookRoute from "./routes/webhooks/nextsms";
import healthRoute from "./routes/health";
import plotsRoute from "./routes/plots";
import contactsRoute from "./routes/contacts";
import projectsRoute from "./routes/projects";
import accountsRoute from "./routes/accounts";
import contractsRoute from "./routes/contracts";
import paymentsRoute from "./routes/payments";
import expensesRoute from "./routes/expenses";
import dashboardRoute from "./routes/dashboard";
import companySettingsRoute from "./routes/company-settings";
import installmentsRoute from "./routes/installments";
import commissionsRoute from "./routes/commissions";
import commissionSettingsRoute from "./routes/commission-settings";
import messageTemplatesRoute from "./routes/message-templates";
import campaignsRoute from "./routes/campaigns";
import smsSettingsRoute from "./routes/sms-settings";
import workspaceStatusRoute from "./routes/workspace-status";
import {verifyPresenceConnection} from "./durable-objects/tenant-presence";

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

app.use("*", requestLog());
app.onError(handleError);
app.notFound((c) => knownError(c, "not_found"));

// Only sockets may reach a presence room: the guard below checks sockets, and a
// plain request would wake the room without one (spec 0007, AC-12).
app.use("/api/party/*", async (c, next) => {
    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") return knownError(c, "not_found");
    await next();
});

// Presence websocket — mounted under /api/party/* (NOT /party/*) so it
// falls under wrangler.jsonc's `assets.run_worker_first: ["/api/*"]` and
// actually reaches this Worker instead of being intercepted by the SPA
// fallback. onBeforeConnect verifies the Clerk JWT and checks it matches
// the tenant room being joined before the Durable Object ever runs.
app.use(
    "*",
    partyserverMiddleware<{ Bindings: Env; Variables: Variables }>({
        options: {
            prefix: "api/party",
            onBeforeConnect: async (req, lobby, c) => {
                return verifyPresenceConnection(req, lobby.name, c.env);
            },
        },
    })
);

// Public — webhooks verify their own signature; health needs no auth.
app.route("/api/webhooks", webhooksRoute);
// NextSMS delivery reports: the path key plus a verify token, not a signature.
app.route("/api/webhooks/nextsms", nextsmsWebhookRoute);
app.route("/api/health", healthRoute);

// Everything else under /api requires a verified Clerk session with an
// active org, then gets a tenant-scoped Drizzle client attached to context.
const authed = new Hono<{ Bindings: Env; Variables: Variables }>()
    .use("*", clerkAuth())
    .use("*", rateLimit())
    .use("*", tenantResolver())
    .route("/plots", plotsRoute)
    .route("/contacts", contactsRoute)
    .route("/projects", projectsRoute)
    .route("/accounts", accountsRoute)
    .route("/contracts", contractsRoute)
    .route("/payments", paymentsRoute)
    .route("/expenses", expensesRoute)
    .route("/dashboard", dashboardRoute)
    .route("/company-settings", companySettingsRoute)
    .route("/installments", installmentsRoute)
    .route("/commissions", commissionsRoute)
    .route("/commission-settings", commissionSettingsRoute)
    .route("/message-templates", messageTemplatesRoute)
    .route("/campaigns", campaignsRoute)
    .route("/sms-settings", smsSettingsRoute);

// workspace-status comes first: it runs clerkAuth() and rateLimit() itself but not
// tenantResolver(), because the tenant may not exist yet (spec 0006).
export const routes = app
    .route("/api/workspace-status", workspaceStatusRoute)
    .route("/api", authed);

// Exported for the frontend's Hono RPC client: `hc<AppType>(baseUrl)` gives
// fully typed requests/responses with zero codegen. See src/client's API
// client setup.
export type AppType = typeof routes;
