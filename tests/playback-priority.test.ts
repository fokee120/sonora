import assert from 'node:assert/strict';
import test from 'node:test';
import {
  beginPlaybackPriority,
  downloadsPausedFor,
  playbackPriorityTrack,
  releasePlaybackPriority,
  subscribePlaybackPriority,
} from '../src/lib/audio/playbackPriority.js';

test('gate pauses other songs, exempts the starting track, resumes on release', () => {
  const events: (string | null)[] = [];
  const unsubscribe = subscribePlaybackPriority(id => events.push(id));
  beginPlaybackPriority('track-a');
  assert.equal(playbackPriorityTrack(), 'track-a');
  assert.equal(downloadsPausedFor('track-a'), false);
  assert.equal(downloadsPausedFor('track-b'), true);
  // Rapid skipping: gate follows the latest track.
  beginPlaybackPriority('track-b');
  assert.equal(downloadsPausedFor('track-a'), true);
  assert.equal(downloadsPausedFor('track-b'), false);
  // A stale release for the previous track must not open the gate.
  releasePlaybackPriority('track-a');
  assert.equal(playbackPriorityTrack(), 'track-b');
  releasePlaybackPriority('track-b');
  assert.equal(playbackPriorityTrack(), null);
  assert.equal(downloadsPausedFor('track-a'), false);
  assert.deepEqual(events, ['track-a', 'track-b', null]);
  unsubscribe();
});
