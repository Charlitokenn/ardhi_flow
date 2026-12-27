// Emails to the operator (spec 0006, AC-14, AC-15, AC-18), through Cloudflare's
// email binding. The only place that sends them.
//
// An alert never blocks or fails the work it is about: a failed send is logged,
// and because `alert_sent` is only written after a send, the next lifecycle
// sweep finds it missing and tries again.
//
// The text carries the organization's name and id, its status and a fixed
// code. Never a connection string or a raw reply from Neon.

import type { Env } from '../types'
import { safeErrorInfo } from './errors'
import {
  type AlertKind,
  type AlertSubject,
  type CatalogDb,
  type DueDeletion,
  findAlertSubject,
  recordDeletionReminders,
  recordEvent,
} from './tenant-lifecycle'

const COMMAND = 'pnpm -F @ardhiflow/web tenant:admin'

// An organization's name is typed by a customer, so keep it on one line and short.
const cleanName = (name: string) => name.replace(/\s+/g, ' ').trim().slice(0, 80)
const label = (subject: { orgId: string; name: string | null }) =>
  subject.name ? `${cleanName(subject.name)} (${subject.orgId})` : subject.orgId

function compose(kind: AlertKind, subject: AlertSubject): { subject: string; lines: string[] } {
  const title = subject.name ? cleanName(subject.name) : subject.orgId
  const facts = [
    `Organization: ${label(subject)}`,
    `Status: ${subject.status}`,
    ...(subject.lastError ? [`Error code: ${subject.lastError}`] : []),
  ]
  switch (kind) {
    case 'failed':
      return {
        subject: `Setup failed: ${title}`,
        lines: ['Setup did not finish after six attempts.', '', ...facts, '', `Retry: ${COMMAND} retry --org-id ${subject.orgId}`],
      }
    case 'held':
      return {
        subject: `Waiting for approval: ${title}`,
        lines: [
          'A new organization is over a limit and waits for you.',
          '',
          ...facts,
          `Reason: ${subject.heldReason ?? 'unknown'}`,
          '',
          `Approve: ${COMMAND} approve --org-id ${subject.orgId}`,
          `Refuse: ${COMMAND} refuse --org-id ${subject.orgId}`,
        ],
      }
    case 'auth_rejected':
      return {
        subject: `Neon rejected the API key: ${title}`,
        lines: [
          'Neon answered unauthorized while setting up an organization. Every new setup will fail until NEON_API_KEY is replaced.',
          'The retries go on meanwhile.',
          '',
          ...facts,
        ],
      }
    case 'dead_letter':
      return {
        subject: `Setup message given up: ${title}`,
        lines: [
          'The queue gave up on a setup message for an organization that is not active.',
          'If the setup is still open, the next sweep picks it up.',
          '',
          ...facts,
        ],
      }
  }
}

async function send(env: Env, subject: string, lines: string[]): Promise<void> {
  if (!env.OPERATOR_ALERT_TO || !env.OPERATOR_ALERT_FROM || !env.OPERATOR_EMAIL) {
    throw new Error('OPERATOR_ALERT_TO, OPERATOR_ALERT_FROM or the OPERATOR_EMAIL binding is missing')
  }
  await env.OPERATOR_EMAIL.send({
    to: env.OPERATOR_ALERT_TO,
    from: { email: env.OPERATOR_ALERT_FROM, name: 'ArdhiFlow alerts' },
    subject,
    text: lines.join('\n'),
  })
}

// Our own messages say what is missing. A database error's message can hold
// query values, so only its class and code are logged.
const reason = (err: unknown) =>
  err instanceof Error && err.constructor === Error && !err.cause ? err.message : safeErrorInfo(err)

export async function sendAlert(env: Env, db: CatalogDb, kind: AlertKind, subject: AlertSubject): Promise<boolean> {
  try {
    const { subject: title, lines } = compose(kind, subject)
    await send(env, title, lines)
    await recordEvent(db, subject.orgId, 'alert_sent', kind)
    return true
  } catch (err) {
    console.error(`[operator-alerts] ${kind} alert for ${subject.orgId} not sent: ${reason(err)}`)
    return false
  }
}

// Sends the alert unless it has already been sent. Never throws.
export async function alertOnce(env: Env, db: CatalogDb, orgId: string, kind: AlertKind): Promise<void> {
  try {
    const subject = await findAlertSubject(db, orgId, kind)
    if (subject) await sendAlert(env, db, kind, subject)
  } catch (err) {
    console.error(`[operator-alerts] ${kind} alert for ${orgId} not checked: ${reason(err)}`)
  }
}

export async function sendDeletionReminder(env: Env, db: CatalogDb, due: DueDeletion[]): Promise<void> {
  if (due.length === 0) return
  try {
    await send(env, `Databases due for deletion: ${due.length}`, [
      'These organizations were deleted more than 30 days ago. Nothing is removed until you do it.',
      '',
      ...due.map((row) => `${label(row)}, due since ${row.deleteAfter?.toISOString().slice(0, 10) ?? 'unknown'}`),
      '',
      `Delete one for good: ${COMMAND} purge --org-id <id>`,
    ])
    await recordDeletionReminders(db, due.map((row) => row.orgId))
  } catch (err) {
    console.error(`[operator-alerts] deletion reminder not sent: ${reason(err)}`)
  }
}
