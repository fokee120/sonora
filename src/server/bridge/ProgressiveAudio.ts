import { pooledSource } from './YtDlpPool.js';

export type ProgressiveAudioSource = {
  url: URL;
  size: number;
  format: 'm4a' | 'mp3';
  duration: number;
  expires: number;
};

type PendingSource = {
  controller: AbortController;
  result: Promise<ProgressiveAudioSource>;
  readers: number;
  orphanTimer?: ReturnType<typeof setTimeout>;
};

const ORPHAN_SOURCE_GRACE_MS = 250;
const RANGE_CHUNK = 2 * 1024 * 1024;

const prefixes = new Map<ProgressiveAudioSource, { bytes: Buffer; expires: number }>();
const PREFIX_MEMORY_LIMIT = 8 * 1024 * 1024;
let prefixBytes = 0;

export function rememberProgressivePrefix(source: ProgressiveAudioSource, bytes: Buffer) {
  const previous = cachedProgressivePrefix(source);
  prefixes.delete(source);
  prefixBytes -= previous?.bytes.length ?? 0;
  const entry = {
    bytes: previous && previous.bytes.length > bytes.length ? previous.bytes : bytes,
    expires: Math.min(Date.now() + 15 * 60_000, source.expires),
  };
  prefixes.set(source, entry);
  prefixBytes += entry.bytes.length;
  while (prefixBytes > PREFIX_MEMORY_LIMIT) {
    const oldest = prefixes.entries().next().value;
    if (!oldest) break;
    prefixes.delete(oldest[0]);
    prefixBytes -= oldest[1].bytes.length;
  }
  return entry;
}

export function cachedProgressivePrefix(source: ProgressiveAudioSource) {
  const entry = prefixes.get(source);
  if (!entry) return;
  prefixes.delete(source);
  if (entry.expires <= Date.now()) {
    prefixBytes -= entry.bytes.length;
    return;
  }
  prefixes.set(source, entry);
  return entry;
}

function isAudioCdn(url: URL) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password
    && /^[a-z0-9-]+\.googlevideo\.com$/i.test(url.hostname);
}

export async function openAudioRange(url: URL, start: number, end: number, signal: AbortSignal, size?: number) {
  const options = { redirect: 'manual' as const, signal, headers: { Range: 'bytes=' + start + '-' + end, 'Accept-Encoding': 'identity' } };
  let response = await fetch(url, options);
  for (let hops = 0; response.status >= 300 && response.status < 400 && hops < 2; hops++) {
    const location = response.headers.get('Location');
    await response.body?.cancel();
    if (!location) throw new Error('Audio CDN redirect had no destination');
    const redirected = new URL(location, url);
    if (!isAudioCdn(url) || !isAudioCdn(redirected)) throw new Error('Audio CDN redirect destination was rejected');
    url = redirected;
    response = await fetch(url, options);
  }
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range') || '');
  const total = Number(match?.[3]);
  const last = Math.min(end, total - 1);
  if (response.status !== 206 || !Number.isSafeInteger(total) || total <= start || (size !== undefined && size !== total)
    || Number(match?.[1]) !== start || Number(match?.[2]) !== last || !response.body) {
    await response.body?.cancel();
    throw Object.assign(new Error('Source does not support stable audio ranges'), {
      upstreamStatus: response.status,
      rangeFailure: response.status === 206 ? 'content-range' : 'http-status',
    });
  }
  return { body: response.body, total, length: last - start + 1 };
}

export async function readExactAudioRange(body: ReadableStream<Uint8Array>, length: number) {
  const reader = body.getReader();
  const bytes = Buffer.allocUnsafe(length);
  let offset = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (offset + value.length > length) throw new Error('Oversized audio range');
      bytes.set(value, offset);
      offset += value.length;
    }
    if (offset !== length) throw new Error('Incomplete audio range');
    return bytes;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

type AudioCandidate = { url: string; duration?: number; format?: string };

export async function selectProgressiveAudio(
  candidates: AudioCandidate[], signal: AbortSignal, readRange = openAudioRange,
): Promise<ProgressiveAudioSource> {
  signal.throwIfAborted();
  const usable = candidates.slice(0, 4).flatMap(candidate => {
    const { format } = candidate;
    if (format !== 'm4a' && format !== 'mp3') return [];
    let url: URL;
    try { url = new URL(candidate.url); } catch { return []; }
    const expires = Math.min(Number(url.searchParams.get('expire')) * 1000 - 60_000, Date.now() + 5 * 3600_000);
    if (!isAudioCdn(url) || !Number.isFinite(expires) || expires < Date.now() + 60_000) return [];
    return [{ candidate, format: format as 'm4a' | 'mp3', url, expires }];
  });
  if (!usable.length) throw new Error('No usable progressive audio representation');

  // Probe candidates in parallel: a throttled CDN host can stall one
  // representation for seconds while another answers immediately, and
  // sequential probing turned that stall into startup timeouts. Candidates
  // arrive best-first, so a lower-ranked winner still gives higher-ranked
  // probes a short grace period to beat it on quality.
  const probeController = new AbortController();
  const probeSignal = AbortSignal.any([signal, probeController.signal]);
  type Outcome = { index: number; source?: ProgressiveAudioSource; error?: unknown };
  const outcomes = usable.map((entry, index): Promise<Outcome> => (async () => {
    // Extractor lengths can be estimates. Use the actual total from the CDN
    // and admit only representations that honor exact byte ranges.
    const probe = await readRange(entry.url, 0, 8191, AbortSignal.any([probeSignal, AbortSignal.timeout(2_500)]));
    const bytes = await readExactAudioRange(probe.body, probe.length);
    const source: ProgressiveAudioSource = {
      url: entry.url, size: probe.total, duration: Number(entry.candidate.duration),
      expires: entry.expires, format: entry.format,
    };
    rememberProgressivePrefix(source, bytes);
    return { index, source };
  })().then(outcome => outcome, error => ({ index, error })));

  const settled = new Map<number, Outcome>();
  let notify!: () => void;
  let changed = new Promise<void>(resolve => { notify = resolve; });
  for (const outcome of outcomes) {
    void outcome.then(result => {
      settled.set(result.index, result);
      const wake = notify;
      changed = new Promise<void>(resolve => { notify = resolve; });
      wake();
    });
  }
  const abortWait = new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  try {
    let graceDeadline: number | undefined;
    for (;;) {
      signal.throwIfAborted();
      // Highest-ranked success whose betters have all settled (or lost the
      // grace race) wins immediately.
      for (let index = 0; index < usable.length; index++) {
        const outcome = settled.get(index);
        if (outcome?.source) return outcome.source;
        if (!outcome) break;
      }
      if (settled.size === usable.length) break;
      const anySuccess = [...settled.values()].some(outcome => outcome.source);
      if (anySuccess) {
        graceDeadline ??= Date.now() + 250;
        const remaining = graceDeadline - Date.now();
        if (remaining <= 0) {
          const winner = [...settled.values()].filter(outcome => outcome.source)
            .sort((a, b) => a.index - b.index)[0];
          return winner.source!;
        }
        await Promise.race([changed, abortWait, new Promise(resolve => setTimeout(resolve, remaining))]);
      } else {
        await Promise.race([changed, abortWait]);
      }
    }
  } finally {
    probeController.abort();
  }
  signal.throwIfAborted();
  const failure = [...settled.values()].sort((a, b) => a.index - b.index).find(outcome => outcome.error);
  throw failure?.error ?? new Error('No usable progressive audio representation');
}

/**
 * Fast path: one InnerTube player request returns plain googlevideo audio
 * URLs in a few hundred ms, versus ~2.5s+ for a yt-dlp extraction.
 *
 * Client order matters. IOS-client URLs refuse range requests that reach
 * past ~1 MiB (measured 2026-12-22: offsets below 1 MiB answer 206, at or
 * past it they 403), so section fetches died mid-song and playback stalled
 * through a discard + re-resolve cycle every ~64 seconds of audio.
 * VISIONOS-client URLs serve bounded ranges at any offset, so they go
 * first; IOS remains the fallback, then yt-dlp below.
 */
const FAST_CLIENTS = [
  {
    name: 'VISIONOS', id: '101', version: '1.02',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
    client: {
      clientName: 'VISIONOS', clientVersion: '1.02', deviceMake: 'Apple', deviceModel: 'RealityDevice17,1',
      osName: 'visionOS', osVersion: '26.5.23O471', hl: 'en', gl: 'US',
    },
  },
  {
    name: 'IOS', id: '5', version: '20.10.4',
    userAgent: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X)',
    client: {
      clientName: 'IOS', clientVersion: '20.10.4', deviceMake: 'Apple', deviceModel: 'iPhone16,2',
      osName: 'iPhone', osVersion: '18_3_2.22D82', hl: 'en', gl: 'US',
    },
  },
] as const;

// Server-issued visitorData, reused across lookups: VISIONOS answers
// LOGIN_REQUIRED to a cold request from some IPs, then accepts the retry
// carrying the visitorData from that very response.
let fastVisitorData: string | undefined;

async function playerLookup(
  profile: typeof FAST_CLIENTS[number], video: string, signal: AbortSignal,
): Promise<ProgressiveAudioSource> {
  for (let attempt = 0; ; attempt++) {
    const visitorData = fastVisitorData;
    const response = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': profile.userAgent,
        'X-YouTube-Client-Name': profile.id,
        'X-YouTube-Client-Version': profile.version,
        Origin: 'https://www.youtube.com',
        ...(visitorData ? { 'X-Goog-Visitor-Id': visitorData } : {}),
      },
      body: JSON.stringify({
        videoId: video,
        context: { client: { ...profile.client, ...(visitorData ? { visitorData } : {}) } },
        contentCheckOk: true,
        racyCheckOk: true,
        playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Fast audio lookup failed: HTTP ' + response.status);
    }
    const player = await response.json() as {
      playabilityStatus?: { status?: string };
      responseContext?: { visitorData?: string };
      videoDetails?: { lengthSeconds?: string };
      streamingData?: { adaptiveFormats?: Array<{
        itag?: number; mimeType?: string; url?: string; averageBitrate?: number; bitrate?: number;
      }> };
    };
    if (player.responseContext?.visitorData) fastVisitorData = player.responseContext.visitorData;
    if (player.playabilityStatus?.status !== 'OK') {
      // One retry with the visitorData this response just issued.
      if (attempt === 0 && fastVisitorData && fastVisitorData !== visitorData) continue;
      throw new Error('Fast audio lookup unavailable: ' + (player.playabilityStatus?.status || 'unknown'));
    }
    const duration = Number(player.videoDetails?.lengthSeconds);
    const candidates = (player.streamingData?.adaptiveFormats ?? [])
      .filter(format => format.url && format.mimeType?.startsWith('audio/mp4'))
      .sort((a, b) => (b.averageBitrate || b.bitrate || 0) - (a.averageBitrate || a.bitrate || 0))
      .map(format => ({ url: format.url!, duration, format: 'm4a' }));
    if (!candidates.length) throw new Error('Fast audio lookup returned no audio formats');
    return selectProgressiveAudio(candidates, signal);
  }
}

async function extractAudioSourceFast(video: string, signal: AbortSignal): Promise<ProgressiveAudioSource> {
  let failure: unknown;
  for (const profile of FAST_CLIENTS) {
    try {
      return await playerLookup(profile, video, signal);
    } catch (error) {
      signal.throwIfAborted();
      failure = error;
    }
  }
  throw failure ?? new Error('Fast audio lookup failed');
}

async function extractAudioSource(video: string, signal: AbortSignal): Promise<ProgressiveAudioSource> {
  if (process.env.SONORA_DISABLE_FAST_RESOLVER !== '1') {
    try {
      return await extractAudioSourceFast(video, signal);
    } catch (error) {
      signal.throwIfAborted();
      // Fall through to yt-dlp: it uses a different client and CDN hosts.
    }
  }
  const job = await pooledSource(video, 'visionos', signal, true);
  job.stderr.resume();
  let value = '';
  try {
    for await (const chunk of job.stdout) {
      signal.throwIfAborted();
      value += chunk;
      if (value.length > 24 * 1024) throw new Error('Invalid audio source');
    }
  } finally {
    if (job.exitCode === null) job.kill();
  }
  signal.throwIfAborted();
  if (job.exitCode !== 0 || !value) throw new Error('Progressive audio is unavailable');

  const result = JSON.parse(value);
  return selectProgressiveAudio(Array.isArray(result.candidates) ? result.candidates : [result], signal);
}

function readResolution(entry: PendingSource, signal: AbortSignal) {
  return new Promise<ProgressiveAudioSource>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    entry.result.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

/** Share lookups across the range timeout and immediate streaming fallback. */
export function createProgressiveAudioResolver(
  extract: (video: string, signal: AbortSignal) => Promise<ProgressiveAudioSource>,
  orphanGraceMs = ORPHAN_SOURCE_GRACE_MS,
) {
  const sources = new Map<string, ProgressiveAudioSource>();
  const pending = new Map<string, PendingSource>();

  return {
    async resolve(video: string, signal: AbortSignal) {
      signal.throwIfAborted();
      if (!/^[\w-]{11}$/.test(video)) throw new Error('Invalid video ID');
      const saved = sources.get(video);
      if (saved && saved.expires > Date.now()) return saved;

      let entry = pending.get(video);
      if (!entry) {
        if (pending.size >= 12) throw new Error('Audio source lookup is busy');
        const controller = new AbortController();
        const result = extract(video, controller.signal).then(source => {
          controller.signal.throwIfAborted();
          sources.delete(video);
          sources.set(video, source);
          if (sources.size > 256) sources.delete(sources.keys().next().value!);
          return source;
        }).finally(() => {
          const current = pending.get(video);
          if (current?.controller === controller) {
            clearTimeout(current.orphanTimer);
            pending.delete(video);
          }
        });
        entry = { controller, result, readers: 0 };
        pending.set(video, entry);
      } else {
        clearTimeout(entry.orphanTimer);
        entry.orphanTimer = undefined;
      }

      entry.readers++;
      try {
        return await readResolution(entry, signal);
      } finally {
        entry.readers--;
        if (!entry.readers && pending.get(video) === entry) {
          // The iOS range path gives up after five seconds and immediately
          // falls back to streaming. Retain an abandoned extraction briefly
          // so that fallback can adopt it instead of restarting yt-dlp.
          entry.orphanTimer = setTimeout(() => {
            if (pending.get(video) !== entry || entry.readers) return;
            pending.delete(video);
            entry.controller.abort();
          }, orphanGraceMs);
          entry.orphanTimer.unref?.();
        }
      }
    },
    discard(video: string, source: ProgressiveAudioSource) {
      if (sources.get(video) === source) sources.delete(video);
    },
  };
}

const progressiveAudioResolver = createProgressiveAudioResolver(extractAudioSource);

/** Reuse extraction across a browser's range probes and a simultaneous prefix request. */
export function resolveProgressiveAudio(video: string, signal: AbortSignal) {
  return progressiveAudioResolver.resolve(video, signal);
}

export function discardProgressiveAudio(video: string, source: ProgressiveAudioSource) {
  progressiveAudioResolver.discard(video, source);
  const entry = prefixes.get(source);
  if (entry) {
    prefixes.delete(source);
    prefixBytes -= entry.bytes.length;
  }
}

/** Read from an exact byte position, reusing any cached bytes from the same source. */
export async function* readProgressiveAudio(
  source: ProgressiveAudioSource, signal: AbortSignal, start = 0, end = source.size - 1,
): AsyncGenerator<Uint8Array> {
  signal.throwIfAborted();
  const cached = cachedProgressivePrefix(source)?.bytes;
  let offset = start;
  if (cached && start < cached.length) {
    yield cached.subarray(start, end + 1);
    offset = cached.length;
  }

  while (offset <= end) {
    const last = Math.min(end, offset + RANGE_CHUNK - 1);
    const part = await openAudioRange(source.url, offset, last, signal, source.size);
    const reader = part.body.getReader();
    try {
      let received = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value.length) continue;
        received += value.length;
        if (received > part.length) throw new Error('Oversized audio range');
        yield value;
      }
      if (received !== part.length) throw new Error('Incomplete audio range');
    } finally {
      await reader.cancel().catch(() => {});
    }
    offset = last + 1;
  }
}
