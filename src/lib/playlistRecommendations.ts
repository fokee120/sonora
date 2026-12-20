import type { Playlist, Track } from '../types/index.js';
import { cachedSearchYoutubeMusic, searchYoutubeMusic } from './ytmusic/youtubeMusic.js';

export function playlistArtistSeeds(playlist: Playlist, tracks: Track[]) {
  const ids = new Set(playlist.trackIds);
  return [...new Set(tracks.filter(track => ids.has(track.id)).map(track => track.artist.trim()).filter(Boolean))].slice(0, 3);
}

export async function findPlaylistSuggestions(playlist: Playlist, tracks: Track[], options: {
  artists: string[]; online: boolean; refresh?: number; signal: AbortSignal;
}) {
  const { artists, online, refresh = 0, signal } = options;
  const ids = new Set(playlist.trackIds);
  const found = new Map<string, Track>();
  for (const track of tracks) if (!ids.has(track.id) && artists.includes(track.artist.trim())) found.set(track.id, track);
  let partial = false;
  if (online) for (const artist of artists) {
    signal.throwIfAborted();
    try {
      const search = refresh ? searchYoutubeMusic : cachedSearchYoutubeMusic;
      const results = await search(artist, 'songs', signal);
      for (const track of results) if (!ids.has(track.id)) found.set(track.id, track);
    } catch {
      signal.throwIfAborted();
      partial = true;
    }
  }
  const items = [...found.values()];
  const shift = items.length ? (refresh * (items.length > 15 ? 15 : 1)) % items.length : 0;
  return { items: [...items.slice(shift), ...items.slice(0, shift)].slice(0, 15), partial };
}
