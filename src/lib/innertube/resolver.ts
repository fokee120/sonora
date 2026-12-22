import { httpRequest } from './transport.js';
import { clearVisitorData, getVisitorData, setVisitorData } from './visitorData.js';

/**
 * Client-side stream resolver — replaces yt-dlp/ffmpeg on device.
 *
 * Proven in Stage 0 (sonora-ios/stage0/LOG.md): the VISIONOS InnerTube
 * client (id 101) returns plain googlevideo URLs for itag 140
 * (audio/mp4 AAC ~128k, fragmented MP4 with moov+sidx up front) with no
 * PO token, no deciphering, no cookies. AVPlayer plays that natively.
 * IOS (id 5) is the fallback context, then Piped-compatible instances.
 *
 * Policy:
 * - Resolve lazily per play; cache per videoId until the URL's own
 *   `expire` (minus 60s, capped 5h). URLs are IP-bound and expire ~6h —
 *   never persist them.
 * - On 403/410 mid-stream (IP change, expiry): invalidate and re-resolve
 *   once, resume at position — see handleStreamForbidden / PlayerEngine.
 * - On LOGIN_REQUIRED: retry once with fresh visitorData, then IOS.
 */

export interface ResolvedStream {
  videoId: string;
  url: string;
  mimeType: string;
  itag?: number;
  bitrate: number;
  contentLength: number;
  durationSeconds: number;
  title?: string;
  author?: string;
  thumbnailUrl?: string;
  clientUsed: string;
  expiresAt: number;
}

type JsonLike = { [key: string]: any };

const VISIONOS = {
  name: 'VISIONOS',
  id: '101',
  version: '1.02',
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
  client: {
    clientName: 'VISIONOS',
    clientVersion: '1.02',
    deviceMake: 'Apple',
    deviceModel: 'RealityDevice17,1',
    osName: 'visionOS',
    osVersion: '26.5.23O471',
    hl: 'en',
    gl: 'US',
  },
} as const;

const IOS = {
  name: 'IOS',
  id: '5',
  version: '20.10.4',
  userAgent: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X)',
  client: {
    clientName: 'IOS',
    clientVersion: '20.10.4',
    deviceMake: 'Apple',
    deviceModel: 'iPhone16,2',
    osName: 'iPhone',
    osVersion: '18.3.2.22D82',
    hl: 'en',
    gl: 'US',
  },
} as const;

const PIPED_INSTANCES = [
  'https://pipedapi.kavin.rocks',
  'https://api.piped.private.coffee',
  'https://pipedapi.reallyaweso.me',
  'https://pipedapi.ducks.party',
];

const cache = new Map<string, ResolvedStream>();
const inFlight = new Map<string, Promise<ResolvedStream>>();

function expiryFromUrl(url: string, expiresInSeconds: number): number {
  let expiresAt = Date.now() + Math.min(expiresInSeconds || 21540, 5 * 3600) * 1000;
  try {
    const expire = Number(new URL(url).searchParams.get('expire'));
    if (Number.isFinite(expire) && expire > 0) {
      expiresAt = Math.min(expiresAt, expire * 1000 - 60_000);
    }
  } catch { /* keep expiresInSeconds-based expiry */ }
  return expiresAt;
}

async function playerRequest(
  profile: typeof VISIONOS | typeof IOS,
  videoId: string,
  signal?: AbortSignal,
): Promise<JsonLike> {
  const visitorData = getVisitorData();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': profile.userAgent,
    'X-YouTube-Client-Name': profile.id,
    'X-YouTube-Client-Version': profile.version,
    Origin: 'https://www.youtube.com',
  };
  if (visitorData) headers['X-Goog-Visitor-Id'] = visitorData;
  const result = await httpRequest<JsonLike>({
    url: 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
    method: 'POST',
    headers,
    timeoutMs: 15000,
    signal,
    data: {
      videoId,
      context: { client: { ...profile.client, ...(visitorData ? { visitorData } : {}) } },
      contentCheckOk: true,
      racyCheckOk: true,
      playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
    },
  });
  if (result.status < 200 || result.status >= 300 || !result.data) {
    throw new Error(`InnerTube player failed: HTTP ${result.status}`);
  }
  setVisitorData(result.data?.responseContext?.visitorData);
  return result.data;
}

function pickFormat(data: JsonLike, videoId: string, clientUsed: string): ResolvedStream {
  const status = data?.playabilityStatus?.status;
  if (status && status !== 'OK') {
    const reason = data?.playabilityStatus?.reason || status;
    throw new Error(`Playback blocked (${reason})`);
  }
  const formats: JsonLike[] = data?.streamingData?.adaptiveFormats ?? [];
  const audio = formats.filter((f) => String(f.mimeType || '').startsWith('audio/') && typeof f.url === 'string' && f.url);
  if (!audio.length) {
    const ciphered = formats.some((f) => String(f.mimeType || '').startsWith('audio/') && f.signatureCipher);
    throw new Error(ciphered ? 'Audio format is cipher-protected for this client' : 'No audio-only formats returned');
  }
  // itag 140 (AAC-LC m4a) is AVPlayer-native; prefer it, then any
  // audio/mp4 by bitrate, then anything else (webm/opus last — AVPlayer
  // cannot play it, so it only matters for completeness).
  const rank = (f: JsonLike) => (Number(f.itag) === 140 ? 3 : String(f.mimeType).startsWith('audio/mp4') ? 2 : 1);
  const best = [...audio].sort((a, b) => rank(b) - rank(a)
    || Number(b.averageBitrate || b.bitrate || 0) - Number(a.averageBitrate || a.bitrate || 0))[0];
  const details = data?.videoDetails ?? {};
  const thumbnails: JsonLike[] = details?.thumbnail?.thumbnails ?? [];
  const thumbnail = [...thumbnails].sort((a, b) => (b.width || 0) - (a.width || 0))[0];
  return {
    videoId,
    url: String(best.url),
    mimeType: String(best.mimeType || 'audio/mp4').split(';')[0],
    itag: Number(best.itag || 0) || undefined,
    bitrate: Number(best.averageBitrate || best.bitrate || 0),
    contentLength: Number(best.contentLength || 0),
    durationSeconds: Math.round(Number(details.lengthSeconds || 0))
      || Math.round(Number(best.approxDurationMs || 0) / 1000),
    title: typeof details.title === 'string' ? details.title : undefined,
    author: typeof details.author === 'string' ? details.author : undefined,
    thumbnailUrl: thumbnail?.url,
    clientUsed,
    expiresAt: expiryFromUrl(String(best.url), Number(data?.streamingData?.expiresInSeconds || 21540)),
  };
}

async function resolveViaPiped(videoId: string, signal?: AbortSignal): Promise<ResolvedStream> {
  let lastError: Error | null = null;
  for (const base of PIPED_INSTANCES) {
    try {
      const result = await httpRequest<JsonLike>({
        url: `${base}/streams/${encodeURIComponent(videoId)}`,
        headers: { Accept: 'application/json' },
        timeoutMs: 12000,
        signal,
      });
      if (result.status < 200 || result.status >= 300) throw new Error(`HTTP ${result.status}`);
      const streams: JsonLike[] = result.data?.audioStreams ?? [];
      const usable = streams
        .filter((s) => typeof s.url === 'string' && s.url && String(s.mimeType || '').startsWith('audio/mp4'))
        .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0));
      if (!usable.length) throw new Error('no audio streams');
      const best = usable[0];
      return {
        videoId,
        url: String(best.url),
        mimeType: String(best.mimeType || 'audio/mp4').split(';')[0],
        itag: Number(best.itag || 0) || undefined,
        bitrate: Number(best.bitrate || 0),
        contentLength: Number(best.contentLength || 0),
        durationSeconds: Math.round(Number(result.data?.duration || 0)),
        title: typeof result.data?.title === 'string' ? result.data.title : undefined,
        author: typeof result.data?.uploader === 'string' ? result.data.uploader : undefined,
        thumbnailUrl: typeof result.data?.thumbnailUrl === 'string' ? result.data.thumbnailUrl : undefined,
        clientUsed: `piped:${base}`,
        expiresAt: expiryFromUrl(String(best.url), 21540),
      };
    } catch (error) {
      signal?.throwIfAborted();
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }
  throw new Error(`Piped fallback failed: ${lastError?.message || 'unavailable'}`);
}

async function resolveUncached(videoId: string, signal?: AbortSignal): Promise<ResolvedStream> {
  let lastError: Error | null = null;
  for (const profile of [VISIONOS, IOS] as const) {
    try {
      return pickFormat(await playerRequest(profile, videoId, signal), videoId, profile.name);
    } catch (error) {
      signal?.throwIfAborted();
      lastError = error instanceof Error ? error : new Error(String(error));
      // Bot-check: drop the persisted visitorData and retry this profile
      // once cold before falling through to the next context.
      if (/LOGIN_REQUIRED|confirm you|bot/i.test(lastError.message) && getVisitorData()) {
        clearVisitorData();
        try {
          return pickFormat(await playerRequest(profile, videoId, signal), videoId, profile.name);
        } catch (retryError) {
          signal?.throwIfAborted();
          lastError = retryError instanceof Error ? retryError : new Error(String(retryError));
        }
      }
    }
  }
  try {
    return await resolveViaPiped(videoId, signal);
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(`${lastError?.message || 'Could not resolve audio stream'} (${error instanceof Error ? error.message : error})`);
  }
}

/** Resolve a playable googlevideo m4a URL for a videoId (cached to expiry). */
export async function resolveStream(videoId: string, options?: { force?: boolean; signal?: AbortSignal }): Promise<ResolvedStream> {
  if (!/^[\w-]{11}$/.test(videoId)) throw new Error('Invalid YouTube video ID.');
  if (!options?.force) {
    const cached = cache.get(videoId);
    if (cached && cached.expiresAt > Date.now()) return cached;
    const pending = inFlight.get(videoId);
    if (pending) return pending;
  }
  const task = resolveUncached(videoId, options?.signal)
    .then((resolved) => {
      cache.set(videoId, resolved);
      while (cache.size > 100) cache.delete(cache.keys().next().value!);
      return resolved;
    })
    .finally(() => {
      if (inFlight.get(videoId) === task) inFlight.delete(videoId);
    });
  inFlight.set(videoId, task);
  return task;
}

export async function resolveStreamUrl(videoId: string, options?: { force?: boolean; signal?: AbortSignal }): Promise<string> {
  return (await resolveStream(videoId, options)).url;
}

export function invalidateResolvedStream(videoId: string): void {
  cache.delete(videoId);
}

/**
 * Synchronous cache peek for play hints: the resolved stream if one is
 * cached and unexpired, else null. Never triggers a resolve.
 */
export function peekResolvedStream(videoId: string): ResolvedStream | null {
  const cached = cache.get(videoId);
  return cached && cached.expiresAt > Date.now() ? cached : null;
}

/**
 * 403/410 policy: the cached URL is dead (IP-bound / expired). Invalidate
 * and re-resolve once; the caller resumes playback at its saved position.
 * Returns the fresh stream, or throws if re-resolution also fails.
 */
export async function handleStreamForbidden(videoId: string, signal?: AbortSignal): Promise<ResolvedStream> {
  invalidateResolvedStream(videoId);
  return resolveStream(videoId, { force: true, signal });
}
