/* Inventory Management — Service Worker
 *
 * OFFLINE STRATEGY (shell layer — data layer is handled by the app's own
 * IndexedDB fetch shim, which resolves /api reads locally BEFORE they ever
 * reach this worker):
 *
 *   • /api/*                     → pass straight to the network (when the app
 *                                  is offline the shim answers before us; a
 *                                  stray request simply fails normally)
 *   • /_next/static/* + assets   → cache-first (immutable hashed assets)
 *   • navigation (the app shell) → network-first, fall back to the cached
 *                                  shell when offline
 *   • dev-noise (HMR, devtools)  → never cache
 */

const SHELL_CACHE = 'ims-shell-v1'
const ASSET_CACHE = 'ims-assets-v1'

self.addEventListener('install', (event) => {
  self.skipWaiting()
  event.waitUntil(caches.open(SHELL_CACHE).then((c) => c.addAll(['/']).catch(() => {})))
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys()
      await Promise.all(keys.filter((k) => k !== SHELL_CACHE && k !== ASSET_CACHE).map((k) => caches.delete(k)))
      await self.clients.claim()
    })(),
  )
})

const DEV_NOISE = /(\/__next|webpack-hmr|chrome-extension|devtools|\.hot-update)/

self.addEventListener('fetch', (event) => {
  const req = event.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return
  if (DEV_NOISE.test(url.pathname)) return
  if (url.pathname.startsWith('/api/')) return // data layer: app shim owns offline

  // Hashed immutable assets → cache-first
  const isAsset = url.pathname.startsWith('/_next/static/') || /\.(svg|png|jpg|jpeg|gif|webp|ico|woff2?|ttf|css|js|map|webmanifest)$/.test(url.pathname)

  if (isAsset) {
    // Stale-while-revalidate: instant offline loads, background refresh.
    // (Production _next/static assets are content-hashed, so a cache hit is
    // always byte-correct; the revalidate keeps any non-hashed asset fresh.)
    event.respondWith(
      (async () => {
        const cached = await caches.match(req)
        const fetchAndUpdate = fetch(req).then((res) => {
          if (res.ok) {
            caches.open(ASSET_CACHE).then((c) => c.put(req, res.clone())).catch(() => {})
          }
          return res
        }).catch(() => null)
        if (cached) { fetchAndUpdate.catch(() => {}); return cached }
        const fresh = await fetchAndUpdate
        return fresh || new Response('', { status: 504 })
      })(),
    )
    return
  }

  // Navigation + everything else → network-first with offline fallback
  if (req.mode === 'navigate' || !isAsset) {
    event.respondWith(
      (async () => {
        try {
          const res = await fetch(req)
          if (res.ok && req.mode === 'navigate') {
            const c = await caches.open(SHELL_CACHE)
            c.put('/', res.clone())
          }
          return res
        } catch {
          const cached = (await caches.match(req)) || (await caches.match('/'))
          if (cached) return cached
          return new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain' } })
        }
      })(),
    )
  }
})
