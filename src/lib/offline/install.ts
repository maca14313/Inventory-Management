/**
 * OFFLINE BOOTSTRAP — import for its side effect (first import in page.tsx).
 * Installs the fetch shim BEFORE the app renders so every /api call —
 * including the session rehydration GET on mount — flows through the
 * offline-aware layer. Also starts the 30 s auto-sync poll.
 */

import { installOffline } from './shim'

if (typeof window !== 'undefined') {
  installOffline()
  // Auto-sync poll — started in a microtask so the module never blocks paint.
  import('./replay').then((m) => m.startAutoSyncPoll()).catch(() => {})
}
