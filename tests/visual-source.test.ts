import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import { issueVisualMediaTicket, matchingMusicVideos, visualByteRange, visualMediaSession, visualMediaUrl } from '../src/server/visualRoutes.js';

test('video proxy accepts only HTTPS media hosts, never arbitrary URLs or credentials', () => {
  assert.ok(visualMediaUrl('https://rr1---sn-test.googlevideo.com/videoplayback?expire=1'));
  for (const value of [
    'http://rr1.googlevideo.com/video', 'https://evilgooglevideo.com/video',
    'https://googlevideo.com.evil.test/video', 'https://user:pass@rr1.googlevideo.com/video',
    'https://rr1.googlevideo.com:8443/video', 'file:///etc/passwd',
  ]) assert.equal(visualMediaUrl(value), null);
});

test('album tracks find matching clips regardless of duration and across uploaders', () => {
  const takeOnMe = { videoId: 'HzdD8kbDzZA', title: 'Take on Me', artist: 'a-ha', durationSeconds: 226 };
  const officialVideo = { ...takeOnMe, videoId: 'djV11Xbc914', title: 'Take on Me (Official Video)', durationSeconds: 244 };
  const wrongArtist = { ...officialVideo, videoId: 'b6yFRXvvsSg', artist: 'Just Dance like all Star' };
  const shortLiveVersion = { ...officialVideo, videoId: '31cuEIWOym4', title: 'Take on Me (Live)', durationSeconds: 35 };
  const extended = { ...officialVideo, videoId: '3Mjl7KDKEUw', durationSeconds: 900 };
  const titledReupload = { ...officialVideo, videoId: 'KlJdE6SPKrQ', title: 'a-ha - Take on Me', artist: 'Music Archive' };
  const unrelatedBySameArtist = { ...officialVideo, videoId: '64N9T4dons8', title: 'Sleeping at home' };
  assert.deepEqual(
    matchingMusicVideos(takeOnMe, [takeOnMe, wrongArtist, shortLiveVersion, extended, officialVideo, titledReupload, unrelatedBySameArtist]),
    [extended, officialVideo, shortLiveVersion, titledReupload],
  );

  const sade = { videoId: 'A5Mx1NRNJjo', title: 'Cherish the Day', artist: 'Sade', durationSeconds: 333 };
  const officialCut = { ...sade, videoId: 'pKhfoKOTwZY', title: 'Cherish The Day - Official - 1993', durationSeconds: 264 };
  assert.deepEqual(matchingMusicVideos(sade, [officialCut]), [officialCut]);
});

test('video ranges cover the iOS probe and later reads with correct inclusive bounds', () => {
  assert.deepEqual(visualByteRange('bytes=0-1', 3_000_000), { start: 0, end: 1 });
  assert.deepEqual(visualByteRange('bytes=9800-', 3_000_000), { start: 9_800, end: 2_999_999 });
  assert.deepEqual(visualByteRange('bytes=-600', 3_000_000), { start: 2_999_400, end: 2_999_999 });
  assert.deepEqual(visualByteRange('bytes=2999950-3000250', 3_000_000), { start: 2_999_950, end: 2_999_999 });
  assert.equal(visualByteRange('bytes=3000001-', 3_000_000), null);
  assert.equal(visualByteRange('bytes=-0', 3_000_000), null);
});

test('only an issued ticket for the current clip restores the native media session', () => {
  const id = 'djV11Xbc914';
  const ticket = issueVisualMediaTicket(id, 'sonora_session=test-session; sonora_visitor=test-device; other=ignored');
  const restore = (path: string, method: string, key: string | undefined) => {
    const req = { path, method, query: { ticket: key }, headers: {} } as unknown as Request;
    visualMediaSession(req, {} as Response, () => {});
    return req.headers.cookie;
  };

  const path = '/api/visual/' + id + '/media';
  assert.equal(restore(path, 'GET', ticket), 'sonora_session=test-session; sonora_visitor=test-device');
  assert.equal(restore(path, 'HEAD', ticket), 'sonora_session=test-session; sonora_visitor=test-device');
  assert.equal(restore(path, 'GET', 'f'.repeat(32)), undefined);
  assert.equal(restore(path, 'POST', ticket), undefined);
  assert.equal(restore('/api/visual/pKhfoKOTwZY/media', 'GET', ticket), undefined);
  assert.equal(restore('/api/account/library', 'GET', ticket), undefined);
});
