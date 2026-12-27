import type { NeonHttpDatabase } from 'drizzle-orm/neon-http'
import type { ProvisionTenantMessage } from './queue/provision-tenant'
import type { SmsSendMessage } from './queue/send-sms'
import type { SmsSweepMessage } from './queue/sms-sweep'
import type { TenantPresence } from './durable-objects/tenant-presence'
import * as schema from '../../drizzle/tenant/schema'
import type { Keyring } from './lib/crypto'

export interface Env {
  // Static assets (the built React app) — configured in wrangler.jsonc.
  ASSETS: Fetcher

  // SMS webhook keys, the last SMS balance and the test send counter. Never a
  // tenant connection string (spec 0007, AC-6).
  TENANT_CACHE: KVNamespace

  // About 600 API requests a minute per user (middleware/rate-limit.ts).
  API_RATE_LIMITER: RateLimit

  // Per-tenant file storage.
  TENANT_FILES: R2Bucket

  // Async provisioning queue — the Clerk webhook producer side.
  TENANT_PROVISION_QUEUE: Queue<ProvisionTenantMessage>

  // Alert emails to the operator (lib/operator-alerts.ts, the only sender).
  OPERATOR_EMAIL: SendEmail

  // SMS campaign chunks waiting to be handed to NextSMS (queue/send-sms.ts).
  SMS_SEND_QUEUE: Queue<SmsSendMessage>
  // One delivery sweep per tenant, enqueued by the 30 minute cron (queue/sms-sweep.ts).
  SMS_SWEEP_QUEUE: Queue<SmsSweepMessage>

  // Presence Durable Object — one instance per tenant org, name = org id.
  // Binding name (env key) is separate from the class name below — set to
  // TENANT_PRESENCE to match this file's existing UPPER_SNAKE_CASE binding
  // style. partyserver derives the client-facing party name by kebab-casing
  // whichever binding name is used; "TENANT_PRESENCE" -> "tenant-presence",
  // same result as "TenantPresence" would give, so this is a style choice,
  // not a functional one — just keep it consistent with wrangler.jsonc.
  TENANT_PRESENCE: DurableObjectNamespace<TenantPresence>

  // Non-secret vars (wrangler.jsonc `vars`).
  DEFAULT_TENANT_REGION: string
  // Sender of operator alerts. Must be on a domain with email sending turned on.
  OPERATOR_ALERT_FROM: string
  // NextSMS API base URL (https://messaging-service.co.tz). A var, not a
  // constant, so local development can point at a mock.
  NEXTSMS_BASE_URL: string
  // Web addresses a Clerk token may be made for, comma separated. The API
  // answers 500 without it.
  CLERK_ALLOWED_ORIGINS: string

  // Secrets — set via `wrangler secret put <NAME>` / .dev.vars locally.
  CATALOG_DATABASE_URL: string
  CLERK_SECRET_KEY: string
  CLERK_JWT_KEY: string
  CLERK_WEBHOOK_SECRET: string
  NEON_API_KEY: string
  // Where operator alerts go. Must be a verified destination in Cloudflare.
  OPERATOR_ALERT_TO: string
  // JSON keyring: { current, keys: { <keyId>: { key, createdAt } } }. See
  // src/worker/lib/crypto.ts. Replaces the single key secret used before rotation.
  TENANT_CONN_KEYRING: string
}

export interface Variables {
  // Set by requestLog(). In every error answer and log line.
  requestId: string
  userId: string
  orgId: string
  orgRole: string
  // Populated by the tenant-resolver middleware once orgId is known.
  tenantDb: NeonHttpDatabase<typeof schema>
  // The parsed TENANT_CONN_KEYRING, for routes that encrypt or decrypt tenant
  // secrets (sms-settings.ts). Set by the tenant-resolver middleware.
  keyring: Keyring
}
