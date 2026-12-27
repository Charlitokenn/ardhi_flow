import {createMiddleware} from 'hono/factory'
import {verifyToken} from '@clerk/backend'
import {TokenVerificationError} from '@clerk/backend/errors'
import {knownError} from '../lib/errors'
import type {Env, Variables} from '../types'

type LoginEnv = Pick<Env, 'CLERK_JWT_KEY' | 'CLERK_ALLOWED_ORIGINS'>

export type SessionResult =
    | {ok: true; userId: string; orgId: string; orgRole: string}
    | {ok: false; code: 'invalid_token' | 'no_organization' | 'server_config'}

const ORG_ID = /^org_[A-Za-z0-9_]+$/

// Whether the login key can be read, remembered per key value.
let checkedKey: {pem: string; readable: boolean} | null = null

// Clerk reports an unreadable key as an invalid signature, the same as a forged
// token, so our own mistake would look like everyone's bad login. Hence this.
async function isReadableLoginKey(pem: string | undefined): Promise<boolean> {
    if (!pem) return false
    if (checkedKey?.pem === pem) return checkedKey.readable

    let readable = false
    try {
        const body = pem.replace(/-----(BEGIN|END) PUBLIC KEY-----/g, '').replace(/\s/g, '')
        const der = Uint8Array.from(atob(body), (char) => char.charCodeAt(0))
        await crypto.subtle.importKey('spki', der, {name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256'}, false, ['verify'])
        readable = true
    } catch {
        // Not a key.
    }
    checkedKey = {pem, readable}
    return readable
}

const refuse = (code: 'invalid_token' | 'no_organization', reason: string): SessionResult => {
    console.warn(`[clerk-auth] refused: ${reason}`)
    return {ok: false, code}
}

// The only place that reads a Clerk session token, for the API (clerkAuth
// below) and the presence socket (durable-objects/tenant-presence.ts). See spec
// 0007, "Login check".
//
// Verified locally with CLERK_JWT_KEY (Clerk dashboard → API Keys → Advanced →
// JWT public key). `secretKey` is left out on purpose: with it, Clerk would
// fetch its keys over the network when ours is missing.
//
// org_id / org_role come from the session token's custom claims in the Clerk
// dashboard (Sessions → Customize session token):
//   { "org_id": "{{org.id}}", "org_role": "{{org.role}}", "org_slug": "{{org.slug}}" }
// Without those, Clerk's own `o` claim is used.
export async function verifySession(token: string, env: LoginEnv): Promise<SessionResult> {
    const allowedOrigins = (env.CLERK_ALLOWED_ORIGINS ?? '').split(',').map((origin) => origin.trim()).filter(Boolean)
    if (allowedOrigins.length === 0 || !(await isReadableLoginKey(env.CLERK_JWT_KEY))) {
        console.error(`[clerk-auth] ${allowedOrigins.length === 0 ? 'CLERK_ALLOWED_ORIGINS is empty' : 'CLERK_JWT_KEY is missing or unreadable'}`)
        return {ok: false, code: 'server_config'}
    }

    let claims: Awaited<ReturnType<typeof verifyToken>>
    try {
        claims = await verifyToken(token, {jwtKey: env.CLERK_JWT_KEY})
    } catch (err) {
        return refuse('invalid_token', err instanceof TokenVerificationError ? err.reason : 'unreadable-token')
    }

    if (!claims.sub) return refuse('invalid_token', 'no-user')
    // The web address the token was made for. Checked here and not with Clerk's
    // `authorizedParties`, which refuses tokens without one (the mobile app).
    if (claims.azp && !allowedOrigins.includes(claims.azp)) return refuse('invalid_token', 'origin-not-allowed')
    // Signed in, but a required step (such as choosing an organization) is open.
    if (claims.sts === 'pending') return refuse('no_organization', 'session-pending')

    const custom = claims as {org_id?: unknown; org_role?: unknown; o?: {id?: unknown; rol?: unknown}}
    const [orgId, orgRole] = custom.org_id == null
        ? [custom.o?.id, custom.o?.rol ? `org:${custom.o.rol}` : '']
        : [custom.org_id, custom.org_role]
    // Also refuses an unfilled template such as "{{org.id}}".
    if (typeof orgId !== 'string' || !ORG_ID.test(orgId)) return refuse('no_organization', 'no-organization')

    return {ok: true, userId: claims.sub, orgId, orgRole: typeof orgRole === 'string' ? orgRole : ''}
}

// Requires the client to send the Clerk session token as
// `Authorization: Bearer <token>` (see client/lib/api.ts).
export const clerkAuth = () =>
    createMiddleware<{ Bindings: Env; Variables: Variables }>(async (c, next) => {
        const token = /^Bearer\s+(\S+)\s*$/i.exec(c.req.header('Authorization') ?? '')?.[1]
        if (!token) return knownError(c, 'missing_token')

        const session = await verifySession(token, c.env)
        if (!session.ok) return knownError(c, session.code)

        c.set('userId', session.userId)
        c.set('orgId', session.orgId)
        c.set('orgRole', session.orgRole)
        await next()
    })
