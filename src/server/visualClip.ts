import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { TransferSlots } from './ytmusic/transferSlots.js';

const run = promisify(execFile);
const slots = new TransferSlots(1, 8);
const clips = new Map<string, Promise<Buffer>>();
const maxClipBytes = 3 * 1024 * 1024;

async function makeClip(url: string, headers: Record<string, string>) {
  const signal = AbortSignal.timeout(18_000);
  const release = await slots.acquire(signal);
  let folder: string | undefined;
  try {
    folder = await mkdtemp(join(tmpdir(), 'sonora-visual-'));
    const output = join(folder, 'clip.mp4');
    const upstreamHeaders = Object.entries(headers).map(([key, value]) =>
      key + ': ' + value.replace(/[\r\n]/g, '') + '\r\n',
    ).join('');
    await run('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-rw_timeout', '6000000',
      '-protocol_whitelist', 'https,tls,tcp', '-headers', upstreamHeaders, '-i', url,
      '-f', 'lavfi', '-i', 'anullsrc=channel_layout=mono:sample_rate=44100',
      '-map', '0:v:0', '-map', '1:a:0', '-map_metadata', '-1',
      '-vf', 'fps=24,scale=trunc(iw*min(1\\,480/ih)/2)*2:trunc(ih*min(1\\,480/ih)/2)*2,setsar=1',
      '-c:v', 'libx264', '-profile:v', 'baseline', '-preset', 'ultrafast', '-threads', '2',
      '-pix_fmt', 'yuv420p', '-crf', '27', '-maxrate', '950k', '-bufsize', '1M',
      '-c:a', 'aac', '-b:a', '32k', '-t', '16', '-shortest', '-fs', String(maxClipBytes),
      '-movflags', '+faststart', output,
    ], { signal, windowsHide: true });
    const bytes = await readFile(output, { signal });
    if (!bytes.length || bytes.length > maxClipBytes) throw new Error('Invalid video clip');
    return bytes;
  } finally {
    release();
    if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 75 });
  }
}

// A small fast-start H.264 file gives the iPhone player a short, seekable loop
// without pulling the upstream video's index and every intervening range.
export function mobileVisualClip(id: string, url: string, headers: Record<string, string>) {
  const active = clips.get(id);
  if (active) return active;
  const clip = makeClip(url, headers);
  clips.set(id, clip);
  if (clips.size > 16) clips.delete(clips.keys().next().value!);
  void clip.catch(() => { if (clips.get(id) === clip) clips.delete(id); });
  return clip;
}
