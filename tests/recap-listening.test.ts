import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RecapListening, readListeningCheckpoint } from '../src/lib/audio/recapListening.js';
import { remoteSilence } from '../src/lib/audio/remoteSilence.js';

test('listening qualifies strictly after 30 seconds, excluding a pause and a seek', async () => {
  const tracker = RecapListening.start('song');
  tracker.sample(0, 0, 1);
  tracker.sample(14, 14000, 1, true);
  tracker.sample(14, 74000, 1);
  tracker.sample(150, 74100, 1);
  tracker.sample(166, 90100, 1);
  const writes: string[] = [];
  const save = async (entry: typeof tracker.checkpoint) => { writes.push(entry.id); };
  assert.equal(tracker.checkpoint.seconds, 30);
  assert.equal(tracker.record(100, save), false);
  tracker.sample(166.5, 90600, 1);
  assert.equal(tracker.record(101, save), true);
  assert.equal(tracker.record(102, save), false);
  assert.equal(tracker.checkpoint.qualifiedAt, 101);
  assert.deepEqual(writes, [tracker.checkpoint.id]);
});

test('listening continues on another device with the same play ID', async () => {
  const first = RecapListening.start('song');
  first.sample(0, 0, 1);
  first.sample(20, 20000, 1);
  const copied = readListeningCheckpoint(first.checkpoint, 'song');
  assert.ok(copied);
  assert.equal(readListeningCheckpoint(first.checkpoint, 'other'), undefined);
  const next = new RecapListening(copied);
  next.sample(120, 0, 1);
  next.sample(131, 11000, 1);
  assert.equal(next.checkpoint.seconds, 31);
  assert.equal(next.checkpoint.id, first.checkpoint.id);
  assert.equal(first.checkpoint.seconds, 20);
});

test('remote silence has full-length MP3 framing without downloading a track', async () => {
  const audio = remoteSilence(187.5);
  assert.equal(audio.type, 'audio/mpeg');
  assert.equal(audio.size, Math.ceil(187.5 / .024) * 48);
  const bytes = new Uint8Array(await audio.slice(0, 96).arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 4)], [255, 243, 36, 196]);
  assert.deepEqual(bytes.subarray(0, 48), bytes.subarray(48, 96));
});
