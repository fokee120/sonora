import { shareSonora } from '../components/spotify/SpotifyCollection.js';
import { highQualityArtwork } from './artwork.js';
import { getConnectionState } from './serverConnection.js';
import { createUuid } from './uuid.js';
import { isYoutubeTrack, youtubeVideoId } from './ytmusic/youtubeMusic.js';
import type { Track } from '../types/index.js';
import { LOCAL_ONLY } from './localOnly.js';

export function shareSong(track: Track) {
  const title = track.title + ' · ' + track.artist;
  const id = youtubeVideoId(track);
  if (!isYoutubeTrack(track) || !/^[\w-]{11}$/.test(id)) return shareSonora(title);
  if (LOCAL_ONLY) return shareSonora(title, 'https://music.youtube.com/watch?v=' + id);
  const token = createUuid();
  const link = new URL('/share/song/' + id, getConnectionState().publicSongShareOrigin || location.origin);
  link.searchParams.set('title', track.title.slice(0, 150));
  link.searchParams.set('artist', track.artist.slice(0, 150));
  const art = track.artworkUrl && highQualityArtwork(track.artworkUrl);
  if (art && art.length <= 512 && /^https:\/\/(?:lh\d+\.googleusercontent\.com|yt3\.ggpht\.com|yt3\.googleusercontent\.com)\//.test(art)) {
    link.searchParams.set('art', art);
  }
  link.searchParams.set('preview', token);

  // Start preparation without losing the user gesture needed for the native share sheet.
  void fetch('/api/share/song/' + id + '/preview/' + token, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', keepalive: true,
  }).catch(() => {});
  return shareSonora(title, link.href);
}
