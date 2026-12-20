import type { Playlist } from '../types/index.js';

export const LIKED_PLAYLIST_ID = 'liked-songs';

export function likedSongsPlaylist(favorites: Set<string>): Playlist {
  return {
    id: LIKED_PLAYLIST_ID,
    title: 'Liked Songs',
    trackIds: [...favorites],
    createdAt: 0,
    updatedAt: 0,
  };
}
