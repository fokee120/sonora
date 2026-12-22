import assert from 'node:assert/strict';
import test from 'node:test';
import { nextPreloadTrack, reorderQueueForShuffleToggle } from '../src/lib/audio/playbackQueue.js';
import type { QueueItem } from '../src/types/index.js';

const item = (index: number, manual = false): QueueItem => ({
  track: { id: 'track-' + index, title: 'Song ' + index, artist: 'Artist' } as QueueItem['track'],
  queueId: 'queue-' + index + (manual ? '-manual' : ''),
  contextIndex: index,
  manual,
});
const ids = (queue: QueueItem[]) => queue.map(entry => entry.track.id);

test('unchecking shuffle keeps the current track and continues in original order after it', () => {
  // Playlist of 6, currently on track 2 (index 2), upcoming shuffled.
  const queue = [item(0), item(2), item(5), item(1), item(3), item(4)];
  const result = reorderQueueForShuffleToggle(queue, 1, false);
  assert.equal(result.queue[result.cursor].track.id, 'track-2');
  // Upcoming is exactly the original order after the current track —
  // no restart from track-0, and already-passed context songs go to history.
  assert.deepEqual(ids(result.queue.slice(result.cursor + 1)), ['track-3', 'track-4', 'track-5']);
  assert.deepEqual(ids(result.queue.slice(0, result.cursor)), ['track-0', 'track-1']);
});

test('checking shuffle keeps the current track and shuffles only upcoming songs', () => {
  const queue = [item(0), item(1), item(2), item(3), item(4), item(5)];
  // Deterministic rng: always swap with index 0 of the remaining range.
  const result = reorderQueueForShuffleToggle(queue, 2, true, () => 0);
  assert.equal(result.cursor, 2);
  assert.equal(result.queue[result.cursor].track.id, 'track-2');
  assert.deepEqual(ids(result.queue.slice(0, 3)), ['track-0', 'track-1', 'track-2']);
  assert.deepEqual(new Set(ids(result.queue.slice(3))), new Set(['track-3', 'track-4', 'track-5']));
  assert.notDeepEqual(ids(result.queue.slice(3)), ['track-3', 'track-4', 'track-5']);
});

test('manually queued songs stay right after the current track on toggle', () => {
  const queue = [item(0), item(2), item(9, true), item(3), item(1)];
  const off = reorderQueueForShuffleToggle(queue, 1, false);
  assert.equal(off.queue[off.cursor].track.id, 'track-2');
  assert.deepEqual(ids(off.queue.slice(off.cursor + 1)), ['track-9', 'track-3']);
  const on = reorderQueueForShuffleToggle(queue, 1, true, () => 0);
  assert.equal(on.queue[on.cursor].track.id, 'track-2');
  assert.equal(on.queue[on.cursor + 1].track.id, 'track-9');
});


test('next preload target follows queue order, manual picks first', () => {
  const queue = [item(0), item(1), item(9, true), item(2)];
  assert.equal(nextPreloadTrack(queue, 0, 'off', false, () => true)?.id, 'track-1');
  assert.equal(nextPreloadTrack(queue, 1, 'off', false, () => true)?.id, 'track-9');
  assert.equal(nextPreloadTrack(queue, 3, 'off', false, () => true), undefined);
});

test('repeat-one preloads nothing; repeat-all wraps to the context start', () => {
  const queue = [item(0), item(1), item(2)];
  assert.equal(nextPreloadTrack(queue, 0, 'one', false, () => true), undefined);
  assert.equal(nextPreloadTrack(queue, 2, 'all', false, () => true)?.id, 'track-0');
  // Offline-unplayable tracks are skipped, same as next().
  assert.equal(
    nextPreloadTrack(queue, 0, 'off', false, track => track.id !== 'track-1')?.id,
    'track-2',
  );
});
