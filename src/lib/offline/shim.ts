/**
 * OFFLINE FETCH SHIM — the heart of offline-first operation.
 *
 * Wraps window.fetch BEFORE the app boots (see install.ts). Every request to
 * `${BASE}/api/*` is intercepted:
 *
 *   GET (online)  → real network; JSON responses are mirrored into the
 *                   IndexedDB cache. Network failure → fall back to cache.
 *   GET (offline) → served from the cache; a per-path default shape is
 *                   synthesised when even the cache is empty, so the UI never
 *                   crashes on a cold offline start.
 *   Mutations (online) → real network. If the connection drops mid-flight
 *                   the op is queued to the outbox and a synthetic response
 *                   is returned so the session degrades gracefully.
 *   Mutations (offline) → queued to the outbox with a negative temp id, the
 *                   equivalent change is applied to the local cache mirror
 *                   (see mutate.ts) and a synthetic response is returned.
 *                   The UI behaves exactly as if the op succeeded; the replay
 *                   engine (replay.ts) syncs everything when connectivity
 *                   returns.
 *
 * Offline authentication:
 *   - The logged-in session is persisted in the kv store so a refresh while
 *     offline rehydrates without the server.
 *   - On every successful ONLINE login the shim derives + stores
 *     sha256(salt:password) for that username (the plaintext never touches
 *     storage). While offline the same check lets the user sign in again on
 *     this device.
 *
 * Temp ids are negative epoch-ms numbers (≤ -1e12) which can never collide
 * with server-assigned positive auto-increment ids.
 */

import { useAuthStore } from '@/lib/auth-store'
import { cacheGet, cacheGetByKeyPrefix, cachePut, kvGet, kvSet, kvDelete, outboxAdd, OutboxItem } from './idb'
import { isOfflineNow, useOfflineStore, loadSimulatedPreference } from './net'
import { setRealFetch } from './real'
import { applyLocalMutation } from './mutate'

const BASE = process.env.NEXT_PUBLIC_BASE_PATH || ''

/* ── temp ids ────────────────────────────────────────────── */

let tempCounter = 0
export function nextTempId(): number {
  tempCounter = (tempCounter + 1) % 1000
  return -(Date.now() * 1000 + tempCounter)
}
export const TEMP_ID_RE = /-\d{13,}/

/* ── helpers ─────────────────────────────────────────────── */

function jsonResponse(body: unknown, status = 200, offlineTag?: string): Response {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (offlineTag) headers['x-ims-offline'] = offlineTag
  return new Response(JSON.stringify(body ?? null), { status, headers })
}

/** Default body for GET endpoints with an empty cache on a cold offline start. */
function defaultGetBody(apiPath: string): unknown {
  if (apiPath === '/dashboard') {
    return {
      enterpriseCount: 0, branchCount: 0, warehouseCount: 0, userCount: 0,
      productCount: 0, orderCount: 0, pendingOrderCount: 0, totalStockValue: 0,
      lowStockProducts: [], totalLots: 0, openLots: 0, stockInCount: 0, stockOutCount: 0,
    }
  }
  if (apiPath === '/analytics') {
    return { stockByWarehouse: [], stockByCategory: [], topProducts: [], recentActivity: [] }
  }
  if (apiPath === '/permissions') return { permissions: [], delegatable: [] }
  if (apiPath === '/attachments/meta-keys') return { keys: [] }
  if (apiPath === '/attachments/counts') return { counts: {} }
  if (apiPath === '/health') return { ok: true, offline: true }
  // /xxx/<id> detail endpoints → null; list endpoints → []
  return /\?[^]*$/.test(apiPath) || /\/[a-z0-9-]+\/\d+/.test(apiPath) ? null : []
}

function currentUserId(): number {
  return useAuthStore.getState().userId || 0
}

function cacheKey(userId: number, apiPath: string, search: string): string {
  return `u${userId}:${apiPath}${search}`
}

/* ── offline auth ────────────────────────────────────────── */

interface StoredCred { salt: string; hash: string; user: unknown; savedAt: number }

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('')
}

function randomSalt(): string {
  const b = new Uint8Array(16)
  crypto.getRandomValues(b)
  return Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('')
}

async function storeCredential(username: string, password: string, user: unknown): Promise<void> {
  try {
    const salt = randomSalt()
    const hash = await sha256Hex(`${salt}:${password}`)
    const cred: StoredCred = { salt, hash, user, savedAt: Date.now() }
    await kvSet(`cred:${username.toLowerCase()}`, cred)
    await kvSet('session', user)
  } catch { /* storage unavailable — offline login simply won't be offered */ }
}

async function verifyOfflineLogin(username: string, password: string): Promise<unknown | null> {
  try {
    const cred = await kvGet<StoredCred>(`cred:${username.toLowerCase()}`)
    if (!cred) return null
    const hash = await sha256Hex(`${cred.salt}:${password}`)
    if (hash !== cred.hash) return null
    return cred.user
  } catch { return null }
}

/* ── GET handling ────────────────────────────────────────── */

async function handleGet(real: typeof fetch, input: RequestInfo | URL, init: RequestInit | undefined, apiPath: string, search: string): Promise<Response> {
  // Session rehydration — kv-backed so refreshes survive offline.
  if (apiPath === '/auth') {
    if (isOfflineNow()) {
      const session = await kvGet<unknown>('session')
      if (session) {
        const uid = (session as { id?: number }).id || 0
        useOfflineStore.getState().refreshCounts(uid).catch(() => {})
        return jsonResponse(session, 200, 'hit')
      }
      return jsonResponse({ error: 'Unauthorized' }, 401, 'miss')
    }
    const res = await real(input as never, init as never)
    if (res.ok) {
      const user = await res.clone().json().catch(() => null)
      if (user && user.id) {
        await kvSet('session', user)
        // The outbox counts belong to THIS user — refresh as soon as the
        // session is known (not at install time, when the user is still 0).
        useOfflineStore.getState().refreshCounts(user.id).catch(() => {})
      }
    }
    return res
  }

  const uid = currentUserId()
  const key = cacheKey(uid, apiPath, search)

  // Detail GETs of records created offline → served from the pending-records map.
  const m = apiPath.match(/^\/([a-z0-9-]+)\/(-\d{13,})(\/.*)?$/)
  if (m) {
    const pending = await kvGet<Record<string, { record: unknown; collection: string }>>('pendingRecords') || {}
    const rec = pending[String(Number(m[2]))]
    if (rec) return jsonResponse(rec.record, 200, 'hit')
  }

  if (isOfflineNow()) {
    const hit = await cacheGet(key)
    if (hit) return jsonResponse(hit.body, 200, 'hit')
    // Detail GET of a REAL id while offline → find it in the cached collection list.
    const d = apiPath.match(/^\/([a-z0-9-]+)\/(\d+)$/)
    if (d) {
      const list = await cacheGetByKeyPrefix(`u${uid}:/${d[1]}`)
      for (const e of list) {
        if (!Array.isArray(e.body)) continue
        if (e.key.split('?')[0] !== `u${uid}:/${d[1]}`) continue
        const rec = (e.body as Array<Record<string, unknown>>).find((r) => Number(r.id) === Number(d[2]))
        if (rec) return jsonResponse(rec, 200, 'hit')
      }
    }
    return jsonResponse(defaultGetBody(apiPath), 200, 'default')
  }

  // Online: network first, cache mirror, cache fallback on network error.
  try {
    const res = await real(input as never, init as never)
    if (res.ok) {
      const ct = res.headers.get('content-type') || ''
      if (ct.includes('application/json')) {
        const body = await res.clone().json().catch(() => null)
        if (body !== null) await cachePut(key, body)
      }
    }
    return res
  } catch {
    const hit = await cacheGet(key)
    if (hit) return jsonResponse(hit.body, 200, 'stale')
    const def = defaultGetBody(apiPath)
    if (def !== null) return jsonResponse(def, 200, 'default')
    throw new Error('Network unavailable and no cached data for this request')
  }
}

/* ── FormData (attachment) serialization ─────────────────── */

async function serializeForm(init: RequestInit | undefined): Promise<{ __form: Array<{ name: string; value: string | Blob }> } | null> {
  const body = (init as { body?: FormData } | undefined)?.body
  if (!body || typeof (body as FormData).entries !== 'function') return null
  const entries: Array<{ name: string; value: string | Blob }> = []
  for (const [name, value] of (body as FormData).entries()) {
    entries.push({ name, value: typeof value === 'string' ? value : value })
  }
  return { __form: entries }
}

/* ── mutation queueing ───────────────────────────────────── */

async function enqueue(method: string, apiPath: string, body: unknown, tempId?: number): Promise<OutboxItem> {
  const item: Omit<OutboxItem, 'id'> = {
    ts: Date.now(),
    method: method as OutboxItem['method'],
    path: apiPath,
    body,
    userId: currentUserId(),
    tempId,
    status: 'pending',
    tries: 0,
  }
  await outboxAdd(item)
  await useOfflineStore.getState().refreshCounts(currentUserId())
  return item as OutboxItem
}

async function handleMutation(real: typeof fetch, input: RequestInfo | URL, init: RequestInit | undefined, method: string, apiPath: string, search: string): Promise<Response> {
  /* ─ auth endpoints never hit the outbox ─ */
  if (apiPath === '/auth' && (method === 'DELETE')) {
    if (isOfflineNow()) { await kvDelete('session'); return jsonResponse({ ok: true }, 200, 'hit') }
    const res = await real(input as never, init as never)
    if (res.ok) await kvDelete('session')
    return res
  }
  if (apiPath === '/auth' && method === 'POST') {
    let parsed: { action?: string; username?: string; password?: string } = {}
    try { parsed = JSON.parse(String((init as { body?: string })?.body || '{}')) } catch { /* noop */ }
    if (parsed.action === 'logout') {
      if (isOfflineNow()) { await kvDelete('session'); return jsonResponse({ ok: true }, 200, 'hit') }
      const res = await real(input as never, init as never)
      if (res.ok) await kvDelete('session')
      return res
    }
    // login
    if (isOfflineNow()) {
      const user = await verifyOfflineLogin(String(parsed.username || ''), String(parsed.password || ''))
      if (user) { await kvSet('session', user); return jsonResponse(user, 200, 'hit') }
      return jsonResponse({ error: 'Offline sign-in unavailable for this account (sign in once online to enable it)' }, 401, 'miss')
    }
    const res = await real(input as never, init as never)
    if (res.ok) {
      const user = await res.clone().json().catch(() => null)
      if (user && user.id) await storeCredential(String(parsed.username || ''), String(parsed.password || ''), user)
    }
    return res
  }

  /* ─ parse JSON body (attachments arrive as FormData) ─ */
  let body: unknown = undefined
  const rawBody = (init as { body?: unknown } | undefined)?.body
  if (rawBody instanceof FormData) {
    body = await serializeForm(init)
  } else if (typeof rawBody === 'string' && rawBody) {
    try { body = JSON.parse(rawBody) } catch { body = rawBody }
  }

  const queueAndSynthesize = async (): Promise<Response> => {
    const isCreate = method === 'POST'
    const tempId = isCreate ? nextTempId() : undefined
    await enqueue(method, apiPath + search, body, tempId)
    // applyLocalMutation mirrors the change into the cached lists and may
    // return a synthetic response with a richer shape (e.g. /products/register)
    const override = await applyLocalMutation(method, apiPath, search, body, tempId)
    if (override !== undefined) return jsonResponse(override, 200, 'queued')
    if (isCreate) {
      const record = typeof body === 'object' && body !== null
        ? { ...(body as Record<string, unknown>), id: tempId, __offline: true }
        : { ok: true, id: tempId, __offline: true }
      return jsonResponse(record, 200, 'queued')
    }
    return jsonResponse({ ok: true, __offline: true }, 200, 'queued')
  }

  if (isOfflineNow()) return queueAndSynthesize()

  /* ─ online: try the network; a mid-flight drop degrades to queue ─ */
  try {
    return await real(input as never, init as never)
  } catch {
    return queueAndSynthesize()
  }
}

/* ── shim install ────────────────────────────────────────── */

let installed = false

export function installOffline(): void {
  if (installed || typeof window === 'undefined') return
  installed = true
  const real = window.fetch.bind(window)
  setRealFetch(real)

  window.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    try {
      const url = new URL(input instanceof Request ? input.url : String(input), window.location.href)
      const apiPrefix = `${BASE}/api`
      if (!url.pathname.startsWith(apiPrefix)) {
        return real(input as never, init as never)
      }
      const after = url.pathname.slice(apiPrefix.length) || '/'
      const apiPath = after.startsWith('/') ? after : `/${after}`
      const method = (init?.method || (input instanceof Request ? input.method : 'GET') || 'GET').toUpperCase()

      if (method === 'GET' || method === 'HEAD') {
        return handleGet(real, input, init, apiPath, url.search)
      }
      return handleMutation(real, input, init, method, apiPath, url.search)
    } catch (e) {
      return Promise.reject(e)
    }
  }) as typeof fetch

  /* network state listeners */
  const net = useOfflineStore.getState()
  net.setOnline(typeof navigator === 'undefined' ? true : navigator.onLine)
  // Restore the persisted "simulate offline" preference (survives reloads).
  const simPref = loadSimulatedPreference()
  if (simPref !== net.simulated) net.setSimulated(simPref)
  window.addEventListener('online', () => {
    useOfflineStore.getState().setOnline(true)
    // auto-replay when connectivity returns (dynamic import breaks the cycle)
    import('./replay').then((m) => { m.flushOutbox().catch(() => {}) }).catch(() => {})
  })
  window.addEventListener('offline', () => {
    useOfflineStore.getState().setOnline(false)
  })
  useOfflineStore.getState().setBooted()
  useOfflineStore.getState().refreshCounts(currentUserId()).catch(() => {})
}
