'use client'

/**
 * PWA registration — installs the service worker (app shell offline cache)
 * after the page loads. Data-layer offline is handled separately by the
 * IndexedDB fetch shim (src/lib/offline), which resolves /api reads locally
 * before the service worker is ever consulted.
 *
 * PRODUCTION ONLY: in the dev server, chunk URLs are not content-hashed
 * (Turbopack reuses the same URL across edits), so a caching SW would serve
 * stale JavaScript after code changes. The app works fully offline via the
 * IndexedDB layer even without the SW — the SW only adds installable-PWA
 * app-shell caching for production builds.
 */

import { useEffect } from 'react'

const BASE = process.env.NEXT_PUBLIC_BASE_PATH || ''

export function PwaRegister() {
  useEffect(() => {
    if (process.env.NODE_ENV !== 'production') return
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return
    const onLoad = () => {
      navigator.serviceWorker.register(`${BASE}/sw.js`, { scope: `${BASE}/` }).catch(() => {
        /* registration is best-effort — the app works without it */
      })
    }
    if (document.readyState === 'complete') onLoad()
    else window.addEventListener('load', onLoad)
    return () => { window.removeEventListener('load', onLoad) }
  }, [])
  return null
}
