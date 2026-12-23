/**
 * Real-fetch holder — the pristine window.fetch captured BEFORE the offline
 * shim wraps it. Both the shim and the replay engine import from here, which
 * keeps them free of a circular dependency.
 */

let realFetch: typeof fetch | null = null

export function setRealFetch(f: typeof fetch): void {
  realFetch = f
}

export function getRealFetch(): typeof fetch {
  // Fallback: if somehow asked before install, use the global (no shim active).
  return realFetch ?? (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : (null as never))
}
