import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';

/**
 * InnerTube visitorData persistence.
 *
 * Stage 0 proof: cold calls work without visitorData, but reusing the
 * server-issued value improves player-endpoint reliability, and the server
 * rotates it — re-persist on change. Stored in localStorage for synchronous
 * reads and mirrored to Capacitor Preferences (native, survives web-view
 * storage purges) on device.
 */
const KEY = 'sonora:innertube-visitor-data';
let cached: string | null | undefined;
let hydrated = false;

export function getVisitorData(): string | null {
  if (cached !== undefined) return cached;
  try {
    cached = localStorage.getItem(KEY);
  } catch {
    cached = null;
  }
  if (!hydrated) {
    hydrated = true;
    if (Capacitor.isNativePlatform()) {
      void Preferences.get({ key: KEY }).then(({ value }) => {
        if (value && value !== cached) {
          cached = value;
          try { localStorage.setItem(KEY, value); } catch { /* mirror is best-effort */ }
        }
      }).catch(() => {});
    }
  }
  return cached;
}

export function setVisitorData(value: unknown): void {
  if (typeof value !== 'string' || !value || value === cached) return;
  cached = value;
  try { localStorage.setItem(KEY, value); } catch { /* Preferences mirror below */ }
  if (Capacitor.isNativePlatform()) {
    void Preferences.set({ key: KEY, value }).catch(() => {});
  }
}

export function clearVisitorData(): void {
  cached = null;
  try { localStorage.removeItem(KEY); } catch { /* ignore */ }
  if (Capacitor.isNativePlatform()) {
    void Preferences.remove({ key: KEY }).catch(() => {});
  }
}
