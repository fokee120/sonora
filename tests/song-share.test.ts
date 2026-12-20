import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import express from 'express';
import { renderSongClip } from '../src/server/songClip.js';
import { createSongShare } from '../src/server/songShare.js';
import { wave } from './fixtures/bridge-media.js';

test('one song link advertises its prepared clip to crawlers and opens YouTube in browsers', async t => {
  const audio = spawnSync('ffmpeg', ['-v', 'error', '-f', 'wav', '-i', 'pipe:0', '-c:a', 'libmp3lame', '-f', 'mp3', 'pipe:1'],
    { input: wave(19), windowsHide: true });
  assert.equal(audio.status, 0, audio.stderr?.toString());
  const artwork = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=640x360', '-frames:v', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1'],
    { windowsHide: true });
  assert.equal(artwork.status, 0, artwork.stderr?.toString());
  const directory = await mkdtemp(join(tmpdir(), 'sonora-share-test-'));
  let renders = 0;
  const share = createSongShare({ directory, render: id => {
    assert.equal(id, 'abcdefghijk');
    renders++;
    return renderSongClip(id, { audio: async () => audio.stdout, cover: async () => artwork.stdout });
  } });
  const server = express().use(share.links, share.prepare).listen(0, '127.0.0.1');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const track = '/share/song/abcdefghijk';
  const key = '87f09d80-95ab-44ed-8e78-9bac37ec74cd';
  const media = base + track + '/preview/' + key + '.mp4';
  const page = base + track + '?title=My+%26+Song&artist=Artist&preview=' + key;
  const post = (id: string) => fetch(base + '/api/share/song/' + id + '/preview/' + key,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const read = (url: string) => fetch(url, { redirect: 'manual', headers: { 'User-Agent': 'facebookexternalhit/1.1' } });
  assert.equal((await read(media)).status, 404);
  assert.doesNotMatch(await (await read(page)).text(), /og:video/);
  assert.equal(renders, 0);
  assert.equal((await post('invalid')).status, 400);
  assert.equal((await post('abcdefghijk')).status, 202);
  assert.equal((await post('abcdefghijk')).status, 202);
  const metadata = await read(page);
  assert.equal(metadata.status, 200);
  const html = await metadata.text();
  assert.ok(html.includes('<meta property="og:video" content="' + media + '">'));
  assert.match(html, /property="og:title" content="My &amp; Song"/);
  assert.match(html, /property="og:description" content="Artist"/);
  assert.match(html, /http-equiv="refresh" content="0; url=https:\/\/www.youtube.com\/watch\?v=abcdefghijk"/);
  const response = await read(media);
  assert.equal(response.status, 200, response.ok ? undefined : await response.text());
  assert.match(response.headers.get('content-type') ?? '', /^video\/mp4/);
  assert.match(response.headers.get('cache-control') ?? '', /public.*immutable/);
  assert.equal(renders, 1);
  const range = await fetch(media, { headers: { Range: 'bytes=0-7' } });
  assert.equal(range.status, 206);
  assert.equal((await range.arrayBuffer()).byteLength, 8);
  const clip = Buffer.from(await response.arrayBuffer());
  assert.ok(clip.indexOf('moov') > 0 && clip.indexOf('moov') < clip.indexOf('mdat'));
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', 'pipe:0'],
    { input: clip, windowsHide: true });
  assert.equal(probe.status, 0, probe.stderr?.toString());
  const { streams, format } = JSON.parse(probe.stdout.toString());
  assert.deepEqual(streams.map(stream => stream.codec_name), ['h264', 'aac']);
  assert.equal(streams[0].width, 384);
  assert.ok(Number(format.duration) >= 14.8 && Number(format.duration) <= 15.1, format.duration);
  const decode = spawnSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-f', 'null', '-'],
    { input: clip, windowsHide: true });
  assert.equal(decode.status, 0, decode.stderr?.toString());
});
