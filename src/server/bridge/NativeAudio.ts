import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { encodeMp3Section, MP3_FRAME_BYTES, seekableMp3Metadata } from './DirectStream.js';
import { discardProgressiveAudio, readProgressiveAudio, resolveProgressiveAudio, type ProgressiveAudioSource } from './ProgressiveAudio.js';
import { TransferSlots } from '../ytmusic/transferSlots.js';

const SECTION_FRAMES = 256;
const SECTION_BYTES = SECTION_FRAMES * MP3_FRAME_BYTES;
const MAX_SECTIONS = 64;
const slots = new TransferSlots(6, 24);
const previewSlots = new TransferSlots(2, 8);
// Background section-0 encodes (probe/prefix warming) get their own small
// pool so warming a search page can never queue ahead of live playback.
const warmSlots = new TransferSlots(2, 16);
const sections = new Map<string, Promise<Buffer>>();

function section(source: ProgressiveAudioSource, number: number, frames: number, encode: typeof encodeMp3Section,
  pool: TransferSlots = slots) {
  const key = source.url.href + '#' + number;
  const entry = sections.get(key) ?? (async () => {
    const signal = AbortSignal.timeout(12_000);
    const release = await pool.acquire(signal);
    try {
      const first = number * SECTION_FRAMES;
      return await encode(source, first, Math.min(SECTION_FRAMES, frames - first), signal);
    } finally {
      release();
    }
  })();
  sections.delete(key);
  sections.set(key, entry);
  if (sections.size > MAX_SECTIONS) sections.delete(sections.keys().next().value!);
  void entry.catch(() => {
    if (sections.get(key) === entry) sections.delete(key);
  });
  return entry;
}

/**
 * Start encoding section 0 before playback asks for it. Safari probes with a
 * two-byte range, waits for the answer, then requests the file; without this
 * the probe pays the source lookup and the real request then pays the encode
 * serially. Prefix warming calls this too, so a first play of a warmed track
 * starts from a cached section instead of a cold ffmpeg run.
 */
export function warmNativeMp3Sections(source: ProgressiveAudioSource, encode: typeof encodeMp3Section = encodeMp3Section) {
  if (source.format === 'mp3') return;
  let frames: number;
  try {
    frames = seekableMp3Metadata(source).frames;
  } catch {
    return;
  }
  void section(source, 0, frames, encode, warmSlots).catch(() => {});
}

async function* readMp3(
  source: ProgressiveAudioSource, info: ReturnType<typeof seekableMp3Metadata>, start: number, end: number, signal: AbortSignal,
  encode: typeof encodeMp3Section,
) {
  if (start < MP3_FRAME_BYTES) {
    // A two-byte probe only needs metadata. A playback response must have
    // real MP3 frames ready before its 206 headers or Info frame are sent.
    if (end >= MP3_FRAME_BYTES) {
      // Start the following sections now, not after section 0 lands: Safari
      // wants more than one section buffered before it dares to play.
      const first = section(source, 0, info.frames, encode);
      const totalSections = Math.ceil(info.frames / SECTION_FRAMES);
      for (let ahead = 1; ahead <= 2 && ahead < totalSections; ahead++) {
        void section(source, ahead, info.frames, encode).catch(() => {});
      }
      await first;
    }
    signal.throwIfAborted();
    yield info.header.subarray(start, end + 1);
  }
  for (let position = Math.max(0, start - MP3_FRAME_BYTES); position <= end - MP3_FRAME_BYTES;) {
    signal.throwIfAborted();
    const number = Math.floor(position / SECTION_BYTES);
    const first = number * SECTION_BYTES;
    // Prefetch upcoming sections while this one streams: each section is a
    // CDN range fetch plus an ffmpeg encode, and serializing them starves
    // the client buffer on a high-latency upstream.
    const totalSections = Math.ceil(info.frames / SECTION_FRAMES);
    for (let ahead = 1; ahead <= 2 && number + ahead < totalSections
      && (number + ahead) * SECTION_BYTES <= end - MP3_FRAME_BYTES; ahead++) {
      void section(source, number + ahead, info.frames, encode).catch(() => {});
    }
    const bytes = await section(source, number, info.frames, encode);
    signal.throwIfAborted();
    const next = Math.min(end - MP3_FRAME_BYTES + 1, first + bytes.length);
    yield bytes.subarray(position - first, next - first);
    position = next;
  }
}

function byteRange(header: string | undefined, size: number) {
  const all = { start: 0, end: size - 1, partial: false };
  if (!header) return all;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return all;
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  if (!Number.isSafeInteger(start) || start > end) return;
  return { start, end, partial: true };
}

function noteAudioFailure(res: Response, stage: string, error: unknown) {
  const details = error as { rangeFailure?: string; upstreamStatus?: number; message?: string; name?: string };
  res.locals.audioFailure = details.rangeFailure || (
    details.name === 'TimeoutError' ? 'timeout' : details.message?.startsWith('MP3 encoding failed') ? 'encoder' : stage
  );
  res.locals.upstreamAudioStatus = details.upstreamStatus;
}

function representationKey(source: ProgressiveAudioSource, size: number) {
  const params = source.url.searchParams;
  return JSON.stringify([source.format, size, source.size, params.get('itag'), params.get('lmt'),
    params.get('dur') || source.duration]);
}

export function nativeAudioHandler(
  resolveSource = resolveProgressiveAudio,
  getMp3Section = encodeMp3Section,
  discardSource = discardProgressiveAudio,
  preview = false,
) {
  return async (req: Request, res: Response) => {
    const { videoId } = req.params;
    if (!/^[\w-]{11}$/.test(videoId)) {
      res.sendStatus(404);
      return;
    }
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    const signal = controller.signal;
    res.set({ 'Cache-Control': 'private, no-store, no-transform', 'X-Content-Type-Options': 'nosniff' });
    let stage = 'source';
    let releasePreview: (() => void) | undefined;
    try {
      if (preview && req.method !== 'HEAD') releasePreview = await previewSlots.acquire(AbortSignal.any([signal, AbortSignal.timeout(15000)]));
      // One fresh retry: a throttled extraction or CDN probe is usually
      // transient, and a 502 here becomes an errored track on iOS.
      const source = await resolveSource(videoId, AbortSignal.any([signal, AbortSignal.timeout(12_000)]))
        .catch(async error => {
          if (signal.aborted) throw error;
          return resolveSource(videoId, AbortSignal.any([signal, AbortSignal.timeout(12_000)]));
        });
      // Use the same first two encoded sections as full playback. Capping
      // at a section boundary keeps the section cache shared with streams.
      const info = source.format === 'mp3' && !preview ? undefined : seekableMp3Metadata(source, preview ? 2 * SECTION_FRAMES : Infinity);
      const size = info?.size ?? source.size;
      const representation = representationKey(source, size);
      const asset = createHash('sha256').update(videoId + representation).digest('hex').slice(0, 24);
      const etag = '"' + asset + '"';
      const ifRange = req.get('If-Range');
      const range = byteRange(ifRange && ifRange !== etag ? undefined : req.get('Range'), size);
      res.set({ 'Accept-Ranges': 'bytes', ETag: etag });
      if (!range) {
        res.status(416).set('Content-Range', 'bytes */' + size).end();
        return;
      }
      const { start, end, partial } = range;
      const headers = () => {
        res.status(partial ? 206 : 200).set({
          'Content-Type': 'audio/mpeg',
          'Content-Length': String(end - start + 1),
          'X-Accel-Buffering': 'no',
        });
        if (partial) res.set('Content-Range', 'bytes ' + start + '-' + end + '/' + size);
        if (preview) res.set('Cache-Control', 'private, max-age=1800, no-transform');
        res.locals.audioStarted?.();
      };
      // A probe or HEAD means playback is about to start: overlap the
      // section-0 encode with the client's turnaround instead of paying it
      // serially on the full-file request that follows.
      if (info && start === 0 && (req.method === 'HEAD' || end < MP3_FRAME_BYTES)) {
        warmNativeMp3Sections(source, getMp3Section);
      }
      if (req.method === 'HEAD') {
        headers();
        res.end();
        return;
      }
      stage = 'audio';
      async function* readNativeRange() {
        let current = source;
        let offset = start;
        let refreshed = false;
        while (offset <= end) {
          try {
            const chunks = info ? readMp3(current, info, offset, end, signal, getMp3Section)
              : readProgressiveAudio(current, signal, offset, end);
            for await (const bytes of chunks) {
              offset += bytes.length;
              yield bytes;
            }
            break;
          } catch (error) {
            const status = (error as { upstreamStatus?: number }).upstreamStatus;
            if (status === 403 || status === 410) discardSource(videoId, current);
            // Before the first emitted byte nothing is committed to the
            // client, so any transient failure earns one fresh-source retry
            // instead of a 502. Mid-stream only expiry statuses can resume.
            const uncommitted = offset === start;
            if (uncommitted && status !== 403 && status !== 410) discardSource(videoId, current);
            if (signal.aborted || refreshed || (!uncommitted && status !== 403 && status !== 410)) throw error;
            refreshed = true;
            const fresh = await resolveSource(videoId, AbortSignal.any([signal, AbortSignal.timeout(12_000)]));
            const newSize = fresh.format === 'mp3' && !preview ? fresh.size : seekableMp3Metadata(fresh, preview ? 2 * SECTION_FRAMES : Infinity).size;
            // Continue from the last emitted byte only for the same representation.
            if (representationKey(fresh, newSize) !== representation) throw error;
            current = fresh;
          }
        }
      }
      const bytes = readNativeRange();
      try {
        const first = await bytes.next();
        if (first.done) throw new Error('Empty MP3 range');
        headers();
        async function* payload() {
          try {
            yield first.value;
            yield* bytes;
          } catch (error) {
            if (!signal.aborted) noteAudioFailure(res, stage, error);
            throw error;
          }
        }
        await pipeline(Readable.from(payload(), { objectMode: false }), res, { signal });
      } finally {
        await bytes.return(undefined);
      }
    } catch (error) {
      if (signal.aborted) return;
      noteAudioFailure(res, stage, error);
      if (!res.destroyed && !res.headersSent) res.sendStatus(preview && (error as {status?:number}).status === 503 ? 503 : 502);
      else if (!res.destroyed) res.destroy();
    } finally {
      releasePreview?.();
    }
  };
}
