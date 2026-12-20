/**
 * Playback-priority gate.
 *
 * While a track the user just pressed play on is still starting (cold load
 * until the `playing` event), that track is the only song allowed to use
 * download bandwidth. Background work — prefix/cache warming, search and
 * next-track prefetch, explicit offline downloads of other songs — pauses
 * and resumes automatically once playback actually starts (or the start
 * fails / is paused by the user).
 */
type Listener = (gatedTrackId: string | null) => void;

let gatedTrackId: string | null = null;
let safetyTimer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<Listener>();

function notify() {
  for (const listener of listeners) {
    try { listener(gatedTrackId); } catch { /* a listener must not break playback */ }
  }
}

/** Begin gating for a track that is starting. Rapid skipping re-gates to the latest track. */
export function beginPlaybackPriority(trackId: string): void {
  if (gatedTrackId === trackId) return;
  gatedTrackId = trackId;
  clearTimeout(safetyTimer);
  // Loading has its own 30s timeout that releases via failPlayback; this is
  // only a backstop so background work can never stay paused forever.
  safetyTimer = setTimeout(() => releasePlaybackPriority(), 60_000);
  console.info('[playback-priority] gate on', trackId);
  notify();
}

/** Release the gate. Pass a track id to only release if it still owns the gate. */
export function releasePlaybackPriority(trackId?: string): void {
  if (!gatedTrackId) return;
  if (trackId !== undefined && trackId !== gatedTrackId) return;
  console.info('[playback-priority] gate off', gatedTrackId);
  gatedTrackId = null;
  clearTimeout(safetyTimer);
  notify();
}

export function playbackPriorityTrack(): string | null {
  return gatedTrackId;
}

/** True when background downloads for `trackId` must wait. The starting track itself is exempt. */
export function downloadsPausedFor(trackId: string): boolean {
  return gatedTrackId !== null && gatedTrackId !== trackId;
}

export function subscribePlaybackPriority(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
