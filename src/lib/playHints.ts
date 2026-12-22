import { LOCAL_ONLY } from './localOnly.js';
import { isYoutubeTrack, youtubeVideoId } from './ytmusic/youtubeMusic.js';
import type { Track } from '../types/index.js';

/**
 * Play hints (local-only IPA): resolve a track's stream URL before the
 * tap lands, so the click never waits on an InnerTube round trip.
 * Modeled on Spotless's play hints: a row touch-down (or the top search
 * results rendering) starts the normal resolve at background priority,
 * which fills the resolver cache; the play that follows is a cache hit.
 *
 * Every cold hint is a `/player` call, so they are rationed: one hint
 * resolve in flight, at most HINTS_PER_MINUTE network resolves per
 * rolling minute, and a track hinted once is not hinted again for
 * HINT_AGAIN_MS (its URL is cached for hours anyway). Scrolling a list
 * therefore cannot spam InnerTube. Hints never surface errors — a
 * failed hint just means the tap resolves cold, exactly as before.
 *
 * Web/PWA is untouched: everything here no-ops unless LOCAL_ONLY, where
 * the server-side prefix cache (AudioCache) already does this job.
 */

export const HINTS_PER_MINUTE = 6;
export const HINT_AGAIN_MS = 10 * 60_000;
const MAX_PENDING = 4;

/**
 * Rolling-window rate limiter for hint resolves. Pure and clock-injected
 * so the rationing policy is unit-testable.
 */
export class HintRationer {
  private spent: number[] = [];

  constructor(
    private readonly maxPerMinute: number = HINTS_PER_MINUTE,
    private readonly now: () => number = Date.now,
  ) {}

  /** Milliseconds until the next hint may spend a resolve (0 = now). */
  waitMs(): number {
    const cutoff = this.now() - 60_000;
    this.spent = this.spent.filter((at) => at > cutoff);
    if (this.spent.length < this.maxPerMinute) return 0;
    return Math.max(0, this.spent[0] + 60_000 - this.now());
  }

  /** Record one spent resolve. Call only when waitMs() was 0. */
  spend(): void {
    this.spent.push(this.now());
  }
}

const rationer = new HintRationer();
const hintedAt = new Map<string, number>();
const pending: string[] = [];
let pumping = false;

function hintableVideoId(track: Track): string | null {
  if (!isYoutubeTrack(track)) return null;
  const videoId = youtubeVideoId(track);
  return /^[\w-]{11}$/.test(videoId) ? videoId : null;
}

async function pump(): Promise<void> {
  if (pumping) return;
  pumping = true;
  try {
    while (pending.length) {
      const wait = rationer.waitMs();
      if (wait > 0) {
        // Budget exhausted: drop queued hints rather than resolve stale
        // rows a minute later. A fresh touch re-hints if still wanted.
        pending.length = 0;
        break;
      }
      const videoId = pending.shift()!;
      const { peekResolvedStream, resolveStream } = await import('./innertube/resolver.js');
      if (peekResolvedStream(videoId)) continue; // already warm, free
      rationer.spend();
      hintedAt.set(videoId, Date.now());
      try {
        await resolveStream(videoId);
      } catch {
        // Best-effort only; the tap resolves cold as before. Allow a
        // re-hint sooner than HINT_AGAIN_MS after a failure.
        hintedAt.delete(videoId);
      }
    }
  } finally {
    pumping = false;
  }
}

function enqueue(videoId: string, priority: boolean): void {
  const last = hintedAt.get(videoId);
  if (last && Date.now() - last < HINT_AGAIN_MS) return;
  const existing = pending.indexOf(videoId);
  if (existing >= 0) {
    if (priority && existing > 0) {
      pending.splice(existing, 1);
      pending.unshift(videoId);
    }
    return;
  }
  if (priority) pending.unshift(videoId);
  else pending.push(videoId);
  while (pending.length > MAX_PENDING) pending.pop();
  void pump();
}

/**
 * Touch-down on a track row: the tap that usually follows should find
 * the stream already resolved. Priority over queued search hints.
 */
export function hintResolveTrack(track: Track): void {
  if (!LOCAL_ONLY) return;
  const videoId = hintableVideoId(track);
  if (videoId) enqueue(videoId, true);
}

/**
 * Search results rendered: warm the top few, the tap usually lands on
 * one of them (the local-only replacement for AudioCache.enqueueSearch,
 * whose prefix cache is server-backed and disabled in the IPA).
 */
export function hintResolveTracks(tracks: Track[], limit = 3): void {
  if (!LOCAL_ONLY) return;
  let queued = 0;
  for (const track of tracks) {
    if (queued >= limit) break;
    const videoId = hintableVideoId(track);
    if (!videoId) continue;
    enqueue(videoId, false);
    queued++;
  }
}
