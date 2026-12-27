import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Env } from '../types'
import { closePresence, TenantPresence, verifyPresenceConnection } from './tenant-presence'

const status = vi.hoisted(() => ({ read: vi.fn() }))
vi.mock('../lib/tenant-lifecycle', () => ({ getTenantStatus: status.read }))
vi.mock('../db/catalog', () => ({ getCatalogDb: () => ({}) }))
const session = vi.hoisted(() => ({ verify: vi.fn() }))
vi.mock('../middleware/clerk-auth', () => ({ verifySession: session.verify }))
vi.mock('@clerk/backend', () => ({ createClerkClient: () => ({ users: { getUser: async () => ({ emailAddresses: [] }) } }) }))
// The real base class only loads inside the Workers runtime.
vi.mock('partyserver', () => ({
  Server: class {
    broadcast() {}
  },
  getServerByName: async (room: unknown) => room,
}))

function openRoom() {
  const storage = new Map<string, unknown>()
  const alarms: number[] = []
  let sockets = [1, 2].map(() => ({
    state: { userId: 'u', connectedAt: 0, lastSeen: Date.now() },
    close: vi.fn(function (this: unknown) {
      sockets = sockets.filter((socket) => socket !== this)
    }),
  }))
  const all = sockets
  const room = Object.assign(Object.create(TenantPresence.prototype) as TenantPresence, {
    name: 'org_1',
    env: {},
    getConnections: () => sockets,
    ctx: {
      storage: {
        get: async (key: string) => storage.get(key),
        put: async (key: string, value: unknown) => void storage.set(key, value),
        setAlarm: async (at: number) => void alarms.push(at),
      },
    },
  })
  return { room, all, alarms }
}

beforeEach(() => {
  status.read.mockReset().mockResolvedValue('active')
  session.verify.mockReset().mockResolvedValue({ ok: true, userId: 'user_1', orgId: 'org_1', orgRole: 'org:member' })
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

describe('tenant presence and the tenant status (AC-16)', () => {
  const connect = () =>
    verifyPresenceConnection(new Request('https://app.test/api/party/x/org_1?token=t'), 'org_1', {} as Env) as Promise<Response>

  it('lets people in only while the tenant is active', async () => {
    expect(await connect()).toBeInstanceOf(Request)
    status.read.mockResolvedValue('pending_deletion')
    expect((await connect()).status).toBe(403)
    status.read.mockRejectedValue(new Error('down'))
    expect((await connect()).status).toBe(503)
  })

  it('applies the login check of the API, and its own room only (spec 0007, AC-2)', async () => {
    session.verify.mockResolvedValue({ ok: false, code: 'invalid_token' })
    expect((await connect()).status).toBe(401)
    session.verify.mockResolvedValue({ ok: false, code: 'server_config' })
    expect((await connect()).status).toBe(500)
    session.verify.mockResolvedValue({ ok: true, userId: 'user_1', orgId: 'org_2', orgRole: 'org:member' })
    expect((await connect()).status).toBe(403)
    expect(status.read).not.toHaveBeenCalled()
  })

  it('closes every socket at once when the tenant is deleted', async () => {
    const { room, all } = openRoom()
    await closePresence({ TENANT_PRESENCE: room } as unknown as Env, 'org_1')
    for (const socket of all) expect(socket.close).toHaveBeenCalledWith(1008, 'Workspace is not available')
  })

  it('checks again every 5 minutes, and closes when the status changed', async () => {
    vi.useFakeTimers()
    try {
      const { room, all, alarms } = openRoom()
      await room.onAlarm()
      await room.onAlarm()
      expect(status.read).toHaveBeenCalledTimes(1)
      expect(alarms).toHaveLength(2)

      vi.advanceTimersByTime(5 * 60_000)
      for (const socket of all) socket.state.lastSeen = Date.now()
      status.read.mockResolvedValue('suspended')
      await room.onAlarm()
      for (const socket of all) expect(socket.close).toHaveBeenCalledTimes(1)
      expect(alarms).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps people online when the catalog cannot be read', async () => {
    const { room, all, alarms } = openRoom()
    status.read.mockRejectedValue(new Error('down'))
    await room.onAlarm()
    for (const socket of all) expect(socket.close).not.toHaveBeenCalled()
    expect(alarms).toHaveLength(1)
  })
})
