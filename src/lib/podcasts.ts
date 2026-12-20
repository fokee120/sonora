import { useEffect, useState } from 'react';
import type { PodcastShow, Track } from '../types/index.js';
import { getDB } from './db.js';
import { LOCAL_ONLY } from './localOnly.js';

const followedKey = 'podcasts:followed';
const followedChanged = 'sonora:podcasts-followed';

export function useFollowedPodcasts() {
  const [shows, setShows] = useState<PodcastShow[]>([]);
  useEffect(() => {
    let active = true;
    const refresh = async () => {
      const saved = await (await getDB()).get('settings', followedKey);
      if (active) setShows(saved?.value ?? []);
    };
    const load = () => { void refresh().catch(() => {}); };
    load();
    window.addEventListener(followedChanged, load);
    return () => { active = false; window.removeEventListener(followedChanged, load); };
  }, []);
  return shows;
}

export async function setPodcastFollowed(show: PodcastShow, followed: boolean) {
  const db = await getDB();
  const transaction = db.transaction('settings', 'readwrite');
  const saved = await transaction.store.get(followedKey);
  const remaining = ((saved?.value ?? []) as PodcastShow[]).filter(item => item.id !== show.id);
  await transaction.store.put({ key: followedKey, value: followed ? [show, ...remaining] : remaining, updatedAt: Date.now() });
  await transaction.done;
  window.dispatchEvent(new Event(followedChanged));
}

async function requestPodcast<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch('/api/podcasts/' + path, { signal });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || 'Podcasts could not be loaded.');
  return data;
}

export async function fetchPodcastEpisodes(showId: string, signal?: AbortSignal): Promise<Track[]> {
  if (LOCAL_ONLY) {
    const { fetchPodcastEpisodesDirect } = await import('./innertube/providers.js');
    return fetchPodcastEpisodesDirect(showId, signal);
  }
  const data = await requestPodcast<{ episodes: Track[] }>(encodeURIComponent(showId), signal);
  return data.episodes.map(episode => ({ ...episode, podcastShowId: showId }));
}

export async function searchPodcasts(query: string, signal?: AbortSignal): Promise<PodcastShow[]> {
  if (LOCAL_ONLY) {
    const { searchPodcastsDirect } = await import('./innertube/providers.js');
    return searchPodcastsDirect(query, signal);
  }
  return (await requestPodcast<{ shows: PodcastShow[] }>('search?' + new URLSearchParams({ q: query }), signal)).shows;
}

export function podcastArtwork(show: PodcastShow) {
  return { id: 'podcast-show:' + show.id, artworkUrl: show.artworkUrl };
}
