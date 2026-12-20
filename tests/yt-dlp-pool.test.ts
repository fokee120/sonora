import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shouldRetainWarmPlaybackWorker } from '../src/server/bridge/YtDlpPool.js';

test('playback pool retains one idle yt-dlp worker, including the sole worker', () => {
  const only = { busy: false, stopping: false };
  assert.equal(shouldRetainWarmPlaybackWorker(only, [only], true), true);

  const pool = [only, { busy: false, stopping: false }, { busy: false, stopping: false }];
  assert.deepEqual(pool.map(worker => shouldRetainWarmPlaybackWorker(worker, pool, true)), [true, false, false]);
});

test('the oldest available idle worker stays warm while busy or stopping workers are ignored', () => {
  const busy = { busy: true, stopping: false };
  const stopped = { busy: false, stopping: true };
  const firstIdle = { busy: false, stopping: false };
  const secondIdle = { busy: false, stopping: false };
  const pool = [busy, stopped, firstIdle, secondIdle];

  assert.equal(shouldRetainWarmPlaybackWorker(firstIdle, pool, true), true);
  assert.equal(shouldRetainWarmPlaybackWorker(secondIdle, pool, true), false);
  assert.equal(shouldRetainWarmPlaybackWorker(firstIdle, pool, false), false);
});
