/**
 * Client-side YouTube Music helpers.
 *
 * Converts server search results into app-native Track objects
 * (ids shaped `ytm:<videoId>`) so the existing player, queue,
 * favorites, playlists and OfflineManager work unchanged.
 */

import { Track } from '../../types/index.js';
import { LOCAL_ONLY } from '../localOnly.js';

export type YtmFilter = 'songs' | 'videos' | 'albums' | 'artists';

export interface YtmSongDto {
  artistId?: string;
  albumId?: string;
  videoId: string;
  title: string;
  artist: string;
  album?: string;
  durationSeconds: number;
  durationText?: string;
  thumbnailUrl?: string;
  isVideo?: boolean;
}

export function isYoutubeTrack(track: Track): boolean {
  return (
    track.source === 'ytmusic' ||
    (track.id || '').startsWith('ytm:') ||
    (track.cloudKey || '').startsWith('ytmusic://')
  );
}

export function youtubeVideoId(track: Track): string {
  if (track.sourceId) return track.sourceId;
  if ((track.id || '').startsWith('ytm:')) return track.id.slice(4);
  if ((track.cloudKey || '').startsWith('ytmusic://')) {
    return track.cloudKey.slice('ytmusic://'.length);
  }
  return '';
}

/** Convert a YT Music catalog entry into a first-class Track. */
export function ytmSongToTrack(song: YtmSongDto): Track {
  return {
    id: `ytm:${song.videoId}`,
    artistId: song.artistId,
    albumId: song.albumId,
    title: song.title || 'Unknown Title',
    artist: song.artist || 'Unknown Artist',
    album: song.album || (song.isVideo ? 'YouTube Video' : 'YouTube Music'),
    duration: song.durationSeconds || 0,
    artworkUrl: song.thumbnailUrl,
    cloudKey: `ytmusic://${song.videoId}`,
    format: 'mp3',
    source: 'ytmusic',
    sourceId: song.videoId,
  };
}

export async function searchYoutubeMusic(
  query: string,
  filter: YtmFilter = 'songs',
  signal?: AbortSignal
): Promise<Track[]> {
  if (LOCAL_ONLY) {
    const { youtubeMusicClient } = await import('../innertube/client.js');
    const result = await youtubeMusicClient.search(query, filter, signal);
    return result.songs.map(ytmSongToTrack);
  }
  const params = new URLSearchParams({ q: query, filter });
  const res = await fetch(`/api/ytmusic/search?${params.toString()}`, { signal });

  if (!res.ok) {
    let detail = '';
    try {
      const data = await res.json();
      detail = data?.details || data?.error || '';
    } catch {
      // non-JSON error body
    }
    throw new Error(detail || `YouTube Music search failed (${res.status})`);
  }

  const data = (await res.json()) as { songs?: YtmSongDto[] };
  return (data.songs || []).map(ytmSongToTrack);
}

export async function fetchYoutubeTrack(videoId: string, signal?: AbortSignal): Promise<Track> {
  if (!/^[\w-]{11}$/.test(videoId)) throw new Error('Invalid YouTube video ID.');
  if (LOCAL_ONLY) {
    const { youtubeMusicClient } = await import('../innertube/client.js');
    return ytmSongToTrack(await youtubeMusicClient.getTrack(videoId, signal));
  }
  const res = await fetch(`/api/ytmusic/track/${encodeURIComponent(videoId)}`, { signal });
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw new Error(data?.details || data?.error || `Could not read YouTube track (${res.status})`);
  }
  return ytmSongToTrack((await res.json()) as YtmSongDto);
}

const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const SEARCH_CACHE_MAX = 30;
const searchCache = new Map<string, { expiresAt: number; tracks: Track[] }>();
type PendingSearch = {
  controller: AbortController;
  result: Promise<Track[]>;
  subscribers: number;
};
const inFlightSearches = new Map<string, PendingSearch>();

function searchKey(query: string, filter: YtmFilter): string {
  return `${filter}:${query.trim().toLowerCase()}`;
}

export async function cachedSearchYoutubeMusic(
  query: string,
  filter: YtmFilter = 'songs',
  signal?: AbortSignal
): Promise<Track[]> {
  signal?.throwIfAborted();
  const key = searchKey(query, filter);
  const cached = searchCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.tracks;

  let search = inFlightSearches.get(key);
  if (!search) {
    const controller = new AbortController();
    const result = searchYoutubeMusic(query, filter, controller.signal)
      .then(tracks => {
        controller.signal.throwIfAborted();
        searchCache.set(key, { expiresAt: Date.now() + SEARCH_CACHE_TTL_MS, tracks });
        if (searchCache.size > SEARCH_CACHE_MAX) searchCache.delete(searchCache.keys().next().value!);
        return tracks;
      })
      .finally(() => {
        if (inFlightSearches.get(key)?.controller === controller) inFlightSearches.delete(key);
      });
    search = { controller, result, subscribers: 0 };
    inFlightSearches.set(key, search);
  }

  const pending = search;
  pending.subscribers++;
  if (!signal) return pending.result;

  return new Promise((resolve, reject) => {
    const release = () => {
      signal.removeEventListener('abort', cancel);
      pending.subscribers--;
    };
    const cancel = () => {
      release();
      if (!pending.subscribers && inFlightSearches.get(key) === pending) {
        inFlightSearches.delete(key);
        pending.controller.abort();
      }
      reject(signal.reason);
    };
    signal.addEventListener('abort', cancel, { once: true });
    pending.result.then(
      tracks => { if (!signal.aborted) { release(); resolve(tracks); } },
      error => { if (!signal.aborted) { release(); reject(error); } },
    );
    if (signal.aborted) cancel();
  });
}

export interface YtmStatus {
  bridge?: { mode: string; description?: string };
  searchAvailable: boolean;
  audioBackend: {
    configured: boolean;
    hasApiKey: boolean;
    url: string | null;
  };
}

export async function fetchYoutubeMusicStatus(signal?: AbortSignal): Promise<YtmStatus | null> {
  if (LOCAL_ONLY) return null; // No server to report status; card is hidden.
  try {
    const res = await fetch('/api/ytmusic/status', { signal });
    if (!res.ok) return null;
    return (await res.json()) as YtmStatus;
  } catch {
    return null;
  }
}

async function audioBackendRequest(path: string): Promise<any> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
  } catch {
    throw new Error('Could not connect to Sonora. Check your connection and try again.');
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = data?.details || data?.error;
    throw new Error(typeof detail === 'string' ? detail :
      'Sonora audio backend API returned HTTP ' + response.status + '. Check the deployment API routes and function logs.');
  }
  if (!data) throw new Error('Sonora returned a page instead of audio backend JSON. Check the deployment API routes.');
  return data;
}

export interface DownloaderTestResult {
  ok: boolean;
  message: string;
}

export async function testAudioBackend(): Promise<DownloaderTestResult> {
  if (LOCAL_ONLY) throw new Error('No audio backend in the local-only app.');
  const data = await audioBackendRequest('/api/ytmusic/audio-backend-test');
  if (typeof data.ok !== 'boolean' || typeof data.message !== 'string') {
    throw new Error('Sonora returned an invalid audio backend test response.');
  }
  return data;
}

export async function fetchYoutubeRadio(videoId:string,signal?:AbortSignal):Promise<Track[]> {
 if(!/^[\w-]{11}$/.test(videoId))return [];
 if(LOCAL_ONLY){const {youtubeMusicClient}=await import('../innertube/client.js');return (await youtubeMusicClient.radio(videoId,signal)).map(ytmSongToTrack);}
 const response=await fetch('/api/ytmusic/radio/'+encodeURIComponent(videoId),{signal});
 if(!response.ok)throw new Error('YouTube Music radio is unavailable');
 const data=await response.json();return (Array.isArray(data.songs)?data.songs:[]).map(ytmSongToTrack);
}

/** Plain YouTube video search (server scrape, or client-side in local-only). */
export async function searchYoutubeVideos(query: string, signal?: AbortSignal): Promise<Track[]> {
  if (LOCAL_ONLY) {
    const { searchYoutubeVideos: search } = await import('../innertube/youtubeSearch.js');
    return (await search(query, signal)).map(ytmSongToTrack);
  }
  const response = await fetch('/api/youtube/search?q=' + encodeURIComponent(query), { signal });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error || 'YouTube search failed.');
  return (data.songs || []).map(ytmSongToTrack);
}
