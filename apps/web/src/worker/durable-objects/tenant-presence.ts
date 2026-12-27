import {type Connection, type ConnectionContext, getServerByName, Server, type WSMessage} from "partyserver";
import {createClerkClient} from "@clerk/backend";
import type {Env} from "../types";
import {getCatalogDb} from "../db/catalog";
import {getTenantStatus} from "../lib/tenant-lifecycle";
import {errorResponse, safeErrorInfo} from "../lib/errors";
import {verifySession} from "../middleware/clerk-auth";

/**
 * Tenant presence, as a Durable Object inside the ArdhiFlow Worker.
 *
 * Room = Clerk org id (the DO instance name, `this.name`) — the client
 * connects with `room: organization.id`, so tenant A and tenant B are
 * physically different DO instances. Nothing shared to leak between them.
 *
 * Mounted under /api/party/* in src/worker/app.ts — NOT /party/* — because
 * wrangler.jsonc's `assets.run_worker_first` is scoped to `["/api/*"]`.
 * Anything outside that prefix gets intercepted by the Assets binding and
 * `not_found_handling: "single-page-application"` before it ever reaches
 * this Worker's fetch handler, which would silently return the SPA shell
 * instead of upgrading the websocket. Keep this under /api/*.
 */

type PresenceUser = {
    connectionId: string;
    userId: string;
    name: string;
    imageUrl?: string;
    email?: string;
    connectedAt: number;
    lastSeen: number;
    status?: "active" | "away";
};

// Client pings every HEARTBEAT_INTERVAL_MS (see use-tenant-presence.ts —
// keep both in sync). A connection that's gone quiet for longer than
// STALE_TIMEOUT_MS gets closed by the next sweep, even if the platform
// hasn't (yet, or ever) noticed the underlying socket is actually dead —
// this is what catches an unclean disconnect (killed tab, dropped wifi,
// laptop sleep) that never sends a close frame.
const STALE_TIMEOUT_MS = 50_000; // ~2.5x the client's heartbeat interval
const SWEEP_INTERVAL_MS = 25_000;

// An open socket outlives the check made when it connected, so the tenant's
// status is read again this often while anyone is online (spec 0006, AC-16).
const STATUS_CHECK_INTERVAL_MS = 5 * 60_000;
const STATUS_CHECKED_AT_KEY = "statusCheckedAt";

// Straight from the catalog, never from the connection cache.
async function isTenantActive(env: Pick<Env, "CATALOG_DATABASE_URL">, orgId: string): Promise<boolean> {
    return (await getTenantStatus(getCatalogDb(env.CATALOG_DATABASE_URL), orgId)) === "active";
}

// Closes every open socket of a tenant that was just locked. Best effort: if it
// fails, the check above closes them within a few minutes.
export async function closePresence(env: Env, orgId: string): Promise<void> {
    try {
        const room = await getServerByName(env.TENANT_PRESENCE, orgId);
        await room.closeAll();
    } catch (error) {
        console.error(`Could not close presence for ${orgId}:`, error instanceof Error ? error.name : "error");
    }
}

function readPresenceHeader(request: Request, name: string): string | undefined {
    const value = request.headers.get(name);
    if (!value) return undefined;

    try {
        return decodeURIComponent(value);
    } catch {
        return undefined;
    }
}

export class TenantPresence extends Server<Env> {
    // Sleep when no one's connected — zero duration billing for idle tenants.
    static options = {hibernate: true};

    onConnect(connection: Connection<PresenceUser>, ctx: ConnectionContext) {
        const userId = ctx.request.headers.get("X-User-Id");
        if (!userId) {
            connection.close(1008, "Missing user identity");
            return;
        }

        const presence: PresenceUser = {
            connectionId: connection.id,
            userId,
            name: readPresenceHeader(ctx.request, "X-Presence-Name") ?? "Unknown user",
            imageUrl: readPresenceHeader(ctx.request, "X-Presence-Image-Url"),
            email: readPresenceHeader(ctx.request, "X-Presence-Email"),
            connectedAt: Date.now(),
            lastSeen: Date.now(),
        };

        connection.setState(presence);

        connection.send(JSON.stringify({type: "presence", users: this.getRoster()}));
        this.broadcastRoster();

        // Make sure a sweep is running now that there's at least one
        // connection to watch. setAlarm() replaces any pending alarm rather
        // than stacking, so this is safe to call on every connect.
        void this.ctx.storage.setAlarm(Date.now() + SWEEP_INTERVAL_MS);
    }

    // Called over RPC by closePresence().
    closeAll() {
        for (const conn of this.getConnections()) conn.close(1008, "Workspace is not available");
    }

    // True when the sockets were closed.
    private async closeIfTenantStopped(): Promise<boolean> {
        const checkedAt = (await this.ctx.storage.get<number>(STATUS_CHECKED_AT_KEY)) ?? 0;
        if (Date.now() - checkedAt < STATUS_CHECK_INTERVAL_MS) return false;
        try {
            if (!(await isTenantActive(this.env, this.name))) {
                this.closeAll();
                return true;
            }
            await this.ctx.storage.put(STATUS_CHECKED_AT_KEY, Date.now());
        } catch (error) {
            // Catalog unreachable: keep people online and ask again next sweep.
            console.error(`Presence status check failed in room ${this.name}:`, error instanceof Error ? error.name : "error");
        }
        return false;
    }

    onClose() {
        this.broadcastRoster();
    }

    onError(_connection: Connection<PresenceUser>, error: unknown) {
        console.error(`Presence connection error in room ${this.name}: ${safeErrorInfo(error)}`);
        this.broadcastRoster();
    }

    onMessage(connection: Connection<PresenceUser>, message: WSMessage) {
        if (typeof message !== "string") return; // presence protocol is JSON-over-text only
        if (!connection.state) return;

        try {
            const parsed = JSON.parse(message) as { type?: string; status?: string };

            if (parsed.type === "ping") {
                connection.setState({...connection.state, lastSeen: Date.now()});
                return;
            }

            if (parsed.type === "status") {
                connection.setState({
                    ...connection.state,
                    lastSeen: Date.now(),
                    status: parsed.status as "active" | "away",
                });
                this.broadcastRoster();
            }
        } catch {
            // ignore malformed messages
        }
    }

    // Runs on the schedule set by onConnect's setAlarm(). Closes any
    // connection that's missed too many heartbeats, then reschedules itself
    // only if connections remain — an empty room just goes back to sleep
    // (hibernation) instead of ticking forever for no one.
    async onAlarm() {
        if (await this.closeIfTenantStopped()) return;

        const now = Date.now();
        let closedAny = false;

        for (const conn of this.getConnections<PresenceUser>()) {
            if (conn.state && now - conn.state.lastSeen > STALE_TIMEOUT_MS) {
                conn.close(1000, "Stale connection (missed heartbeat)");
                closedAny = true;
            }
        }

        if (closedAny) this.broadcastRoster();

        // conn.close() above may not have removed the connection from
        // getConnections() synchronously — if not, this just reschedules one
        // extra sweep before the room actually goes quiet, which self-corrects
        // next cycle.
        const stillConnected = [...this.getConnections()].length > 0;
        if (stillConnected) {
            await this.ctx.storage.setAlarm(Date.now() + SWEEP_INTERVAL_MS);
        }
    }

    private getRoster(): PresenceUser[] {
        const seen = new Map<string, PresenceUser>();
        for (const conn of this.getConnections<PresenceUser>()) {
            if (conn.state) seen.set(conn.state.userId, conn.state);
        }
        return Array.from(seen.values()).sort((a, b) => a.connectedAt - b.connectedAt);
    }

    private broadcastRoster() {
        this.broadcast(JSON.stringify({type: "presence", users: this.getRoster()}));
    }
}

/**
 * Edge auth guard for the presence websocket. The same verifySession() rules as
 * clerkAuth(), but the token comes from a query param instead of an
 * Authorization header — the browser WebSocket API can't set custom headers on
 * the upgrade request, so the client attaches `?token=<sessionToken>` instead
 * (see use-tenant-presence.ts) — and the organization must be this room's.
 */
export async function verifyPresenceConnection(
    request: Request,
    roomId: string,
    env: Pick<Env, "CLERK_SECRET_KEY" | "CLERK_JWT_KEY" | "CLERK_ALLOWED_ORIGINS" | "CATALOG_DATABASE_URL">
): Promise<Request | Response> {
    const token = new URL(request.url).searchParams.get("token") ?? "";
    if (!token) return errorResponse(request.headers, "missing_token");

    const session = await verifySession(token, env);
    if (!session.ok) return errorResponse(request.headers, session.code);
    if (session.orgId !== roomId) return errorResponse(request.headers, "no_organization");

    let active: boolean;
    try {
        active = await isTenantActive(env, session.orgId);
    } catch {
        return errorResponse(request.headers, "tenant_unavailable");
    }
    if (!active) return errorResponse(request.headers, "tenant_inactive", 403);

    request.headers.set("X-User-Id", session.userId);
    request.headers.set("X-Presence-Name", encodeURIComponent("Unknown user"));
    request.headers.delete("X-Presence-Image-Url");
    request.headers.delete("X-Presence-Email");

    try {
        const user = await createClerkClient({secretKey: env.CLERK_SECRET_KEY}).users.getUser(session.userId);
        const name = user.fullName ?? user.username ?? "Unknown user";
        const email = user.emailAddresses.find(({id}) => id === user.primaryEmailAddressId)?.emailAddress;

        request.headers.set("X-Presence-Name", encodeURIComponent(name));
        if (user.imageUrl) request.headers.set("X-Presence-Image-Url", encodeURIComponent(user.imageUrl));
        if (email) request.headers.set("X-Presence-Email", encodeURIComponent(email));
    } catch (error) {
        console.error(`Failed to load verified Clerk presence profile: ${safeErrorInfo(error)}`);
    }

    return request;
}
