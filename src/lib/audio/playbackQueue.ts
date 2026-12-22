import type { QueueItem, RepeatMode, Track } from '../../types/index.js';

/**
 * Which track to preload into the native player's inactive slot while
 * the current one plays. Repeat-one needs no preload (the same item
 * seeks back to 0); otherwise it is exactly the item `next()` /
 * track-ended would advance to, including the repeat-all wrap. Pure so
 * the preload decision is unit-testable without the engine.
 */
export function nextPreloadTrack(
  queue: QueueItem[],
  cursor: number,
  repeatMode: RepeatMode,
  shuffle: boolean,
  canPlay: (track: Track) => boolean,
): Track | undefined {
  if (repeatMode === 'one') return undefined;
  return selectNextQueueItem(queue, cursor, repeatMode === 'all', shuffle, canPlay)?.item.track;
}

export function selectNextQueueItem(
  queue: QueueItem[],
  cursor: number,
  repeatAll: boolean,
  shuffle: boolean,
  canPlay: (track: Track) => boolean,
): { queue: QueueItem[]; item: QueueItem } | undefined {
  for (let index = cursor + 1; index < queue.length; index++) {
    const item = queue[index];
    if (canPlay(item.track)) return { queue, item };
  }
  if (!repeatAll) return;

  // Repeat the listening context, including promoted playlist songs, once
  // the rest of the queue is exhausted or unavailable offline.
  const context = queue.filter(item => !item.manual || item.contextIndex !== undefined)
    .map(item => item.manual ? { ...item, manual: false } : item);
  if (!shuffle) context.sort((a, b) => (a.contextIndex ?? 0) - (b.contextIndex ?? 0));
  const item = context.find(entry => canPlay(entry.track));
  if (item) return { queue: context, item };
}

/**
 * Reorder the queue for a shuffle toggle without touching the current track:
 * toggling shuffle only changes what plays next, it never restarts the
 * collection. Manually queued songs keep their place right after the current
 * track. Turning shuffle on shuffles the remaining context; turning it off
 * restores original order from the current track onward (context songs that
 * sit before the current track in the original order move into history, the
 * same way playlist order restoration treats them).
 */
export function reorderQueueForShuffleToggle(
  queue: QueueItem[],
  cursor: number,
  shuffle: boolean,
  random: () => number = Math.random,
): { queue: QueueItem[]; cursor: number } {
  const current = queue[cursor];
  if (!current) return { queue, cursor };
  const history = queue.slice(0, cursor);
  const upcoming = queue.slice(cursor + 1);
  const manual = upcoming.filter(item => item.manual);
  const context = upcoming.filter(item => !item.manual);
  if (shuffle) {
    for (let i = context.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [context[i], context[j]] = [context[j], context[i]];
    }
    return { queue: [...history, current, ...manual, ...context], cursor };
  }
  const ranked = context.filter(item => item.contextIndex !== undefined)
    .sort((a, b) => a.contextIndex! - b.contextIndex!);
  const extras = context.filter(item => item.contextIndex === undefined);
  if (current.contextIndex === undefined) {
    return { queue: [...history, current, ...manual, ...ranked, ...extras], cursor };
  }
  const before = ranked.filter(item => item.contextIndex! < current.contextIndex!);
  const after = ranked.filter(item => item.contextIndex! > current.contextIndex!);
  const nextHistory = [...history, ...before];
  return {
    queue: [...nextHistory, current, ...manual, ...after, ...extras],
    cursor: nextHistory.length,
  };
}
