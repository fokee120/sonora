import { dbService, getDB } from '../db.js';
import { ytmSongToTrack, type YtmSongDto } from './youtubeMusic.js';
import type { Track, ViewRoute, Album } from '../../types/index.js';
import { foldMusicName as fold } from './recordingIdentity.js';
import { LOCAL_ONLY } from '../localOnly.js';
export type CatalogArtist={browseId:string;name:string;artworkUrl?:string};
export type CatalogAlbum={browseId:string;title:string;artist:string;artistId?:string;artworkUrl?:string;year?:number;kind?:string};
export type CatalogPage={browseId:string;kind:'artist'|'album';title:string;artist:string;artistId?:string;year?:number;description?:string;artworkUrl?:string;songs:YtmSongDto[];albums:CatalogAlbum[];continuation?:string;offline?:boolean};
export const artistRoute=(track:Pick<Track,'artist'|'artistId'>):ViewRoute=>({type:'artist',id:track.artistId?'catalog:'+track.artistId:'name:'+encodeURIComponent(track.artist),name:track.artist});
export const albumRoute = (track: Pick<Track, 'album' | 'albumArtist' | 'artist' | 'artistId' | 'albumId' | 'artworkUrl'>): ViewRoute => {
  const artist = track.albumArtist || track.artist;
  return {
    type: 'album',
    id: track.albumId ? 'catalog:' + track.albumId : 'name:' + encodeURIComponent(JSON.stringify({ title: track.album, artist })),
    title: track.album,
    artist,
    artistId: track.artistId,
    sourceArtworkUrl: track.artworkUrl,
  };
};
export async function searchCatalog(query:string,filter:'artists'|'albums',signal?:AbortSignal):Promise<{artists:CatalogArtist[];albums:CatalogAlbum[]}>{
 if(LOCAL_ONLY){const {youtubeMusicClient}=await import('../innertube/client.js');const result=await youtubeMusicClient.search(query,filter,signal);return {artists:result.artists??[],albums:result.albums??[]};}
 const r=await fetch('/api/ytmusic/search?'+new URLSearchParams({q:query,filter}),{signal});
 const data=await r.json().catch(()=>null);if(!r.ok||!data)throw Error(data?.details||data?.error||'Couldn’t search the catalog. Try again.');
 return {artists:Array.isArray(data.artists)?data.artists:[],albums:Array.isArray(data.albums)?data.albums:[]};
}
const CATALOG_FRESH_MS = 5 * 60_000;
const CATALOG_ID_FRESH_MS = 24 * 60 * 60_000;
const MAX_RECENT_ENTRIES = 64;
type StoredCatalogPage = CatalogPage & { cachedAt?: number };
type ResolvedCatalogId = { id: string; cachedAt: number };
const recentPages = new Map<string, StoredCatalogPage>();
const resolvedIds = new Map<string, ResolvedCatalogId>();

const artistKey = (name: string) => 'catalog:artist-name:' + fold(name);
const albumKey = (title: string, artist: string) => 'catalog:album-name:' + fold(artist) + ':' + fold(title);
const pageKey = (id: string, continuation?: string) => 'catalog:page:' + id + ':' + (continuation || '');
const isFresh = (page: StoredCatalogPage) => Date.now() - (page.cachedAt ?? 0) < CATALOG_FRESH_MS;

function isMissingAlbumTracks(id: string, continuation: string | undefined, page: CatalogPage) {
  return id.startsWith('MPRE') && !continuation && !page.continuation && !page.songs.length;
}

function remember<K, V>(cache: Map<K, V>, key: K, value: V) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > MAX_RECENT_ENTRIES) cache.delete(cache.keys().next().value!);
}

function isFreshCatalogId(entry: ResolvedCatalogId) {
  const age = Date.now() - entry.cachedAt;
  return age >= 0 && age < CATALOG_ID_FRESH_MS;
}

async function readCatalogId(key: string): Promise<ResolvedCatalogId | undefined> {
  // Settings already record when the string ID was written, including older entries.
  const entry = await getDB().then(db => db.get('settings', key)).catch(() => undefined);
  if (typeof entry?.value === 'string' && entry.value) return { id: entry.value, cachedAt: entry.updatedAt };
}

async function findCatalogId(key: string, lookup: () => Promise<string>, signal?: AbortSignal, refresh = false) {
  signal?.throwIfAborted();
  const cached = resolvedIds.get(key) ?? await readCatalogId(key);
  signal?.throwIfAborted();
  if (cached) {
    remember(resolvedIds, key, cached);
    if (!navigator.onLine || (!refresh && isFreshCatalogId(cached))) return cached.id;
  }
  try {
    const id = await lookup();
    signal?.throwIfAborted();
    remember(resolvedIds, key, { id, cachedAt: Date.now() });
    await dbService.setSetting(key, id).catch(() => {});
    signal?.throwIfAborted();
    return id;
  } catch (error) {
    if (signal?.aborted || !cached) throw error;
    return cached.id;
  }
}

export function resolveArtist(name: string, signal?: AbortSignal, refresh = false): Promise<string> {
  return findCatalogId(artistKey(name), async () => {
    const result = await searchCatalog(name, 'artists', signal);
    const artist = result.artists.find(item => fold(item.name) === fold(name));
    if (!artist) throw Error('No artist page found. Search for the artist by name.');
    return artist.browseId;
  }, signal, refresh);
}

export function resolveAlbum(title: string, artist: string, signal?: AbortSignal, refresh = false): Promise<string> {
  return findCatalogId(albumKey(title, artist), async () => {
    const result = await searchCatalog(title + ' ' + artist, 'albums', signal);
    const album = result.albums.find(item => fold(item.title) === fold(title) && (!item.artist || fold(item.artist) === fold(artist)));
    if (!album) throw Error('No album page found. Try searching for the album.');
    return album.browseId;
  }, signal, refresh);
}

type AlbumRelease = { title: string; artworkUrl?: string };

function albumArtworkIdentity(value?: string): { provider: string; image: string } | undefined {
  if (!value || value.startsWith('data:')) return;
  try {
    const url = new URL(value, 'https://sonora.invalid');
    if (url.hostname === 'i.ytimg.com' || url.hostname === 'img.youtube.com') return;
    if (/^(lh\d+|yt3)\.googleusercontent\.com$/.test(url.hostname) || url.hostname === 'yt3.ggpht.com') {
      return { provider: 'youtube-music', image: url.pathname.replace(/=[^/]+$/, '') };
    }
    return { provider: url.hostname, image: url.pathname + url.search };
  } catch { return; }
}

function coverAgreement(expected?: string, actual?: string): 'same' | 'different' | 'unknown' {
  const reference = albumArtworkIdentity(expected);
  const candidate = albumArtworkIdentity(actual);
  if (!reference || !candidate || reference.provider !== candidate.provider) return 'unknown';
  return reference.image === candidate.image ? 'same' : 'different';
}

export function matchesAlbumRelease(expected: AlbumRelease, actual: AlbumRelease) {
  return (!expected.title || fold(expected.title) === fold(actual.title))
    && coverAgreement(expected.artworkUrl, actual.artworkUrl) !== 'different';
}

function albumEditionKey(id: string, title: string, artist: string, artworkUrl?: string) {
  const cover = albumArtworkIdentity(artworkUrl);
  return JSON.stringify([albumKey(title, artist), id, cover?.provider, cover?.image]);
}

export async function getAlbumForTrack(
  id: string, title: string, artist: string, artworkUrl: string | undefined, signal?: AbortSignal, refresh = false,
): Promise<CatalogPage> {
  const expected = { title, artworkUrl };
  let originalError: unknown;
  const browseId = id.startsWith('catalog:') ? id.slice(8) : undefined;
  const editionKey = 'catalog:album-edition:' + albumEditionKey(id, title, artist, artworkUrl);
  const savedEdition = resolvedIds.get(editionKey) ?? await readCatalogId(editionKey);
  if (savedEdition && (!navigator.onLine || (!refresh && isFreshCatalogId(savedEdition)))) {
    try {
      const page = await getCatalogPage(savedEdition.id, signal);
      if (page.kind === 'album' && matchesAlbumRelease(expected, page)) return page;
    } catch { signal?.throwIfAborted(); }
  }
  if (browseId || !albumArtworkIdentity(artworkUrl)) {
    try {
      const page = await getCatalogPage(browseId ?? await resolveAlbum(title, artist, signal, refresh), signal);
      if (page.kind === 'album' && matchesAlbumRelease(expected, page)) return page;
    } catch (error) {
      signal?.throwIfAborted();
      originalError = error;
    }
  }

  if (navigator.onLine && title && (browseId || albumArtworkIdentity(artworkUrl) || !originalError)) {
    const { albums } = await searchCatalog([title, artist].filter(Boolean).join(' '), 'albums', signal);
    const candidates = albums.filter(album => album.browseId !== browseId && matchesAlbumRelease(expected, album)
      && (!album.artist || !artist || fold(album.artist) === fold(artist) || coverAgreement(artworkUrl, album.artworkUrl) === 'same'));
    candidates.sort((a, b) => Number(coverAgreement(artworkUrl, b.artworkUrl) === 'same')
      - Number(coverAgreement(artworkUrl, a.artworkUrl) === 'same'));
    for (const candidate of candidates.slice(0, 5)) {
      try {
        const page = await getCatalogPage(candidate.browseId, signal);
        if (page.kind === 'album' && matchesAlbumRelease(expected, page)) {
          remember(resolvedIds, editionKey, { id: candidate.browseId, cachedAt: Date.now() });
          await dbService.setSetting(editionKey, candidate.browseId).catch(() => {});
          signal?.throwIfAborted();
          return page;
        }
      } catch (error) {
        signal?.throwIfAborted();
        originalError ??= error;
      }
    }
  }

  throw originalError instanceof Error ? originalError : new Error('Sonora couldn’t verify this album edition.');
}

function recentPage(key: string) {
  const page = recentPages.get(key);
  return page && isFresh(page) ? page : undefined;
}

export function mergeCatalogPages(current: CatalogPage, next: CatalogPage): CatalogPage {
  return {
    ...current,
    songs: [...new Map([...current.songs, ...next.songs].map(song => [song.videoId, song])).values()],
    albums: [...new Map([...current.albums, ...next.albums].map(album => [album.browseId, album])).values()],
    continuation: next.continuation,
  };
}

function readRecentDetail(routeId: string, lookupKey: string): CatalogPage | null {
  const alias = resolvedIds.get(lookupKey);
  const id = routeId.startsWith('catalog:') ? routeId.slice(8)
    : alias && (!navigator.onLine || isFreshCatalogId(alias)) ? alias.id : undefined;
  if (!id) return null;
  let page: CatalogPage | undefined = recentPage(pageKey(id));
  if (!page) return null;

  // Restore the continuation pages the listener already loaded during this visit.
  const seen = new Set<string>();
  while (page.continuation && !seen.has(page.continuation)) {
    const next = recentPage(pageKey(id, page.continuation));
    if (!next) break;
    seen.add(page.continuation);
    page = mergeCatalogPages(page, next);
  }
  return page;
}

export const getRecentArtistPage = (id: string, name: string) => readRecentDetail(id, artistKey(name));
export const getRecentAlbumPage = (id: string, title: string, artist: string) => readRecentDetail(id, albumKey(title, artist));

export async function getCatalogPage(id: string, signal?: AbortSignal, continuation?: string): Promise<CatalogPage> {
  signal?.throwIfAborted();
  const key = pageKey(id, continuation);
  const stored = recentPages.get(key) ?? await dbService.getSetting<StoredCatalogPage | null>(key, null);
  const cached = stored && !isMissingAlbumTracks(id, continuation, stored) ? stored : null;
  signal?.throwIfAborted();
  if (cached && isFresh(cached)) {
    remember(recentPages, key, cached);
    return navigator.onLine ? cached : { ...cached, offline: true };
  }
  if (!navigator.onLine) {
    if (cached) return { ...cached, offline: true };
    throw Error('Connect to load this page for the first time.');
  }
  try {
    let data: any;
    if (LOCAL_ONLY) {
      const { youtubeMusicClient } = await import('../innertube/client.js');
      data = await youtubeMusicClient.browse(id, continuation, signal);
    } else {
      const suffix = continuation ? '?' + new URLSearchParams({ continuation }) : '';
      const response = await fetch('/api/ytmusic/browse/' + encodeURIComponent(id) + suffix, { signal });
      data = await response.json().catch(() => null);
      if (!response.ok) throw Error(data?.details || data?.error || 'Couldn’t load this catalog page.');
    }
    if (!data?.browseId || !Array.isArray(data.songs) || !Array.isArray(data.albums)) {
      throw Error(data?.details || data?.error || 'Couldn’t load this catalog page.');
    }
    if (isMissingAlbumTracks(id, continuation, data)) {
      throw Error('Couldn’t load the album’s tracks. Try again.');
    }
    signal?.throwIfAborted();
    const entry = { ...data, cachedAt: Date.now() };
    remember(recentPages, key, entry);
    await dbService.setSetting(key, entry).catch(() => {});
    signal?.throwIfAborted();
    return entry;
  } catch (error) {
    if (signal?.aborted || !cached) throw error;
    return { ...cached, offline: true };
  }
}
export function pageTracks(page:CatalogPage):Track[]{return page.songs.map(ytmSongToTrack);}
export function pageAlbum(page:CatalogPage):Album{const tracks=pageTracks(page);return {id:'catalog:'+page.browseId,title:page.title,artist:page.artist,artistId:page.artistId,year:page.year,artworkUrl:page.artworkUrl,trackCount:tracks.length,duration:tracks.reduce((n,t)=>n+t.duration,0),tracks};}
