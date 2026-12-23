/**
 * Offline Storage — IndexedDB wrapper (promise-based, dependency-free)
 *
 * Three object stores:
 *   cache   — every successful GET /api response, keyed `u<userId>:<path><query>`
 *             (parsed JSON body + timestamp). This is the local mirror the app
 *             reads from whenever the network is unavailable.
 *   outbox  — queued mutations created while offline. Each item keeps the exact
 *             method/path/body so it can be replayed verbatim when connectivity
 *             returns. Status: 'pending' (replayable) | 'failed' (server 4xx —
 *             needs human attention, listed in the Sync Center).
 *   kv      — small key/value pairs: cached session, offline login credential
 *             checks, pending synthetic records (tempId → record), stale markers.
 *
 * Every operation is fully guarded: in private-browsing modes or environments
 * where IndexedDB is unavailable, all functions resolve to null/false instead
 * of throwing, and the app degrades to online-only behaviour.
 */

export interface CacheEntry {
  key: string
  ts: number
  body: unknown
}

export type OutboxStatus = 'pending' | 'failed'

export interface OutboxItem {
  id?: number
  ts: number
  method: 'POST' | 'PUT' | 'DELETE' | 'PATCH'
  /** Path AFTER the /api prefix, including query string. e.g. "/customers" */
  path: string
  /** Parsed JSON body. FormData posts are stored as { __form: [{name, value}] } */
  body: unknown
  userId: number
  /** Negative temp id assigned to created records (POST only). */
  tempId?: number
  status: OutboxStatus
  tries: number
  lastError?: string
}

interface KvEntry {
  key: string
  value: unknown
}

const DB_NAME = 'ims-offline'
const DB_VERSION = 1

let dbPromise: Promise<IDBDatabase | null> | null = null

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains('cache')) db.createObjectStore('cache', { keyPath: 'key' })
        if (!db.objectStoreNames.contains('outbox')) {
          const s = db.createObjectStore('outbox', { keyPath: 'id', autoIncrement: true })
          s.createIndex('status', 'status')
          s.createIndex('userId', 'userId')
        }
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'key' })
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
      req.onblocked = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
  return dbPromise
}

function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
  return openDb().then((db) => {
    if (!db) return null
    return new Promise<T | null>((resolve) => {
      try {
        const t = db.transaction(store, mode)
        const req = fn(t.objectStore(store))
        req.onsuccess = () => resolve(req.result as T)
        req.onerror = () => resolve(null)
        t.onabort = () => resolve(null)
      } catch {
        resolve(null)
      }
    })
  })
}

/* ── cache store ─────────────────────────────────────────── */

export async function cachePut(key: string, body: unknown): Promise<void> {
  const entry: CacheEntry = { key, ts: Date.now(), body }
  await tx('cache', 'readwrite', (s) => s.put(entry))
}

export async function cacheGet(key: string): Promise<CacheEntry | null> {
  return (await tx<CacheEntry>('cache', 'readonly', (s) => s.get(key))) || null
}

export async function cacheGetByKeyPrefix(prefix: string): Promise<CacheEntry[]> {
  const all = (await tx<CacheEntry[]>('cache', 'readonly', (s) => s.getAll())) || []
  return all.filter((e) => e.key.startsWith(prefix))
}

export async function cacheDeleteAll(): Promise<void> {
  await tx('cache', 'readwrite', (s) => s.clear())
}

/* ── outbox store ────────────────────────────────────────── */

export async function outboxAdd(item: Omit<OutboxItem, 'id'>): Promise<number | null> {
  const r = await tx<IDBValidKey>('outbox', 'readwrite', (s) => s.add(item as OutboxItem))
  return typeof r === 'number' ? r : null
}

export async function outboxAll(userId?: number): Promise<OutboxItem[]> {
  const all = (await tx<OutboxItem[]>('outbox', 'readonly', (s) => s.getAll())) || []
  return (userId === undefined ? all : all.filter((i) => i.userId === userId)).sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
}

export async function outboxUpdate(item: OutboxItem): Promise<void> {
  await tx('outbox', 'readwrite', (s) => s.put(item))
}

export async function outboxDelete(id: number): Promise<void> {
  await tx('outbox', 'readwrite', (s) => s.delete(id))
}

export async function outboxCounts(userId?: number): Promise<{ pending: number; failed }> {
  const items = await outboxAll(userId)
  let pending = 0
  let failed = 0
  for (const i of items) {
    if (i.status === 'failed') failed++
    else pending++
  }
  return { pending, failed }
}

/* ── kv store ────────────────────────────────────────────── */

export async function kvSet(key: string, value: unknown): Promise<void> {
  const entry: KvEntry = { key, value }
  await tx('kv', 'readwrite', (s) => s.put(entry))
}

export async function kvGet<T = unknown>(key: string): Promise<T | null> {
  const e = await tx<KvEntry>('kv', 'readonly', (s) => s.get(key))
  return e ? (e.value as T) : null
}

export async function kvDelete(key: string): Promise<void> {
  await tx('kv', 'readwrite', (s) => s.delete(key))
}

/* ── global wipe (Sync Center "Clear offline data") ──────── */

export async function wipeAll(): Promise<void> {
  await tx('cache', 'readwrite', (s) => s.clear())
  await tx('outbox', 'readwrite', (s) => s.clear())
  await tx('kv', 'readwrite', (s) => s.clear())
}
