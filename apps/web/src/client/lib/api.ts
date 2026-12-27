import { hc } from 'hono/client'
// Type-only import — erased at compile time (verbatimModuleSyntax), so none
// of the Worker's runtime code (Drizzle, Neon, Clerk backend SDK, etc.) ever
// makes it into the client bundle. Only the route *shape* is shared.
import type { AppType } from '../../worker'
import { toast } from 'sonner'
import { ShownApiError } from './api-error'

// Same-origin in production (the Worker serves both the API and the built
// assets). In dev, @cloudflare/vite-plugin proxies /api/* to the Worker
// running inside Vite's dev server, so this still works unmodified.

export type GetToken = (options?: { skipCache?: boolean }) => Promise<string | null>

// What main.tsx does about two answers any request can get. Registered from
// there, because importing router.tsx here would form a loop.
interface ApiHandlers {
  // The API keeps refusing the session while Clerk still says signed in.
  onSessionProblem: () => void
  // This organization's workspace is locked or gone.
  onWorkspaceUnavailable: () => void
}
let handlers: ApiHandlers | null = null

export function setApiHandlers(next: ApiHandlers): void {
  handlers = next
}

// The API's own `code` (worker/lib/errors.ts). Never act on the status alone:
// other routes also answer 404 and 409.
async function readFailure(response: Response): Promise<{ code?: unknown; error?: unknown }> {
  // A copy, so the caller can still read the body.
  const body: unknown = await response.clone().json().catch(() => null)
  return typeof body === 'object' && body !== null ? body : {}
}

export function apiClient(getToken: GetToken) {
  return hc<AppType>('/', {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const send = (token: string | null) => {
        const headers = new Headers(init?.headers)
        if (token) headers.set('Authorization', `Bearer ${token}`)
        return fetch(input, { ...init, headers })
      }

      let response = await send(await getToken())

      // The token was refused: get a fresh one and try once more. Safe for
      // writes too, because a 401 is answered before any route runs.
      if (response.status === 401) {
        let fresh: string | null
        try {
          fresh = await getToken({ skipCache: true })
        } catch (error) {
          handlers?.onSessionProblem()
          throw error
        }
        if (!fresh) {
          // Signed out. A hard redirect (not router.navigate) is deliberate: it
          // forces ClerkProvider and the TanStack Query cache to remount clean
          // rather than carrying over any in-memory state from the dead session.
          window.location.href = '/sign-in'
          return response
        }
        response = await send(fresh)
        // No redirect here: /sign-in sends a signed in person straight back,
        // which would loop.
        if (response.status === 401) handlers?.onSessionProblem()
      }

      if (response.ok) return response

      const { code, error } = await readFailure(response)
      switch (code) {
        case 'tenant_inactive':
        case 'tenant_missing':
          handlers?.onWorkspaceUnavailable()
          break
        // Reached when a role changed while the screen was open.
        case 'admin_only':
        case 'rate_limited':
        case 'tenant_unavailable':
        case 'database_unavailable': {
          const message = typeof error === 'string' ? error : 'Something went wrong. Try again shortly'
          // One toast per code, however many requests fail together.
          toast.error(message, { id: code })
          throw new ShownApiError(message, response.status, code)
        }
      }
      return response
    },
  })
}

export type ApiClient = ReturnType<typeof apiClient>
