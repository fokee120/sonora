import type { Album, Artist, Track } from '../types/index.js';
import type { AccountPreferences } from './accounts.js';
import { dbService } from './db.js';
import { buildTaste, type TasteSignal } from './taste.js';
import { getCatalogPage, pageTracks, resolveArtist, type CatalogAlbum, type CatalogPage } from './ytmusic/catalog.js';
import { foldMusicName, recordingVideoId } from './ytmusic/recordingIdentity.js';

export const followingArtists = (artists: Artist[]) => artists.filter(artist => !!artist.followedAt)
  .sort((a, b) => b.followedAt! - a.followedAt! || a.name.localeCompare(b.name));

export function findFollowingArtist(artists: Artist[], id: string, name: string) {
  const followed = followingArtists(artists);
  return followed.find(artist => artist.id === id) ?? followed.find(artist =>
    (id.startsWith('name:') || artist.id.startsWith('name:')) && foldMusicName(artist.name) === foldMusicName(name));
}

export function discoveryDay(date = new Date()) {
  return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000);
}

type ArtistPick<T> = { artistId: string; item: T };
export type ArtistMix = {
  day: number;
  following: string;
  albums: ArtistPick<CatalogAlbum>[];
  songs: ArtistPick<Track>[];
};

type DiscoveryInput = {
  day: number;
  following: Artist[];
  tracks: Track[];
  albums: Album[];
  history: { trackId: string; playedAt: number; track?: Track }[];
  favorites: ReadonlySet<string>;
  preferences: AccountPreferences | null;
};

const songKey = (track: Track) => foldMusicName(track.artist) + ':' + foldMusicName(track.title);
const releaseKey = (artist: string, title: string) => foldMusicName(artist) + ':' + foldMusicName(title);
export const followingSignature = (artists: Artist[]) => JSON.stringify(artists.map(artist => artist.id).sort());

function rotationScore(day: number, key: string) {
  let hash = 0x811c9dc5;
  for (const ch of key + '/' + day) hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193);
  return ((hash ^ hash >>> 16) >>> 0) / 0x100000000;
}

function roundRobin<T>(lists: T[][], limit: number, identity: (item: T) => string): T[] {
  const items: T[] = [];
  const seen = new Set<string>();
  const depth = Math.max(0, ...lists.map(list => list.length));
  for (let i = 0; i < depth && items.length < limit; i++) {
    for (const list of lists) {
      const item = list[i];
      if (!item || seen.has(identity(item))) continue;
      seen.add(identity(item));
      items.push(item);
      if (items.length === limit) break;
    }
  }
  return items;
}

async function artistCatalog(artist: Artist, signal: AbortSignal) {
  const id = artist.id.startsWith('catalog:') ? artist.id.slice(8) : await resolveArtist(artist.name, signal);
  const page = await getCatalogPage(id, signal);
  return page.kind === 'artist' ? page : undefined;
}

export async function buildArtistMix(input: DiscoveryInput, signal: AbortSignal, online: boolean): Promise<ArtistMix> {
  const { day, following, tracks, history, favorites, preferences } = input;
  const trackById = new Map(tracks.map(track => [track.id, track]));
  const heard = new Set<string>();
  const heardVideos = new Set<string>();
  const heardAlbums = new Set<string>();
  const signals: TasteSignal[] = [];
  for (const play of history) {
    const track = trackById.get(play.trackId) ?? play.track;
    if (!track || track.source === 'podcast') continue;
    heard.add(songKey(track));
    const video = recordingVideoId(track);
    if (video) heardVideos.add(video);
    if (track.album) heardAlbums.add(releaseKey(track.albumArtist || track.artist, track.album));
    signals.push({ artist: track.artist, genre: track.genre, source: 'play', playedAt: play.playedAt });
  }
  const liked = new Set<string>();
  for (const id of favorites) {
    const track = trackById.get(id);
    if (!track) continue;
    liked.add(songKey(track));
    signals.push({ artist: track.artist, genre: track.genre, source: 'favorite' });
  }
  const taste = buildTaste(signals, preferences);
  const savedAlbums = new Set(input.albums.map(album => releaseKey(album.artist, album.title)));
  const artistScore = (artist: Artist) => Math.log1p(taste.artistScores[artist.name] ?? 0) * .31
    + rotationScore(day, artist.id) * 1.7;
  const rankedArtists = [...following].sort((a, b) => artistScore(b) - artistScore(a)).slice(0, 6);
  const catalogResults = online
    ? await Promise.allSettled(rankedArtists.map(artist => artistCatalog(artist, signal)))
    : [];
  signal.throwIfAborted();
  const pages = rankedArtists.map((artist, index) => {
    const result = catalogResults[index];
    return { artist, page: result?.status === 'fulfilled' ? result.value : undefined };
  });
  if (online && pages.length && pages.every(({page}) => !page)) throw new Error('Artist discovery is temporarily unavailable.');

  const titles = pages.map(({ artist, page }) => ({
    artist, page,
    albums: [...page?.albums ?? []].filter(album => !savedAlbums.has(releaseKey(album.artist || artist.name, album.title)))
      .sort((a, b) => {
        const score = (album: CatalogAlbum) => (heardAlbums.has(releaseKey(album.artist || artist.name, album.title)) ? 0 : 1)
          + rotationScore(day, album.browseId);
        return score(b) - score(a);
      }),
  }));

  // Try a small rotating set of releases for tracks that don't appear in an artist's popular songs.
  const deepCuts = new Map<string, CatalogPage>();
  if (online) {
    await Promise.all(titles.filter(item => item.albums.length).slice(0, 3).map(async ({ artist, albums }) => {
      try {
        const release = await getCatalogPage(albums[0].browseId, signal);
        if (release.kind === 'album') deepCuts.set(artist.id, release);
      } catch { /* The artist's popular tracks and local songs are still available. */ }
    }));
  }
  signal.throwIfAborted();

  const songLists = titles.map(({ artist, page }) => {
    const artistId = page?.browseId ?? (artist.id.startsWith('catalog:') ? artist.id.slice(8) : undefined);
    const artistName = foldMusicName(artist.name);
    const belongs = (track: Track) => track.source !== 'podcast'
      && (artistId && track.artistId ? track.artistId === artistId : foldMusicName(track.artist) === artistName);
    const release = deepCuts.get(artist.id);
    const candidates = [...page ? pageTracks(page) : [], ...release ? pageTracks(release) : [], ...tracks].filter(belongs);
    const seen = new Set<string>();
    const scored = candidates.flatMap(track => {
      const identity = songKey(track);
      if (seen.has(identity) || preferences?.instrumentalOnly && !/\binstrumental\b/i.test([track.title, track.genre, track.album].join(' '))) return [];
      seen.add(identity);
      const fresh = !heard.has(identity) && !heardVideos.has(recordingVideoId(track));
      const genre = Math.log1p(track.genre ? taste.genreScores[track.genre] ?? 0 : 0);
      const description = [track.title, track.genre, track.album].join(' ').toLowerCase();
      const vibe = preferences?.vibes.some(value => value.trim() && description.includes(value.toLowerCase())) ? .4 : 0;
      const discoveryWeight = preferences?.discovery === 'adventurous' ? 3 : preferences?.discovery === 'safe' ? 1.2 : 2.2;
      return [{ track, score: (fresh ? discoveryWeight : 0) + (liked.has(identity) ? .55 : 0)
        + genre * .25 + vibe + rotationScore(day, identity) }];
    });
    return scored.sort((a, b) => b.score - a.score).map(({track}) => ({ artistId: artist.id, item: track }));
  });

  return {
    day, following: followingSignature(following),
    albums: roundRobin(titles.map(({artist,albums}) => albums.map(album => ({
      artistId: artist.id, item: {...album, artist: album.artist || artist.name},
    }))), 12, pick => releaseKey(pick.item.artist, pick.item.title)),
    songs: roundRobin(songLists, 12, pick => songKey(pick.item)),
  };
}

export function readArtistMix(account: string) {
  return dbService.getSetting<ArtistMix | null>('sonora:artist-mix:v1:' + account, null);
}

export function saveArtistMix(account: string, mix: ArtistMix) {
  return dbService.setSetting('sonora:artist-mix:v1:' + account, mix);
}

