import { randomInt } from 'node:crypto';
import type { ListeningPost } from '../../lib/listeningFeed.js';
import type { Track } from '../../types/index.js';

export const feedWindow = 7 * 86400000;

export function feedTrack(value: Partial<Track> | undefined): Track | undefined {
  if (!value || typeof value.id !== 'string' || typeof value.title !== 'string' || !value.title.trim()) return;
  const youtube = /^ytm:([\w-]{11})$/.exec(value.id);
  return {
    id: value.id,
    title: value.title.slice(0, 300),
    artist: typeof value.artist === 'string' ? value.artist.slice(0, 300) : '',
    album: typeof value.album === 'string' ? value.album.slice(0, 300) : '',
    duration: Number.isFinite(value.duration) ? Math.max(0, value.duration!) : 0,
    artworkUrl: typeof value.artworkUrl === 'string' && /^https:\/\//i.test(value.artworkUrl) ? value.artworkUrl.slice(0, 2000) : undefined,
    cloudKey: youtube ? 'ytmusic://' + youtube[1] : '',
    source: youtube ? 'ytmusic' : undefined,
    sourceId: youtube?.[1],
  };
}

// Shuffle listeners each round while keeping each listener's newest plays first.
export function mixListeningPosts(groups: ListeningPost[][], max = 60) {
  const result: ListeningPost[] = [];
  for (let depth = 0; result.length < max; depth++) {
    const round = groups.flatMap(group => group[depth] ? [group[depth]] : []);
    if (!round.length) break;
    for (let i = round.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [round[i], round[j]] = [round[j], round[i]];
    }
    if (result.at(-1)?.author.id === round[0].author.id && round.length > 1) {
      [round[0], round[1]] = [round[1], round[0]];
    }
    result.push(...round.slice(0, max - result.length));
  }
  return result;
}
