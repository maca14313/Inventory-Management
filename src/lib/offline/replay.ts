/**
 * REPLAY ENGINE — syncs the offline outbox with the server.
 *
 * flushOutbox() runs when connectivity returns (browser 'online' event, the
 * 30-second poll while items are queued, or the Sync Center's "Sync now").
 *
 * Ordering & id remapping:
 *   Items replay strictly in creation order. Temp ids (negative, ≤ -1e12) are
 *   rewritten to the real server ids returned by earlier successful replays —
 *   both inside JSON bodies and inside URL paths (deep walk + string scan),
 *   so dependent chains (create customer → sale with that customer → payment)
 *   replay exactly as the user performed them.
 *
 * Failure taxonomy per item:
 *   • 2xx            → success, item deleted from the outbox
 *   • 400/403/404/409/422 → PERMANENT — marked 'failed' with the server's
 *                      message, surfaced in the Sync Center for human review
 *                      (retry or discard). The item stays queryable there.
 *   • 401            → session expired — replay halts, item stays pending so
 *                      it syncs automatically after the next sign-in
 *   • 5xx / network  → transient — tries++ and the pass halts (the server is
 *                      unreachable or struggling); retried on the next pass
 *
 * After any successful pass the full data set is re-fetched and mirrored into
 * the cache (resyncAll), then an 'ims:resync' event tells the UI to reload.
 */

import { useAuthStore } from '@/lib/auth-store'
import { cachePut, kvDelete, outboxAll, outboxDelete, outboxUpdate, OutboxItem } from './idb'
import { useOfflineStore } from './net'
import { getRealFetch } from './real'

const BASE = process.env.NEXT_PUBLIC_BASE_PATH || ''

/* ── id remapping ────────────────────────────────────────── */

function remapValue(value: unknown, idMap: Map<number, number>): unknown {
  if (idMap.size === 0) return value
  if (typeof value === 'number') {
    if (value <= -1e12 && idMap.has(value)) return idMap.get(value)
    return value
  }
  if (typeof value === 'string') {
    // Replace every temp id appearing inside the string (e.g. "-1770000000000"
    // inside notes, sourceRefs or FormData string fields).
    return value.replace(/-\d{13,}/g, (m) => {
      const n = Number(m)
      const mapped = idMap.get(n)
      return mapped !== undefined ? String(mapped) : m
    })
  }
  if (Array.isArray(value)) return value.map((v) => remapValue(v, idMap))
  if (value && typeof value === 'object') {
    // FormData wrappers: walk each entry's string value (entityId etc.)
    if ('__form' in (value as Record<string, unknown>)) {
      const entries = (value as { __form: Array<{ name: string; value: string | Blob }> }).__form
      return {
        __form: entries.map((e) => ({
          name: e.name,
          value: typeof e.value === 'string' ? remapValue(e.value, idMap) : e.value,
        })),
      }
    }
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = k === '__offline' ? v : remapValue(v, idMap)
    }
    return out
  }
  return value
}

function remapPath(path: string, idMap: Map<number, number>): string {
  if (idMap.size === 0) return path
  return path.replace(/-\d{13,}/g, (m) => {
    const mapped = idMap.get(Number(m))
    return mapped !== undefined ? String(mapped) : m
  })
}

/* ── FormData reconstruction ─────────────────────────────── */

function rebuildForm(body: unknown): FormData | null {
  if (!body || typeof body !== 'object' || !('__form' in body)) return null
  const fd = new FormData()
  const entries = (body as { __form: Array<{ name: string; value: string | Blob }> }).__form
  for (const e of entries || []) fd.append(e.name, e.value)
  return fd
}

/* ── the flush pass ──────────────────────────────────────── */

let flushing = false

export interface FlushResult { synced: number; failed: number; halted?: 'offline' | 'auth' | 'server' }

export async function flushOutbox(): Promise<FlushResult> {
  const net = useOfflineStore.getState()
  if (flushing || !net.online || net.simulated) return { synced: 0, failed: 0, halted: 'offline' }
  const auth = useAuthStore.getState()
  if (!auth.isLoggedIn || !auth.userId) return { synced: 0, failed: 0, halted: 'auth' }

  flushing = true
  net.setSyncing(true)
  const result: FlushResult = { synced: 0, failed: 0 }

  try {
    const items = (await outboxAll(auth.userId)).filter((i) => i.status === 'pending')
    if (items.length === 0) return result

    const real = getRealFetch()
    const idMap = new Map<number, number>()
    const headers = (): Record<string, string> => ({
      'Content-Type': 'application/json',
      ...useAuthStore.getState().getAuthHeaders(),
    })

    for (const item of items) {
      let res: Response
      try {
        const fd = rebuildForm(item.body)
        const path = remapPath(item.path, idMap)
        res = await real(`${BASE}/api${path}`, {
          method: item.method,
          headers: fd ? useAuthStore.getState().getAuthHeaders() : headers(),
          body: fd ? fd : item.body !== undefined ? JSON.stringify(remapValue(item.body, idMap)) : undefined,
        })
      } catch {
        // Network dropped mid-flush — stop, retry next pass.
        result.halted = 'offline'
        break
      }

      if (res.ok) {
        // Record the real id for created records so dependents can be remapped.
        if (item.tempId !== undefined) {
          try {
            const created = await res.clone().json().catch(() => null)
            if (created && typeof created === 'object') {
              const c = created as Record<string, unknown>
              if (typeof c.id === 'number') {
                idMap.set(item.tempId, c.id)
              } else if (Array.isArray(c.products) && c.products.length > 0) {
                // /products/register returns { products: [...] } — ids in order
                const first = (c.products as Array<Record<string, unknown>>)[0]
                if (typeof first.id === 'number') idMap.set(item.tempId, first.id)
              }
            }
          } catch { /* response unreadable — nothing to remap */ }
        }
        await outboxDelete(item.id!)
        result.synced++
        continue
      }

      if (res.status === 401) {
        result.halted = 'auth'
        break
      }

      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        // Permanent rejection — keep for review in the Sync Center.
        const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }))
        item.status = 'failed'
        item.lastError = (err as { error?: string }).error || `Server rejected (${res.status})`
        await outboxUpdate(item)
        result.failed++
        continue
      }

      // 5xx / 429 — transient, try again on the next pass.
      item.tries = (item.tries || 0) + 1
      item.lastError = `Server busy (${res.status})`
      await outboxUpdate(item)
      result.halted = 'server'
      break
    }
  } finally {
    flushing = false
    net.setSyncing(false)
  }

  const store = useOfflineStore.getState()
  await store.refreshCounts(auth.userId)
  if (result.synced > 0) {
    // Clean up pendingRecords for everything that now has a real id.
    await kvDelete('pendingRecords')
    await resyncAll()
    useOfflineStore.getState().setLastSync(Date.now())
    window.dispatchEvent(new CustomEvent('ims:resync', { detail: { synced: result.synced } }))
  }
  return result
}

/* ── full re-mirror of every list the app uses ───────────── */

const RESYNC_ENDPOINTS = [
  '/dashboard', '/analytics', '/enterprises', '/branches', '/warehouses', '/users',
  '/categories', '/conditions', '/suppliers', '/products', '/stock', '/orders',
  '/audit', '/features', '/stock-out', '/stock-in', '/attachments',
  '/attachments/meta-keys', '/attachments/counts', '/permissions', '/taxes',
  '/lots', '/expenses', '/sales?limit=500', '/non-returnables', '/returns',
]

export async function resyncAll(): Promise<void> {
  const auth = useAuthStore.getState()
  if (!auth.isLoggedIn) return
  const real = getRealFetch()
  const h = {
    'Content-Type': 'application/json',
    ...auth.getAuthHeaders(),
  }
  const uid = auth.userId || 0
  await Promise.allSettled(
    RESYNC_ENDPOINTS.map(async (ep) => {
      try {
        const res = await real(`${BASE}/api${ep}`, { headers: h })
        if (!res.ok) return
        const ct = res.headers.get('content-type') || ''
        if (!ct.includes('application/json')) return
        const body = await res.json().catch(() => null)
        if (body === null) return
        await cachePut(`u${uid}:${ep}`, body)
      } catch { /* endpoint unavailable — keep the old mirror */ }
    }),
  )
}

/* ── Sync Center helpers ─────────────────────────────────── */

export async function retryFailed(userId: number): Promise<void> {
  const items = await outboxAll(userId)
  for (const i of items) {
    if (i.status === 'failed') {
      i.status = 'pending'
      i.tries = 0
      i.lastError = undefined
      await outboxUpdate(i)
    }
  }
  await useOfflineStore.getState().refreshCounts(userId)
}

export async function discardFailed(userId: number): Promise<void> {
  const items = await outboxAll(userId)
  for (const i of items) {
    if (i.status === 'failed') await outboxDelete(i.id!)
  }
  await useOfflineStore.getState().refreshCounts(userId)
}

/** Periodic auto-sync while online with queued work (30 s). */
export function startAutoSyncPoll(): void {
  if (typeof window === 'undefined') return
  window.setInterval(() => {
    const s = useOfflineStore.getState()
    if (s.online && !s.simulated && !s.syncing) {
      const auth = useAuthStore.getState()
      // Refresh counts first — the queue may belong to a session that logged
      // in after install (e.g. right after a page reload).
      s.refreshCounts(auth.userId || undefined).then(() => {
        const now = useOfflineStore.getState()
        if (now.online && !now.simulated && !now.syncing && now.pending > 0) {
          flushOutbox().catch(() => {})
        }
      }).catch(() => {})
    }
  }, 30_000)
}
