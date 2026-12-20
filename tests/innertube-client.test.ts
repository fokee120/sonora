import assert from 'node:assert/strict';
import test from 'node:test';
import { handleStreamForbidden, invalidateResolvedStream, resolveStream } from '../src/lib/innertube/resolver.js';
import { importLibraryBackup } from '../src/lib/libraryBackup.js';

const playerResponse = (url: string) => ({
  playabilityStatus: { status: 'OK' },
  responseContext: { visitorData: 'visitor-abc' },
  videoDetails: {
    videoId: 'dQw4w9WgXcQ', title: 'Never Gonna Give You Up', author: 'Rick Astley - Topic',
    lengthSeconds: '213', thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/x/hq.jpg', width: 480 }] },
  },
  streamingData: {
    expiresInSeconds: 21540,
    adaptiveFormats: [
      { itag: 251, mimeType: 'audio/webm; codecs="opus"', url: 'https://rr.example/webm', bitrate: 160000 },
      { itag: 139, mimeType: 'audio/mp4; codecs="mp4a.40.5"', url: 'https://rr.example/low.m4a', averageBitrate: 48000 },
      { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', url, averageBitrate: 129502, contentLength: '3449447' },
    ],
  },
});

test('resolver picks itag 140, caches to expiry, re-resolves after 403 invalidation', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  const seenHeaders: Record<string, string>[] = [];
  globalThis.fetch = async (_url: any, init: any) => {
    calls++;
    seenHeaders.push(init.headers);
    const body = JSON.parse(init.body);
    assert.equal(body.context.client.clientName, 'VISIONOS');
    assert.equal(body.context.client.deviceModel, 'RealityDevice17,1');
    return new Response(JSON.stringify(playerResponse(`https://rr.example/audio-${calls}.m4a?expire=${Math.floor(Date.now() / 1000) + 21600}`)), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  };
  try {
    invalidateResolvedStream('dQw4w9WgXcQ');
    const first = await resolveStream('dQw4w9WgXcQ');
    assert.equal(first.itag, 140);
    assert.equal(first.mimeType, 'audio/mp4');
    assert.equal(first.clientUsed, 'VISIONOS');
    assert.equal(first.durationSeconds, 213);
    assert.equal(first.contentLength, 3449447);
    assert.ok(first.expiresAt > Date.now());
    assert.equal(seenHeaders[0]['X-YouTube-Client-Name'], '101');

    const cached = await resolveStream('dQw4w9WgXcQ');
    assert.equal(cached.url, first.url);
    assert.equal(calls, 1);

    const fresh = await handleStreamForbidden('dQw4w9WgXcQ');
    assert.notEqual(fresh.url, first.url);
    assert.equal(calls, 2);
    // visitorData from the first response is sent on later calls.
    assert.equal(seenHeaders[1]['X-Goog-Visitor-Id'], 'visitor-abc');
  } finally {
    globalThis.fetch = originalFetch;
    invalidateResolvedStream('dQw4w9WgXcQ');
  }
});

test('resolver falls back to IOS when VISIONOS is blocked', async () => {
  const originalFetch = globalThis.fetch;
  const clients: string[] = [];
  globalThis.fetch = async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    clients.push(body.context.client.clientName);
    if (body.context.client.clientName === 'VISIONOS') {
      return new Response(JSON.stringify({
        playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you are not a bot' },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify(playerResponse('https://rr.example/ios.m4a')), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  };
  try {
    invalidateResolvedStream('4D7u5KF7SP8');
    const resolved = await resolveStream('4D7u5KF7SP8');
    assert.equal(resolved.clientUsed, 'IOS');
    assert.equal(resolved.itag, 140);
    // LOGIN_REQUIRED drops persisted visitorData and retries VISIONOS cold once.
    assert.deepEqual(clients, ['VISIONOS', 'VISIONOS', 'IOS']);
  } finally {
    globalThis.fetch = originalFetch;
    invalidateResolvedStream('4D7u5KF7SP8');
  }
});

test('library backup import rejects foreign files', async () => {
  await assert.rejects(() => importLibraryBackup({ format: 'other', version: 1, collections: {} }),
    /not a Sonora library backup/);
  await assert.rejects(() => importLibraryBackup(null), /not a Sonora library backup/);
});
