import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { indexedAudioStart, parseAudioIndex, readAudioIndexPrefix } from './AudioSegments.js';
import {
  cachedProgressivePrefix, discardProgressiveAudio, openAudioRange, readExactAudioRange,
  readProgressiveAudio, resolveProgressiveAudio, type ProgressiveAudioSource,
} from './ProgressiveAudio.js';
import { pooledSource } from './YtDlpPool.js';

const MP3_SAMPLE_RATE = 48_000;
export const MP3_FRAME_SAMPLES = 1_152;
// MPEG-1 Layer III at 128 kbit/s and 48 kHz uses 384 bytes per frame.
export const MP3_FRAME_BYTES = 384;

type FixedLength = { samples: number; startSample: number; independent?: boolean };
export type PreparedMp3 = { size: number; stream: (signal: AbortSignal) => AsyncGenerator<Buffer> };

function waitForSource<T>(source: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void source.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

async function* encodeMp3(
  input: Readable, controller: AbortController, signal: AbortSignal, start: number,
  original?: ProgressiveAudioSource['format'], fixed?: FixedLength,
): AsyncGenerator<Buffer> {
  const filter = fixed ? [
    'aresample=' + MP3_SAMPLE_RATE,
    'atrim=start_sample=' + fixed.startSample,
    'apad=whole_len=' + fixed.samples,
    'atrim=end_sample=' + fixed.samples,
    'asetpts=PTS-STARTPTS',
  ].join(',') : undefined;
  const copy = original === 'mp3' && !fixed;
  const encoder = spawn('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-probesize', '32768', '-analyzeduration', '500000',
    ...(original ? ['-f', original === 'm4a' ? 'mov' : 'mp3'] : []),
    '-i', 'pipe:0', ...(start && !fixed ? ['-ss', String(start)] : []), '-map', '0:a:0', '-vn',
    ...(filter ? ['-af', filter, '-ar', String(MP3_SAMPLE_RATE), '-ac', '2'] : []),
    '-c:a', copy ? 'copy' : 'libmp3lame',
    ...(copy ? [] : ['-b:a', '128k']),
    ...(fixed?.independent ? ['-reservoir', '0'] : []),
    '-f', 'mp3', '-write_xing', '0', '-id3v2_version', '0', '-flush_packets', '1', 'pipe:1',
  ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let diagnostics = '';
  encoder.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-4096); });
  encoder.on('error', error => encoder.stdout.destroy(error));
  const exited = new Promise<number | null>(resolve => { encoder.once('close', resolve); });
  let inputFailure: unknown;
  const transfer = pipeline(input, encoder.stdin, { signal }).catch(error => {
    // A trimmed encoder may finish before the last input packet. Its exact
    // output length and exit code are still verified for the range response.
    const inputClosed = ['EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error?.code)
      || (error?.code === 'EOF' && error?.syscall === 'write');
    if (fixed && !signal.aborted && inputClosed) return;
    inputFailure = error;
    encoder.stdout.destroy(error);
  });
  const abort = () => encoder.stdout.destroy(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    if (signal.aborted) abort();
    let received = false;
    for await (const chunk of encoder.stdout) {
      received = true;
      yield chunk;
    }
    await transfer;
    if (inputFailure) throw inputFailure;
    if ((await exited) !== 0 || !received) throw new Error('MP3 encoding failed: ' + diagnostics.trim());
  } finally {
    signal.removeEventListener('abort', abort);
    controller.abort();
    if (encoder.exitCode === null && encoder.signalCode === null) encoder.kill();
    await transfer;
    await exited;
  }
}

function mp3InformationFrame(first: Buffer, frames: number, size: number) {
  if (first.length < 4 || first.readUIntBE(0, 3) !== 0xfffb94 || (first[3] & 0xc0) === 0xc0) {
    throw new Error('Unexpected MP3 frame format');
  }
  const info = Buffer.alloc(MP3_FRAME_BYTES);
  first.copy(info, 0, 0, 4);
  // The 32-byte MPEG-1 stereo side information is followed by the Info tag.
  info.write('Info', 36, 'ascii');
  info.writeUInt32BE(3, 40); // Frame count and total bytes are present.
  info.writeUInt32BE(frames, 44);
  info.writeUInt32BE(size, 48);
  return info;
}

export function seekableMp3Metadata(source: ProgressiveAudioSource, frameLimit = Infinity) {
  const duration = Number(source.url.searchParams.get('dur') || source.duration);
  const frames = Math.min(frameLimit, Math.ceil(duration * MP3_SAMPLE_RATE / MP3_FRAME_SAMPLES));
  const size = (frames + 1) * MP3_FRAME_BYTES;
  if (!Number.isSafeInteger(frames) || frames < 1 || size > 0xffffffff) throw new Error('Invalid MP3 duration');
  const header = mp3InformationFrame(Buffer.from([0xff, 0xfb, 0x94, 0x00]), frames, size);
  return { frames, size, header };
}

// Whole sidx segments (~10s, ~160 KB at itag 140) shared across section
// encodes. Fetches run on their own timeout, not the requesting encode's
// signal, so one skipped song cannot abort a segment another section is
// waiting on. Bounded LRU; a failed fetch is evicted for the next attempt.
const MAX_CACHED_SEGMENTS = 48;
const sourceSegments = new Map<string, Promise<Buffer>>();

function sourceSegment(source: ProgressiveAudioSource, segment: { offset: number; size: number }) {
  const key = source.url.href + '#seg' + segment.offset;
  let entry = sourceSegments.get(key);
  if (!entry) {
    entry = (async () => {
      const prefix = cachedProgressivePrefix(source)?.bytes;
      if (prefix && prefix.length >= segment.offset + segment.size) {
        return prefix.subarray(segment.offset, segment.offset + segment.size);
      }
      const part = await openAudioRange(
        source.url, segment.offset, segment.offset + segment.size - 1,
        AbortSignal.timeout(15_000), source.size,
      );
      return readExactAudioRange(part.body, part.length);
    })();
    sourceSegments.set(key, entry);
    if (sourceSegments.size > MAX_CACHED_SEGMENTS) {
      sourceSegments.delete(sourceSegments.keys().next().value!);
    }
    void entry.catch(() => {
      if (sourceSegments.get(key) === entry) sourceSegments.delete(key);
    });
  } else {
    sourceSegments.delete(key);
    sourceSegments.set(key, entry);
  }
  return entry;
}

/** Encode an independently readable run of fixed-size MP3 frames. */
export async function encodeMp3Section(source: ProgressiveAudioSource, frame: number, count: number, signal: AbortSignal) {
  // Keep audible context on both edges before discarding the warm-up and delay frames.
  const warmup = Math.min(frame, 8);
  const startSample = (frame - warmup) * MP3_FRAME_SAMPLES;
  const samples = (count + warmup + 1) * MP3_FRAME_SAMPLES;
  const start = startSample / MP3_SAMPLE_RATE;
  const stop = (startSample + samples) / MP3_SAMPLE_RATE;
  const index = source.format === 'm4a' ? parseAudioIndex(await readAudioIndexPrefix(source, signal)) : undefined;
  const begin = index?.segments.findLast(segment => segment.time / index.scale <= start);
  const last = index?.segments.find(segment => (segment.time + segment.ticks) / index.scale >= stop);
  const lastByte = last && last.offset + last.size <= source.size ? last.offset + last.size - 1 : source.size - 1;
  const offset = index?.initialization && begin?.time && begin.offset < lastByte ? begin.offset : 0;
  const trim = startSample - (offset && begin && index ? Math.round(begin.time * MP3_SAMPLE_RATE / index.scale) : 0);
  const controller = new AbortController();
  const active = AbortSignal.any([signal, controller.signal]);
  // Sections overlap by design (warm-up frames, 10s source segments), so
  // fetching each section's input range from scratch re-downloaded every
  // segment about twice through googlevideo's paced ranges. Fetch whole
  // sidx segments once, cache them, and start the needed fetches in
  // parallel; later sections reuse the bytes.
  const needed = index?.initialization
    ? index.segments.filter(segment => segment.offset <= lastByte && segment.offset + segment.size - 1 >= offset)
    : [];
  async function* input() {
    if (needed.length && index?.initialization) {
      yield index.initialization;
      const fetches = needed.map(segment => sourceSegment(source, segment));
      for (let i = 0; i < needed.length; i++) {
        const bytes = await fetches[i];
        active.throwIfAborted();
        const segment = needed[i];
        const from = Math.max(0, offset - segment.offset);
        const to = Math.min(segment.size, lastByte - segment.offset + 1);
        if (to > from) yield bytes.subarray(from, to);
      }
      return;
    }
    if (offset && index?.initialization) yield index.initialization;
    yield* readProgressiveAudio(source, active, offset, lastByte);
  }
  const chunks = await Array.fromAsync(encodeMp3(Readable.from(input(), { objectMode: false }), controller, active,
    0, source.format, { samples, startSample: trim, independent: true }));
  const encoded = Buffer.concat(chunks);
  const first = (warmup + 1) * MP3_FRAME_BYTES;
  const end = first + count * MP3_FRAME_BYTES;
  const expected = (Math.ceil(samples / MP3_FRAME_SAMPLES) + 1) * MP3_FRAME_BYTES;
  if (encoded.length !== expected || encoded.readUIntBE(first, 3) !== 0xfffb94) throw new Error('Incomplete seekable MP3 section');
  return encoded.subarray(first, end);
}

export async function prepareRangedMp3(
  videoId: string, start: number, signal: AbortSignal, sharedSource?: Promise<ProgressiveAudioSource>,
): Promise<PreparedMp3 | undefined> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(start > 0 ? 10_000 : 9_000)]);
  const source = sharedSource
    ? await waitForSource(sharedSource, deadline)
    : await resolveProgressiveAudio(videoId, deadline);
  if (source.format === 'mp3' && start === 0) {
    return { size: source.size, async *stream(signal) {
      for await (const chunk of readProgressiveAudio(source, signal)) yield Buffer.from(chunk);
    } };
  }

  // Prefer the exact representation duration. When unavailable use the source
  // metadata, with padding/trimming to preserve the advertised byte length.
  const duration = Number(source.url.searchParams.get('dur') || source.duration);
  if (!Number.isFinite(duration) || duration <= start) return;
  const startSample = Math.round(start * MP3_SAMPLE_RATE);
  const samples = Math.round(duration * MP3_SAMPLE_RATE) - startSample;
  if (!Number.isSafeInteger(samples) || samples <= 0) return;
  // LAME emits a delay frame in addition to the frames needed for these samples.
  const frames = Math.ceil(samples / MP3_FRAME_SAMPLES) + 1;
  const size = (frames + 1) * MP3_FRAME_BYTES;
  if (size > 0xffffffff) return;

  return { size, async *stream(signal) {
    const controller = new AbortController();
    const active = AbortSignal.any([signal, controller.signal]);
    const deadline = setTimeout(() => controller.abort(new Error('MP3 encoder startup timed out')), 7_000);
    let first = true;
    try {
      const segment = start > 0 && source.format === 'm4a'
        ? indexedAudioStart(await readAudioIndexPrefix(source, active), source.size, start)
        : undefined;
      async function* input() {
        if (segment) yield segment.initialization;
        yield* readProgressiveAudio(source, active, segment?.offset);
      }
      const trim = startSample - Math.round((segment?.time ?? 0) * MP3_SAMPLE_RATE);
      const stream = Readable.from(input(), { objectMode: false });
      for await (const chunk of encodeMp3(stream, controller, active, 0, source.format, { samples, startSample: trim })) {
        if (first) {
          const info = mp3InformationFrame(chunk, frames, size);
          first = false;
          clearTimeout(deadline);
          yield info;
        }
        yield chunk;
      }
    } catch (error) {
      if (!signal.aborted && first) discardProgressiveAudio(videoId, source);
      throw error;
    } finally {
      clearTimeout(deadline);
      controller.abort();
    }
  } };
}

export async function* directStream(
  videoId: string, signal: AbortSignal, start = 0, trace = 'untraced',
  sharedSource?: Promise<ProgressiveAudioSource>, cancelSharedSource?: () => void,
): AsyncGenerator<Buffer> {
  if (!/^[\w-]{11}$/.test(videoId)) throw new Error('Invalid video ID');
  const started = Date.now();
  const timing = (event: string, source: string) => {
    if (process.env.SONORA_DEBUG_PLAYBACK !== 'true') return;
    console.log('[playback timing]', JSON.stringify({ side: 'extractor', trace, event, source, elapsedMs: Date.now() - started }));
  };

  for (const mode of ['progressive', 'visionos', 'default'] as const) {
    signal.throwIfAborted();
    const controller = new AbortController();
    const attempt = AbortSignal.any([signal, controller.signal]);
    const deadline = setTimeout(() => controller.abort(new Error('MP3 stream startup timed out')), mode === 'progressive' ? 9_000 : 12_000);
    let emitted = false;
    let resolved: ProgressiveAudioSource | undefined;
    try {
      let output: AsyncIterable<Uint8Array>;
      let verifySource: (() => void) | undefined;
      if (mode === 'progressive') {
        resolved = sharedSource ? await waitForSource(sharedSource, attempt) : await resolveProgressiveAudio(videoId, attempt);
        timing('source_resolved', resolved.format);
        const bytes = readProgressiveAudio(resolved, attempt);
        output = resolved.format === 'mp3' && start === 0 ? bytes
          : encodeMp3(Readable.from(bytes, { objectMode: false }), controller, attempt, start, resolved.format);
      } else {
        const job = await pooledSource(videoId, mode === 'default' ? undefined : mode, attempt);
        job.stderr.resume();
        output = encodeMp3(job.stdout, controller, attempt, start);
        verifySource = () => { if (job.exitCode !== 0) throw new Error('YouTube audio transfer failed'); };
      }

      for await (const chunk of output) {
        attempt.throwIfAborted();
        if (!chunk.length) continue;
        if (!emitted) {
          clearTimeout(deadline);
          timing('mp3_first_byte', mode);
          emitted = true;
        }
        yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      }
      verifySource?.();
      if (!emitted) throw new Error('Empty MP3 stream');
      return;
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (mode === 'progressive') cancelSharedSource?.();
      if (resolved && !emitted) discardProgressiveAudio(videoId, resolved);
      if (emitted || mode === 'default') throw error;
      timing('source_fallback', mode);
    } finally {
      clearTimeout(deadline);
      controller.abort();
    }
  }
}
