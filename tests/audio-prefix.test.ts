import { Mp3Ranges } from '../src/server/bridge/Mp3Ranges.js';
import { TransferSlots } from '../src/server/ytmusic/transferSlots.js';
import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { cachedProgressivePrefix, createProgressiveAudioResolver, readProgressiveAudio, rememberProgressivePrefix, selectProgressiveAudio, type ProgressiveAudioSource } from '../src/server/bridge/ProgressiveAudio.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { indexedAudioStart, indexedPrefixLength } from '../src/server/bridge/AudioSegments.js';
import { nativeAudioHandler } from '../src/server/bridge/NativeAudio.js';

test('streaming fallback adopts the same source lookup after the range caller times out', async () => {
  const video = 'abcdefghijk';
  const source: ProgressiveAudioSource = {
    url: new URL('https://rr.googlevideo.com/audio?expire=9999999999'),
    size: 1234, format: 'mp3', duration: 60, expires: Date.now() + 60_000,
  };
  let calls = 0;
  let finish!: (value: ProgressiveAudioSource) => void;
  const resolver = createProgressiveAudioResolver(async (_id, signal) => {
    calls++;
    return new Promise((resolve, reject) => {
      finish = resolve;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }, 250);
  const rangeRequest = new AbortController();
  const rangeLookup = resolver.resolve(video, rangeRequest.signal);
  await new Promise<void>(resolve => setImmediate(resolve));
  rangeRequest.abort(new DOMException('range preparation timed out', 'TimeoutError'));
  await assert.rejects(rangeLookup);

  const fallbackLookup = resolver.resolve(video, new AbortController().signal);
  assert.equal(calls, 1);
  finish(source);
  assert.equal(await fallbackLookup, source);
});

test('an orphaned source lookup is aborted after its short reuse window', async () => {
  let aborted!: () => void;
  const didAbort = new Promise<void>(resolve => { aborted = resolve; });
  const resolver = createProgressiveAudioResolver((_id, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => { aborted(); reject(signal.reason); }, { once: true });
  }), 5);
  const request = new AbortController();
  const lookup = resolver.resolve('abcdefghijk', request.signal);
  await new Promise<void>(resolve => setImmediate(resolve));
  request.abort();
  await assert.rejects(lookup);
  await didAbort;
});

test('source admission skips a representation with broken ranges and keeps the CDN length', async () => {
  const requested: string[] = [];
  const candidates = [
    { url: 'https://first.googlevideo.com/audio?expire=9999999999&clen=123', format: 'm4a', duration: 25 },
    { url: 'https://second.googlevideo.com/audio?expire=9999999999&clen=456', format: 'm4a', duration: 25 },
  ];
  const chosen = await selectProgressiveAudio(candidates, AbortSignal.timeout(2_000), async (url, start, end, _signal, size) => {
    requested.push(url.hostname);
    assert.deepEqual([start, end, size], [0, 8191, undefined]);
    if (url.hostname.startsWith('first')) throw Object.assign(new Error('bad Content-Range'), { upstreamStatus: 206 });
    const data = new Uint8Array(8192).fill(99);
    return {
      body: new ReadableStream({ start(controller) { controller.enqueue(data); controller.close(); } }),
      length: 8192, total: 500_000,
    };
  });
  assert.deepEqual(requested, ['first.googlevideo.com', 'second.googlevideo.com']);
  assert.equal(chosen.size, 500_000);
  assert.deepEqual(cachedProgressivePrefix(chosen)?.bytes, Buffer.alloc(8192, 99));
});

test('a request lease keeps its source lookup available while streaming fallback waits in the slot queue', async () => {
  const source: ProgressiveAudioSource = {
    url: new URL('https://rr.googlevideo.com/audio?expire=9999999999'),
    size: 1234, format: 'mp3', duration: 60, expires: Date.now() + 60_000,
  };
  let calls = 0;
  let finish!: (value: ProgressiveAudioSource) => void;
  const resolver = createProgressiveAudioResolver(async () => {
    calls++;
    return new Promise(resolve => { finish = resolve; });
  }, 5);
  const requestLease = new AbortController();
  const retainedLookup = resolver.resolve('abcdefghijk', requestLease.signal);
  await new Promise<void>(resolve => setImmediate(resolve));
  const rangeWait = new AbortController();
  const timedRange = resolver.resolve('abcdefghijk', rangeWait.signal);
  rangeWait.abort(new DOMException('range deadline', 'TimeoutError'));
  await assert.rejects(timedRange);
  await new Promise(resolve => setTimeout(resolve, 20));

  const fallback = resolver.resolve('abcdefghijk', new AbortController().signal);
  assert.equal(calls, 1, 'fallback reuses the request-owned source lookup after queue wait');
  finish(source);
  assert.equal(await retainedLookup, source);
  assert.equal(await fallback, source);
  requestLease.abort();
});

test('timed prefix uses each segment byte/time ratio and rejects incomplete indexes', () => {
  const index = Buffer.alloc(56);
  index.writeUInt32BE(index.length);
  index.write('sidx', 4);
  index.writeUInt32BE(1000, 16);
  index.writeUInt16BE(2, 30);
  index.writeUInt32BE(120_000, 32);
  index.writeUInt32BE(10_000, 36);
  index.writeUInt32BE(200_000, 44);
  index.writeUInt32BE(10_000, 48);
  assert.equal(indexedPrefixLength(index), index.length + 120_000 + 100_000);
  assert.equal(indexedPrefixLength(index, 5), index.length + 60_000);
  assert.equal(indexedPrefixLength(index.subarray(0, 55)), undefined);
  assert.equal(indexedPrefixLength(index, 21), undefined);
  const header = Buffer.from('0000000866747970000000086d6f6f76', 'hex'); // ftyp and moov
  const fragmentIndex = Buffer.concat([header, index]);
  const size = fragmentIndex.length + 320_000;
  assert.deepEqual(indexedAudioStart(fragmentIndex, size, 15), {
    initialization: header, offset: fragmentIndex.length + 120_000, time: 10,
  });
  assert.equal(indexedAudioStart(fragmentIndex, size, 5), undefined);
  assert.equal(indexedAudioStart(fragmentIndex, size - 1, 15), undefined);
  assert.equal(indexedAudioStart(index, size, 15), undefined);
});

test('the encoder receives cached bytes first and reads only the exact upstream remainder', async () => {
  const full = Buffer.from(Uint8Array.from({ length: 2 * 1024 * 1024 + 500 }, (_, i) => i % 251));
  const requested: string[] = [];
  const app = express();
  app.get('/original', (req, res) => {
    const range = req.headers.range!;
    requested.push(range);
    const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    res.status(206).set('Content-Range', 'bytes ' + first + '-' + last + '/' + full.length)
      .send(full.subarray(+first, +last + 1));
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const source: ProgressiveAudioSource = {
    url: new URL('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/original'),
    duration: 200, format: 'm4a', expires: Date.now() + 60_000, size: full.length,
  };
  const prefix = full.subarray(0, 200);
  rememberProgressivePrefix(source, prefix);
  try {
    const stream = readProgressiveAudio(source, AbortSignal.timeout(5_000));
    const first = await stream.next();
    assert.equal(first.done, false);
    assert.deepEqual(first.value, prefix);
    assert.deepEqual(requested, []);
    const chunks = [prefix];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    assert.deepEqual(Buffer.concat(chunks), full);
    assert.deepEqual(requested, ['bytes=200-2097351', 'bytes=2097352-2097651']);
    const start = full.length - 300;
    const seek = Buffer.concat(await Array.fromAsync(readProgressiveAudio(source, AbortSignal.timeout(5_000), start), Buffer.from));
    assert.deepEqual(seek, full.subarray(start));
    assert.equal(requested.at(-1), 'bytes=' + start + '-' + (full.length - 1));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('native MP3 probes warm section 0 in the background and ranges read only their independent sections', async () => {
  const app = express();
  const source: ProgressiveAudioSource = {
    format: 'm4a', size: 200_000, duration: 17.25, expires: Date.now() + 60_000,
    url: new URL('https://rr.googlevideo.com/seek-fixture?itag=140&dur=17.25&lmt=1234'),
  };
  const sections: number[] = [];
  app.get('/stream/:videoId/source', nativeAudioHandler(async () => source, async (_source, first, count) => {
    sections.push(first);
    return Buffer.alloc(count * 384, first / 256);
  }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/stream/abcdefghijk/source';
  try {
    const head = await fetch(url, { method: 'HEAD' });
    const size = Number(head.headers.get('Content-Length'));
    assert.equal(head.headers.get('Content-Type'), 'audio/mpeg');
    const probe = await fetch(url, { headers: { Range: 'bytes=0-1' } });
    assert.equal(probe.status, 206);
    assert.equal(probe.headers.get('Content-Range'), 'bytes 0-1/' + size);
    assert.equal(Buffer.from(await probe.arrayBuffer()).toString('hex'), 'fffb');
    // The probe answer itself needs no frames, but it starts section 0
    // encoding in the background so the full-file request that follows does
    // not pay the encode serially.
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(sections, [0]);

    const tail = await fetch(url, { headers: { Range: 'bytes=-24' } });
    assert.equal(tail.status, 206);
    assert.equal(tail.headers.get('Content-Range'), 'bytes ' + (size - 24) + '-' + (size - 1) + '/' + size);
    assert.deepEqual(Buffer.from(await tail.arrayBuffer()), Buffer.alloc(24, 2));
    assert.deepEqual(sections, [0, 512]);

    const boundary = 513 * 384;
    const across = await fetch(url, { headers: { Range: 'bytes=' + (boundary - 16) + '-' + (boundary + 15) } });
    assert.equal(across.status, 206);
    assert.deepEqual(Buffer.from(await across.arrayBuffer()), Buffer.concat([Buffer.alloc(16, 1), Buffer.alloc(16, 2)]));
    assert.deepEqual(sections, [0, 512, 256]);

    // A full playback range reuses the warmed section instead of re-encoding.
    const full = await fetch(url, { headers: { Range: 'bytes=0-' } });
    assert.equal(full.status, 206);
    assert.equal((await full.arrayBuffer()).byteLength, size);
    assert.deepEqual(sections, [0, 512, 256]);

    const bad = await fetch(url, { headers: { Range: 'bytes=' + size + '-' } });
    assert.equal(bad.status, 416);
    assert.equal(bad.headers.get('Content-Range'), 'bytes */' + size);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('native MP3 does not begin a successful range response when the first audio frames fail', async () => {
  const app = express();
  const source: ProgressiveAudioSource = {
    format: 'm4a', size: 200_000, duration: 17.25, expires: Date.now() + 60_000,
    url: new URL('https://rr.googlevideo.com/bad-seek-fixture?dur=17.25'),
  };
  app.get('/stream/:videoId/source', nativeAudioHandler(async () => source, async () => {
    throw new Error('Invalid origin audio');
  }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/stream/abcdefghijk/source';
    const result = await fetch(endpoint, { headers: { Range: 'bytes=0-' } });
    assert.equal(result.status, 502);
    assert.equal(result.headers.get('Content-Range'), null);
    await result.arrayBuffer();
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('Safari probes and concurrent range reads share a single encoder and an exact byte length', async () => {
  const full = Buffer.from(Uint8Array.from({ length: 2_000 }, (_, i) => i % 251));
  let prepared = 0;
  let encoders = 0;
  let continuation = 0;
  const ranged = new Mp3Ranges(new TransferSlots(1), async () => {
    prepared++;
    return { size: full.length, async *stream() {
      encoders++;
      yield full.subarray(0, 384);
      continuation++;
      yield full.subarray(384, 700);
      yield full.subarray(700);
    } };
  });
  const app = express();
  app.get('/play', async (req, res, next) => {
    res.type('audio/mpeg');
    try {
      if (!await ranged.serve('one-play', 'fixture', 0, req, res, AbortSignal.timeout(4_000), () => {})) res.sendStatus(502);
    } catch (error) { next(error); }
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/play';
  try {
    const probe = await fetch(url, { headers: { Range: 'bytes=0-1' } });
    assert.equal(probe.status, 206);
    assert.equal(probe.headers.get('Content-Range'), 'bytes 0-1/2000');
    assert.equal(probe.headers.get('Content-Length'), '2');
    assert.deepEqual(Buffer.from(await probe.arrayBuffer()), full.subarray(0, 2));
    assert.equal(continuation, 0);

    const [followup, seek, whole] = await Promise.all([
      fetch(url, { headers: { Range: 'bytes=2-' } }),
      fetch(url, { headers: { Range: 'bytes=600-659' } }),
      fetch(url),
    ]);
    for (const [response, expectedStatus, first, last] of [
      [followup, 206, 2, 1999], [seek, 206, 600, 659], [whole, 200, 0, 1999],
    ] as const) {
      assert.equal(response.status, expectedStatus);
      assert.equal(response.headers.get('Content-Length'), String(last - first + 1));
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), full.subarray(first, last + 1));
    }
    const tail = await fetch(url, { headers: { Range: 'bytes=-20' } });
    assert.deepEqual(Buffer.from(await tail.arrayBuffer()), full.subarray(-20));
    const invalid = await fetch(url, { headers: { Range: 'bytes=2000-' } });
    assert.equal(invalid.status, 416);
    assert.equal(invalid.headers.get('Content-Range'), 'bytes */2000');
    assert.equal(prepared, 1);
    assert.equal(encoders, 1);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('long MP3 source bytes wrap cleanly and evicted seeks reconstruct the expected slice', async () => {
  const size = 820_000;
  const bytes = (first: number, last: number) => Buffer.from(Uint8Array.from({ length: last - first }, (_, i) => (first + i) % 251));
  let encoders = 0;
  const ranged = new Mp3Ranges(new TransferSlots(1), async () => ({
    size,
    async *stream() {
      encoders++;
      for (let first = 0; first < size; first += 37_163) {
        yield bytes(first, Math.min(size, first + 37_163));
      }
    },
  }));
  const app = express();
  app.get('/play', async (req, res, next) => {
    try {
      if (!await ranged.serve('long-play', 'fixture', 0, req, res, AbortSignal.timeout(4_000), () => {})) res.sendStatus(502);
    } catch (error) { next(error); }
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/play';
  try {
    const whole = await fetch(url);
    assert.equal(whole.headers.get('Content-Length'), String(size));
    assert.deepEqual(Buffer.from(await whole.arrayBuffer()), bytes(0, size));
    const prefix = await fetch(url, { headers: { Range: 'bytes=0-1' } });
    const tail = await fetch(url, { headers: { Range: 'bytes=-20' } });
    assert.deepEqual(Buffer.from(await prefix.arrayBuffer()), bytes(0, 2));
    assert.deepEqual(Buffer.from(await tail.arrayBuffer()), bytes(size - 20, size));
    assert.equal(encoders, 1);
    const beforeWindow = await fetch(url, { headers: { Range: 'bytes=150000-151000' } });
    assert.equal(beforeWindow.status, 206);
    assert.deepEqual(Buffer.from(await beforeWindow.arrayBuffer()), bytes(150000, 151001));
    assert.equal(encoders, 2);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('native range refreshes a rejected CDN URL and resumes at the exact byte boundary', async () => {
  const app = express();
  const expired: ProgressiveAudioSource = {
    format:'m4a', size:200_000, duration:17.25, expires:Date.now()+60_000,
    url:new URL('https://rr.googlevideo.com/seek-refresh?itag=140&dur=17.25&lmt=1234&sig=old'),
  };
  const renewed = {...expired,url:new URL(expired.url)};
  renewed.url.searchParams.set('sig','new');
  let current = expired;
  let invalidations = 0;
  app.get('/stream/:videoId/source', nativeAudioHandler(async () => current, async (source, first, count) => {
    if (source === expired && first === 256) throw Object.assign(new Error('Expired upstream source'), {upstreamStatus:403});
    return Buffer.alloc(count*384, first/256);
  }, (_id, source) => {
    assert.equal(source, expired);
    invalidations++;
    current = renewed;
  }));
  const server = app.listen(0,'127.0.0.1');
  await once(server,'listening');
  try {
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/stream/abcdefghijk/source';
    const boundary = 257*384;
    const response = await fetch(url,{headers:{Range:'bytes='+(boundary-16)+'-'+(boundary+15)}});
    assert.equal(response.status,206);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()),Buffer.concat([Buffer.alloc(16,0),Buffer.alloc(16,1)]));
    assert.equal(invalidations,1);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('listening previews use two cached MP3 sections and advertise the shortened file size', async () => {
  const source: ProgressiveAudioSource = {format:'m4a',size:4_000_000,duration:240,expires:Date.now()+60_000,
    url:new URL('https://rr.googlevideo.com/listening-preview?itag=140&dur=240&lmt=1')};
  const encoded:number[] = [];
  const resolve = async () => source;
  const encode = async (_source:ProgressiveAudioSource, first:number, count:number) => {
    encoded.push(first);
    return Buffer.alloc(count*384, first === 0 ? 1 : 2);
  };
  const app = express();
  app.get('/preview/:videoId', nativeAudioHandler(resolve, encode, undefined, true));
  app.get('/source/:videoId', nativeAudioHandler(resolve, encode));
  const server = app.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  try {
    const url = origin + '/preview/abcdefghijk';
    const expected = 513*384;
    const head = await fetch(url,{method:'HEAD'});
    assert.equal(head.headers.get('content-length'),String(expected));
    // HEAD warms section 0 in the background for the clip request that follows.
    await new Promise(resolve=>setTimeout(resolve,10));
    assert.deepEqual(encoded,[0]);
    const response = await fetch(url);
    assert.equal(response.headers.get('cache-control'),'private, max-age=1800, no-transform');
    const clip = Buffer.from(await response.arrayBuffer());
    assert.equal(clip.length,expected);
    assert.equal(clip.readUInt32BE(44),512);
    assert.deepEqual(encoded,[0,256]);
    const range = await fetch(origin+'/source/abcdefghijk',{headers:{Range:'bytes=384-'+(expected-1)}});
    assert.equal(range.status,206);
    assert.deepEqual(Buffer.from(await range.arrayBuffer()),clip.subarray(384));
    assert.deepEqual(encoded,[0,256],'full playback reuses both prepared sections');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('skipping a song aborts its abandoned section encodes instead of holding slots', async () => {
  const app = express();
  const source: ProgressiveAudioSource = {
    format: 'm4a', size: 900_000, duration: 60, expires: Date.now() + 60_000,
    url: new URL('https://rr.googlevideo.com/skip-fixture?itag=140&dur=60'),
  };
  const aborted: number[] = [];
  app.get('/stream/:videoId/source', nativeAudioHandler(async () => source, async (_source, first, count, signal) => {
    await new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => { aborted.push(first); reject(signal.reason); }, { once: true });
    });
    return Buffer.alloc(count * 384);
  }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/stream/abcdefghijk/source';
  try {
    const client = new AbortController();
    const pending = fetch(url, { headers: { Range: 'bytes=0-' }, signal: client.signal }).catch(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 50));
    client.abort();
    await pending;
    // The awaited section 0 encode is abandoned with the request; it must
    // not run on to its 12s timeout holding a transfer slot.
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(aborted.includes(0), 'section 0 encode aborted after client skip, got ' + aborted.join(','));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
