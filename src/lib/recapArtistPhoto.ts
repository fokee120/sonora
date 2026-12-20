import type { Track } from '../types/index.js';
import { getCatalogPage, resolveArtist } from './ytmusic/catalog.js';

export async function recapArtistPhoto(track: Pick<Track, 'artistId' | 'artist'>, signal: AbortSignal) {
  const id = track.artistId || await resolveArtist(track.artist, signal);
  const page = await getCatalogPage(id, signal);
  return page.artworkUrl ? { id, url: page.artworkUrl } : null;
}
