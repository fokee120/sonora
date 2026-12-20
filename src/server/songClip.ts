import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { encodeMp3Section, MP3_FRAME_SAMPLES } from './bridge/DirectStream.js';
import { readProgressiveAudio, resolveProgressiveAudio } from './bridge/ProgressiveAudio.js';
import { TransferSlots } from './ytmusic/transferSlots.js';

const run = promisify(execFile);
const seconds = 15;
const slots = new TransferSlots(2, 6);

async function loadSongAudio(id: string, signal: AbortSignal) {
  const source = await resolveProgressiveAudio(id, signal);
  if (source.format === 'mp3') {
    const end = Math.min(source.size, 768 * 1024) - 1;
    return Buffer.concat(await Array.fromAsync(readProgressiveAudio(source, signal, 0, end), Buffer.from));
  }

  const duration = Number(source.url.searchParams.get('dur') || source.duration);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('Song duration unavailable');
  const secondsPerFrame = MP3_FRAME_SAMPLES / 48_000;
  const start = Math.min(25, Math.max(0, (duration - seconds) / 3));
  const frame = Math.floor(start / secondsPerFrame);
  const count = Math.max(1, Math.floor(Math.min(seconds, duration) / secondsPerFrame));
  return encodeMp3Section(source, frame, count, signal);
}

async function loadCover(id: string, requestSignal: AbortSignal) {
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(3500)]);
  try {
    const response = await fetch('https://i.ytimg.com/vi/' + id + '/hqdefault.jpg', { signal, redirect: 'error' });
    if (!response.ok || !response.headers.get('content-type')?.startsWith('image/jpeg') || !response.body) {
      await response.body?.cancel();
      return;
    }
    const reader = response.body.getReader();
    try {
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) return size ? Buffer.concat(chunks, size) : undefined;
        size += value.length;
        if (size > 512 * 1024) return;
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
  } catch {
    requestSignal.throwIfAborted();
    return undefined;
  }
}

async function encodeClip(audio: Buffer, artwork: Buffer | undefined, signal: AbortSignal) {
  const directory = await mkdtemp(join(tmpdir(), 'sonora-song-clip-'));
  try {
    const input = join(directory, 'audio.mp3');
    const image = join(directory, 'cover.jpg');
    const output = join(directory, 'clip.mp4');
    await writeFile(input, audio, { signal });
    if (artwork) await writeFile(image, artwork, { signal });
    await run('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-f', 'mp3', '-i', input,
      ...(artwork ? ['-loop', '1', '-framerate', '12', '-i', image]
        : ['-f', 'lavfi', '-i', 'color=c=0x202630:s=384x384:r=12']),
      '-map', '1:v:0', '-map', '0:a:0', '-map_metadata', '-1',
      '-vf', 'scale=384:384:force_original_aspect_ratio=increase,crop=384:384,setsar=1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-threads', '2', '-tune', 'stillimage',
      '-c:a', 'aac', '-b:a', '112k', '-ac', '2', '-t', String(seconds), '-shortest',
      '-movflags', '+faststart', output,
    ], { signal, windowsHide: true });
    const clip = await readFile(output, { signal });
    if (!clip.length || clip.length > 2 * 1024 * 1024) throw new Error('Invalid song clip');
    return clip;
  } finally { await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 75 }); }
}

export async function renderSongClip(id: string, { audio = loadSongAudio, cover = loadCover } = {}) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(23_000)]);
  const release = await slots.acquire(signal);
  try {
    const [track, artwork] = await Promise.all([audio(id, signal), cover(id, signal)]);
    return await encodeClip(track, artwork, signal);
  } finally {
    controller.abort();
    release();
  }
}
