import { httpRequest } from './transport.js';
import type { PodcastShow, Track } from '../../types/index.js';

/**
 * Direct-to-provider replacements for the server's thin proxies
 * (lyricsRoutes.ts, appleCatalog.ts) in the local-only build.
 * All endpoints are public and keyless.
 */

const fold = (s: string) => s.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** lrclib get+search raced with lyrics.ovh — ported from lyricsRoutes.ts. */
export async function fetchLyricsDirect(
  title: string, artist: string, album: string, duration: number,
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const query = new URLSearchParams({ track_name: title, artist_name: artist });
    if (album) query.set('album_name', album);
    if (duration > 0 && duration < 3600) query.set('duration', String(Math.round(duration)));
    let failures = 0;
    let instrumental = false;
    const primarySignal = AbortSignal.any([controller.signal, AbortSignal.timeout(2500)]);
    const fallback = (async (): Promise<string | null> => {
      try {
        const r = await httpRequest<any>({
          url: 'https://api.lyrics.ovh/v1/' + encodeURIComponent(artist) + '/' + encodeURIComponent(title),
          signal: controller.signal, timeoutMs: 7000,
        });
        if (r.status === 404) return null;
        if (r.status < 200 || r.status >= 300) throw new Error('Fallback unavailable');
        return typeof r.data?.lyrics === 'string' && r.data.lyrics.trim() ? r.data.lyrics.trim() : null;
      } catch { failures++; return null; }
    })();
    const read = async (url: string, search = false): Promise<string | null> => {
      try {
        const r = await httpRequest<any>({
          url, signal: primarySignal, timeoutMs: 2500,
          headers: { 'User-Agent': 'Sonora/1.0 (personal music player)' },
        });
        if (r.status === 404) return null;
        if (r.status < 200 || r.status >= 300) throw new Error('Lyrics provider unavailable');
        let value = r.data;
        if (search) {
          value = (Array.isArray(value) ? value : [])
            .filter((row: any) => fold(row.trackName || '') === fold(title)
              && fold(row.artistName || '') === fold(artist)
              && (!duration || Math.abs(row.duration - duration) < 8))
            .sort((a: any, b: any) => Number(!!b.syncedLyrics) - Number(!!a.syncedLyrics))[0];
        }
        if (value?.instrumental) { instrumental = true; return null; }
        const text = value?.syncedLyrics || value?.plainLyrics;
        return typeof text === 'string' && text.trim() ? text : null;
      } catch { failures++; return null; }
    };
    const requests = [
      read('https://lrclib.net/api/get?' + query),
      read('https://lrclib.net/api/search?' + new URLSearchParams({ track_name: title, artist_name: artist }), true),
    ];
    const primary = await new Promise<string | null>((resolve) => {
      let remaining = requests.length;
      for (const request of requests) {
        void request.then((value) => { if (value) resolve(value); else if (!--remaining) resolve(null); });
      }
    });
    const result = primary || (instrumental ? null : await fallback);
    if (!result && failures && !instrumental) throw new Error('Lyrics provider unavailable');
    return result;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

// --- iTunes catalog (podcasts + genres), ported from appleCatalog.ts ---

const clean = (value: unknown, max = 180) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const https = (value: unknown) => (typeof value === 'string' && /^https:\/\//i.test(value) ? value : undefined);
const numericId = (value: unknown) => (/^\d{1,16}$/.test(String(value ?? '')) ? String(value) : '');
const normalize = (value: unknown) => clean(value).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

async function itunesCatalog(
  endpoint: 'search' | 'lookup', params: Record<string, string>, signal?: AbortSignal,
): Promise<any[]> {
  const result = await httpRequest<any>({
    url: 'https://itunes.apple.com/' + endpoint + '?' + new URLSearchParams(params),
    headers: { Accept: 'application/json' },
    timeoutMs: 8000,
    signal,
  });
  if (result.status < 200 || result.status >= 300) throw new Error('Apple catalog returned ' + result.status);
  if (!Array.isArray(result.data?.results)) throw new Error('Apple catalog returned an invalid response');
  return result.data.results;
}

export async function findGenreDirect(title: string, artist: string): Promise<string | null> {
  const rows = await itunesCatalog('search', { term: title + ' ' + artist, media: 'music', entity: 'song', limit: '15' },
    AbortSignal.timeout(12_000));
  const match = rows.find((row) => row.kind === 'song' && normalize(row.trackName) === normalize(title)
    && normalize(row.artistName) === normalize(artist) && clean(row.primaryGenreName));
  return clean(match?.primaryGenreName, 70) || null;
}

function podcastShow(row: any): PodcastShow | undefined {
  const id = numericId(row.collectionId || row.trackId);
  const title = clean(row.collectionName || row.trackName);
  if (!id || !title) return undefined;
  return {
    id, title, publisher: clean(row.artistName),
    artworkUrl: https(row.artworkUrl600 || row.artworkUrl100),
    url: https(row.collectionViewUrl || row.trackViewUrl),
  } as PodcastShow;
}

export async function searchPodcastsDirect(query: string, signal?: AbortSignal): Promise<PodcastShow[]> {
  const rows = await itunesCatalog('search', { term: query, media: 'podcast', entity: 'podcast', limit: '24' }, signal);
  return rows.flatMap((row) => podcastShow(row) ?? []);
}

export async function fetchPodcastEpisodesDirect(showId: string, signal?: AbortSignal): Promise<Track[]> {
  const rows = await itunesCatalog('lookup', { id: showId, media: 'podcast', entity: 'podcastEpisode', limit: '50' }, signal);
  const details = podcastShow(rows.find((row) => row.kind === 'podcast') ?? {});
  if (!details || details.id !== showId) throw new Error('Podcast unavailable.');
  return rows.flatMap((row) => {
    const episodeId = numericId(row.trackId);
    const mediaUrl = https(row.episodeUrl);
    const title = clean(row.trackName);
    if (row.kind !== 'podcast-episode' || !episodeId || !title || !mediaUrl
      || row.episodeContentType === 'video') return [];
    return [{
      id: 'podcast:' + episodeId, title, artist: details.title, album: details.title,
      duration: Math.max(0, Number(row.trackTimeMillis) || 0) / 1000,
      artworkUrl: https(row.artworkUrl160) || details.artworkUrl, source: 'podcast', mediaUrl,
      cloudKey: 'podcast:' + episodeId, podcastShowId: showId,
      releasedAt: typeof row.releaseDate === 'string' ? row.releaseDate : undefined,
    } as Track];
  });
}
