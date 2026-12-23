'use client'

/**
 * Offline Network State — Zustand store shared by the fetch shim, the replay
 * engine and the Sync Center UI.
 *
 * `simulated` lets the user force the app offline from the Sync Center even
 * while the browser still has connectivity — this is how offline behaviour is
 * demonstrated and tested without unplugging the network.
 */

import { create } from 'zustand'
import { outboxCounts } from './idb'

export interface OfflineNetState {
  /** Real browser connectivity (navigator.onLine, kept fresh via events). */
  online: boolean
  /** User-forced offline simulation (Sync Center toggle). */
  simulated: boolean
  /** A replay pass is currently running. */
  syncing: boolean
  /** Queued outbox items waiting to be replayed (current user). */
  pending: number
  /** Outbox items the server permanently rejected (4xx) — need review. */
  failed: number
  /** Epoch ms of the last successful full re-sync, null if never. */
  lastSyncAt: number | null
  /** True once the shim + listeners are wired up. */
  booted: boolean
  setOnline: (v: boolean) => void
  setSimulated: (v: boolean) => void
  setSyncing: (v: boolean) => void
  setCounts: (pending: number, failed: number) => void
  setLastSync: (v: number | null) => void
  setBooted: () => void
  refreshCounts: (userId?: number) => Promise<void>
}

export const useOfflineStore = create<OfflineNetState>()((set) => ({
  online: true,
  simulated: false,
  syncing: false,
  pending: 0,
  failed: 0,
  lastSyncAt: null,
  booted: false,
  setOnline: (v) => set({ online: v }),
  setSimulated: (v) => set({ simulated: v }),
  setSyncing: (v) => set({ syncing: v }),
  setCounts: (pending, failed) => set({ pending, failed }),
  setLastSync: (v) => set({ lastSyncAt: v }),
  setBooted: () => set({ booted: true }),
  refreshCounts: async (userId) => {
    const c = await outboxCounts(userId)
    set({ pending: c.pending, failed: c.failed })
  },
}))

/** Persist the "simulate offline" preference across page reloads so an
 *  offline session survives a refresh exactly like a real disconnection. */
const SIM_KEY = 'ims-simulated-offline'
export function loadSimulatedPreference(): boolean {
  if (typeof window === 'undefined') return false
  try { return window.localStorage.getItem(SIM_KEY) === '1' } catch { return false }
}
export function saveSimulatedPreference(v: boolean): void {
  if (typeof window === 'undefined') return
  try { window.localStorage.setItem(SIM_KEY, v ? '1' : '0') } catch { /* ignore */ }
}

/** The app is effectively offline when the browser is offline OR the user
 *  has switched the Sync Center's "simulate offline" toggle on. */
export function isOfflineNow(): boolean {
  const s = useOfflineStore.getState()
  if (s.simulated) return true
  if (typeof navigator === 'undefined') return !s.online
  return !navigator.onLine || !s.online
}
