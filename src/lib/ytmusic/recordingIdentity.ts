import type { Track } from '../../types/index.js';
import { isYoutubeTrack, youtubeVideoId } from './youtubeMusic.js';

export const foldMusicName = (text: string) => text.normalize('NFKD')
  .replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

function recordingName(track: Track) {
  const title = foldMusicName(track.title);
  const artist = foldMusicName(track.artist);
  return title && artist && artist !== 'unknownartist' ? title + ':' + artist : '';
}

export function recordingVideoId(track: Track) {
  return isYoutubeTrack(track) ? youtubeVideoId(track) : '';
}

function sameRelease(a: Track, b: Track) {
  if (a.albumId && a.albumId === b.albumId) return true;
  const release = foldMusicName(a.album);
  return !!release && !['youtube', 'youtubemusic', 'youtubevideo', 'unknownalbum'].includes(release)
    && release === foldMusicName(b.album);
}

export function indexSavedRecordings(tracks: Track[]) {
  const byName = new Map<string, Track[]>();
  const byVideo = new Map<string, Track[]>();
  const append = (index: Map<string, Track[]>, key: string, track: Track) => {
    if (!key) return;
    const matches = index.get(key);
    if (matches) matches.push(track);
    else index.set(key, [track]);
  };
  for (const track of tracks) {
    if (track.source === 'podcast') continue;
    append(byName, recordingName(track), track);
    append(byVideo, recordingVideoId(track), track);
  }

  return (albumTrack: Track): readonly string[] => {
    const aliases = new Set<string>();
    for (const saved of byVideo.get(recordingVideoId(albumTrack)) ?? []) aliases.add(saved.id);
    for (const saved of byName.get(recordingName(albumTrack)) ?? []) {
      if (saved.id === albumTrack.id) continue;
      const durationKnown = albumTrack.duration > 0 && saved.duration > 0;
      // Cross-release matches need corroboration. Missing metadata is common
      // on older tracks, so use the release when a duration can't be compared.
      const matches = durationKnown
        ? Math.abs(albumTrack.duration - saved.duration) <= (sameRelease(saved, albumTrack) ? 5 : 3)
        : sameRelease(saved, albumTrack);
      if (matches) aliases.add(saved.id);
    }
    aliases.delete(albumTrack.id);
    return [...aliases];
  };
}

