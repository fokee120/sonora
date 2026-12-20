import { parseRadioSongs } from './radio.js';
import { collectCatalog, linkedIds, browseHeader, textOf, walk, type CatalogArtist, type CatalogAlbum } from './catalogParser.js';
import { httpRequest } from './transport.js';
import { setVisitorData } from './visitorData.js';
import { resolveStream } from './resolver.js';
/**
 * YouTube Music client (client-side port for the local-only iOS build).
 *
 * Moved from src/server/ytmusic/YoutubeMusicClient.ts: the parsers were
 * already pure TS. Transport now goes through CapacitorHttp on native
 * (forbidden headers + no CORS), fetch on web. Stream resolution is
 * delegated to the VISIONOS resolver (./resolver.ts, Stage 0 proof)
 * instead of the old player-client ladder + yt-dlp server fallback.
 */

const INNERTUBE_HOST = 'https://music.youtube.com';

/**
 * InnerTube client profiles. Tried in order when resolving streams.
 * The TV-embedded profile usually succeeds from datacenter IPs where
 * phone/desktop profiles get a bot-check; keep several for resilience.
 */
const PLAYER_CLIENTS: Array<{
  clientName: string;
  clientVersion: string;
  [key: string]: unknown;
}> = [
  {
    clientName: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER',
    clientVersion: '2.0',
    clientScreen: 'EMBED',
    thirdParty: { embedUrl: 'https://www.youtube.com' },
    hl: 'en',
    gl: 'US',
    userAgent:
      'Mozilla/5.0 (SMART-TV; LINUX; Tizen 4.0) AppleWebKit/537.36 (KHTML, like Gecko) Version 8.0 TV Safari/537.36',
  },
  {
    clientName: 'WEB_EMBEDDED_PLAYER',
    clientVersion: '1.20240401.01.00',
    clientScreen: 'EMBED',
    thirdParty: { embedUrl: 'https://www.youtube.com' },
    hl: 'en',
    gl: 'US',
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  },
  {
    clientName: 'ANDROID_MUSIC',
    clientVersion: '6.42.52',
    androidSdkVersion: 30,
    osName: 'Android',
    osVersion: '11',
    hl: 'en',
    gl: 'US',
    userAgent:
      'com.google.android.apps.youtube.music/6.42.52 (Linux; U; Android 11) gzip',
  },
  {
    clientName: 'ANDROID',
    clientVersion: '19.09.37',
    androidSdkVersion: 30,
    osName: 'Android',
    osVersion: '11',
    hl: 'en',
    gl: 'US',
    userAgent: 'com.google.android.youtube/19.09.37 (Linux; U; Android 11) gzip',
  },
  {
    clientName: 'IOS',
    clientVersion: '19.29.1',
    deviceModel: 'iPhone16,2',
    osName: 'iOS',
    osVersion: '17.5.1.21F90',
    hl: 'en',
    gl: 'US',
    userAgent:
      'com.google.ios.youtube/19.29.1 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)',
  },
  {
    clientName: 'WEB_REMIX',
    clientVersion: '1.20240401.01.00',
    hl: 'en',
    gl: 'US',
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  },
];

/** Search shelf filters (base64 protobuf params used by music.youtube.com). */
export type YtmSearchFilter = 'songs' | 'videos' | 'albums' | 'artists';

const SEARCH_FILTER_PARAMS: Record<YtmSearchFilter, string> = {
  songs: 'EgWKAQIIAWoKEAkQBRAKEAMQBA==',
  videos: 'EgWKAQIQAWoKEAkQChAFEAMQBA==',
  albums: 'EgWKAQIYAWoKEAkQChAFEAMQBA==',
  artists: 'EgWKAQIgAWoKEAkQChAFEAMQBA==',
};

export interface YtmSong {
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

export interface YtmSearchResult {
  query: string;
  filter: YtmSearchFilter;
  songs: YtmSong[];
  artists?: CatalogArtist[];
  albums?: CatalogAlbum[];
}

export interface ResolvedAudioStream {
  videoId: string;
  url: string;
  mimeType: string;
  bitrate: number;
  contentLength: number;
  approxDurationMs?: number;
  itag?: number;
  clientUsed: string;
  expiresInSeconds: number;
}

interface JsonLike {
  [key: string]: any;
}


function firstRunText(node: JsonLike | undefined | null): string {
  const runs = node?.musicResponsiveListItemFlexColumnRenderer?.text?.runs;
  if (Array.isArray(runs) && runs.length > 0) {
    return String(runs[0].text ?? '').trim();
  }
  return '';
}

function allRunTexts(node: JsonLike | undefined | null): string[] {
  const runs = node?.musicResponsiveListItemFlexColumnRenderer?.text?.runs;
  if (Array.isArray(runs)) {
    return runs.map((r: JsonLike) => String(r?.text ?? '')).filter(Boolean);
  }
  return [];
}

function parseDurationToSeconds(text: string): number {
  if (!text) return 0;
  const parts = text.split(':').map((p) => parseInt(p, 10));
  if (parts.some((p) => Number.isNaN(p))) return 0;
  let seconds = 0;
  for (const part of parts) {
    seconds = seconds * 60 + part;
  }
  return seconds;
}

function bestThumbnail(node: JsonLike | undefined | null): string | undefined {
  const thumbnails =
    node?.musicThumbnailRenderer?.thumbnail?.thumbnails ??
    node?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails;
  if (Array.isArray(thumbnails) && thumbnails.length > 0) {
    // Highest resolution is typically the last entry.
    const sorted = [...thumbnails].sort(
      (a: JsonLike, b: JsonLike) => (b.width || 0) - (a.width || 0)
    );
    return sorted[0]?.url;
  }
  return undefined;
}

/** Common "noise" suffixes YouTube Music titles carry; strip for cleaner metadata. */
const TITLE_NOISE = [
  /\s*[\(\[](official\s+)?(music\s+)?video[\)\]]/gi,
  /\s*[\(\[]official\s+audio[\)\]]/gi,
  /\s*[\(\[](official\s+)?(lyric[s]?\s+)?video[\)\]]/gi,
  /\s*[\(\[]lyrics?[\)\]]/gi,
  /\s*[\(\[]audio[\)\]]/gi,
  /\s*[\(\[]visualizer[\)\]]/gi,
  /\s*[\(\[](hd|hq|4k)[\)\]]/gi,
];

export function cleanSongTitle(raw: string): string {
  let title = raw;
  for (const pattern of TITLE_NOISE) {
    title = title.replace(pattern, '');
  }
  return title.trim() || raw.trim();
}

function extractVideoId(renderer: JsonLike): string | undefined {
  const fromPlaylistItem = renderer?.playlistItemData?.videoId;
  if (typeof fromPlaylistItem === 'string' && fromPlaylistItem) return fromPlaylistItem;

  const fromOverlay =
    renderer?.overlay?.musicItemThumbnailOverlayRenderer?.content
      ?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.videoId;
  if (typeof fromOverlay === 'string' && fromOverlay) return fromOverlay;

  const fromNav =
    renderer?.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text
      ?.runs?.[0]?.navigationEndpoint?.watchEndpoint?.videoId;
  if (typeof fromNav === 'string' && fromNav) return fromNav;

  return undefined;
}

function parseSongRenderer(renderer: JsonLike, shelfTitle: string): YtmSong | null {
  const videoId = extractVideoId(renderer);
  if (!videoId) return null;

  const flexColumns: JsonLike[] = renderer?.flexColumns ?? [];
  const rawTitle = firstRunText(flexColumns[0]);
  if (!rawTitle) return null;

  const secondColTexts = allRunTexts(flexColumns[1]);
  const isVideoShelf = /video/i.test(shelfTitle);

  let artist = 'Unknown Artist';
  let album: string | undefined;
  let durationText: string | undefined;

  if (isVideoShelf) {
    artist = secondColTexts[0] || 'YouTube';
    durationText = secondColTexts.find((t) => /^\d+(:\d{2})+$/.test(t));
  } else {
    // Songs shelf: second column runs read like "Artist • Album • 3:45"
    const tokens: string[] = [];
    let current = '';
    for (const t of secondColTexts) {
      if (t === ' • ') {
        tokens.push(current.trim());
        current = '';
      } else {
        current += t;
      }
    }
    if (current.trim()) tokens.push(current.trim());

    const durationIdx = tokens.findIndex((t) => /^\d+(:\d{2})+$/.test(t));
    if (durationIdx >= 0) {
      durationText = tokens[durationIdx];
      tokens.splice(durationIdx, 1);
    }
    if (tokens.length > 0) artist = tokens[0];
    if (tokens.length > 1) album = tokens[1];
  }

  return {
    videoId,
    ...linkedIds(renderer),
    title: cleanSongTitle(rawTitle),
    artist,
    album,
    durationSeconds: parseDurationToSeconds(durationText || textOf(renderer.fixedColumns?.[0]?.musicResponsiveListItemFixedColumnRenderer?.text) || ''),
    durationText,
    thumbnailUrl:
      bestThumbnail(renderer) || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    isVideo: isVideoShelf,
  };
}

export class YoutubeMusicClient {
  private apiKey: string;

  constructor() {
    // Public web key used by music.youtube.com itself.
    this.apiKey = 'AIzaSyC9XL3ZjWddXya6X74dJoCTL-WEYFDNX30';
  }

  private async innertubePost(
    endpoint: string,
    body: JsonLike,
    clientIndex = 0,
    signal?: AbortSignal
  ): Promise<JsonLike> {
    const client = PLAYER_CLIENTS[clientIndex] ?? PLAYER_CLIENTS[0];
    const url = `${INNERTUBE_HOST}/youtubei/v1/${endpoint}?key=${this.apiKey}&prettyPrint=false`;
    const result = await httpRequest<JsonLike>({
      url,
      method: 'POST',
      timeoutMs: 15000,
      signal,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': String(client.userAgent ?? ''),
        'Accept-Language': 'en-US,en;q=0.9',
        Origin: INNERTUBE_HOST,
        Referer: `${INNERTUBE_HOST}/`,
      },
      data: body,
    });
    if (result.status < 200 || result.status >= 300 || !result.data) {
      throw new Error(`InnerTube ${endpoint} failed: HTTP ${result.status}`);
    }
    // Remember visitorData — reusing it improves player-endpoint reliability.
    setVisitorData(result.data?.responseContext?.visitorData);
    return result.data;
  }

  /** Search the YouTube Music catalog. */
  public async search(
    query: string,
    filter: YtmSearchFilter = 'songs',
    signal?: AbortSignal
  ): Promise<YtmSearchResult> {
    const trimmed = query.trim();
    if (!trimmed) {
      return { query: trimmed, filter, songs: [] };
    }

    const body: JsonLike = {
      context: {
        client: {
          clientName: 'WEB_REMIX',
          clientVersion: '1.20240401.01.00',
          hl: 'en',
          gl: 'US',
        },
      },
      query: trimmed,
    };

    if (SEARCH_FILTER_PARAMS[filter]) {
      body.params = SEARCH_FILTER_PARAMS[filter];
    }

    const data = await this.innertubePost('search', body, 0, signal);
    const songs: YtmSong[] = [];

    const tabs = data?.contents?.tabbedSearchResultsRenderer?.tabs ?? [];
    for (const tab of tabs) {
      const sectionList =
        tab?.tabRenderer?.content?.sectionListRenderer?.contents ?? [];
      for (const section of sectionList) {
        const shelf = section?.musicShelfRenderer;
        if (!shelf) continue;
        const shelfTitle = String(
          shelf?.title?.runs?.[0]?.text ?? shelf?.title?.simpleText ?? ''
        );

        const items: JsonLike[] = shelf?.contents ?? [];
        for (const item of items) {
          const renderer = item?.musicResponsiveListItemRenderer;
          if (!renderer) continue;
          const song = parseSongRenderer(renderer, shelfTitle);
          if (song && song.videoId) {
            songs.push(song);
          }
        }
      }
    }

    // De-duplicate by videoId
    const seen = new Set<string>();
    const unique = songs.filter((s) => {
      if (seen.has(s.videoId)) return false;
      seen.add(s.videoId);
      return true;
    });

    const catalog = collectCatalog(data);
    return { query: trimmed, filter, songs: unique, artists: catalog.artists, albums: catalog.albums };
  }


  private radioCache = new Map<string,{time:number;songs:YtmSong[]}>();
  private radioRequests = new Map<string,Promise<YtmSong[]>>();
  public async radio(videoId:string,signal?:AbortSignal):Promise<YtmSong[]> {
    if(!/^[\w-]{11}$/.test(videoId))throw new Error('Invalid song');
    const cached=this.radioCache.get(videoId);
    if(cached&&Date.now()-cached.time<30*60*1000)return cached.songs;
    const existing=this.radioRequests.get(videoId);if(existing)return existing;
    const request=(async()=>{
      const data=await this.innertubePost('next',{context:{client:{clientName:'WEB_REMIX',clientVersion:'1.20240401.01.00',hl:'en',gl:'US'}},videoId,playlistId:'RDAMVM'+videoId,isAudioOnly:true,enablePersistentPlaylistPanel:true},0,signal);
      const songs=parseRadioSongs(data,videoId);
      if(!songs.length)throw new Error('Radio is unavailable for this song');
      this.radioCache.set(videoId,{time:Date.now(),songs});
      while(this.radioCache.size>50)this.radioCache.delete(this.radioCache.keys().next().value!);
      return songs;
    })();
    this.radioRequests.set(videoId,request);
    try{return await request;}finally{this.radioRequests.delete(videoId);}
  }

  private catalogCache = new Map<string,{time:number;value:any}>();
  public async browse(browseId:string, continuation?:string, signal?:AbortSignal):Promise<any>{
    const key=browseId+':'+(continuation||'');
    const cached=this.catalogCache.get(key);
    if(cached&&Date.now()-cached.time<10*60*1000)return cached.value;
    const body:JsonLike={context:{client:{clientName:'WEB_REMIX',clientVersion:'1.20240401.01.00',hl:'en',gl:'US'}}};
    if(continuation)body.continuation=continuation;else body.browseId=browseId;
    const data=await this.innertubePost('browse',body,0,signal);
    const parsed=collectCatalog(data),header=browseHeader(data);
    const isArtist=browseId.startsWith('UC');
    if (isArtist && !continuation) {
      let discography: {browseId:string;params?:string} | undefined;
      walk(data, node => {
        const shelf = node.musicCarouselShelfRenderer;
        const endpoint = shelf?.header?.musicCarouselShelfBasicHeaderRenderer?.moreContentButton?.buttonRenderer?.navigationEndpoint?.browseEndpoint;
        const pageType = endpoint?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType;
        if (!discography && pageType === 'MUSIC_PAGE_TYPE_ARTIST_DISCOGRAPHY' && typeof endpoint.browseId === 'string') {
          discography = {browseId:endpoint.browseId, params:endpoint.params};
        }
      });
      if (discography) {
        try {
          const full = await this.innertubePost('browse', {...body, ...discography}, 0, signal);
          const albums = collectCatalog(full).albums;
          parsed.albums = [...new Map([...parsed.albums, ...albums].map(album => [album.browseId, album])).values()];
        } catch { /* Keep the artist's available shelf if the full list is unavailable. */ }
      }
    }
    const seen=new Set<string>();
    const songs=parsed.rows.map(row=>parseSongRenderer(row,'Songs')).filter((song):song is YtmSong=>!!song&&!seen.has(song.videoId)&&!!seen.add(song.videoId));
    let next:string|undefined;
    walk(data,n=>{
      const token=n.nextContinuationData?.continuation||n.continuationCommand?.token;
      if(!next&&typeof token==='string')next=token;
    });
    const albumArtist=parsed.artists[0];
    const result={
      browseId,kind:isArtist?'artist':'album',title:header.title||(!isArtist?'Album':'Artist'),description:header.description,
      artworkUrl:header.artworkUrl,artist:isArtist?header.title:header.artist||albumArtist?.name||songs.find(s=>s.artist!=='Unknown Artist')?.artist||'',
      year:header.year,
      artistId:isArtist?browseId:header.artistId||albumArtist?.browseId||songs.find(s=>s.artistId)?.artistId,
      songs:songs.map(song=>({...song,artist:isArtist?song.artist:(song.artist==='Unknown Artist'?header.artist||albumArtist?.name||song.artist:song.artist),album:isArtist?song.album:header.title||song.album,albumId:isArtist?song.albumId:browseId,artistId:song.artistId||(isArtist?browseId:header.artistId),thumbnailUrl:isArtist?song.thumbnailUrl:header.artworkUrl||song.thumbnailUrl})),
      albums:parsed.albums.map(album=>({...album,artist:album.artist||header.title,artistId:album.artistId||(isArtist?browseId:undefined)})),
      continuation:next,
    };
    if(!result.title||!songs.length&&!parsed.albums.length&&!header.title)throw new Error('This catalog page is unavailable. Try searching again.');
    if (browseId.startsWith('MPRE') && !continuation && !next && !songs.length) {
      throw new Error('Couldn’t load the album’s tracks. Try again.');
    }
    this.catalogCache.set(key,{time:Date.now(),value:result});while(this.catalogCache.size>100)this.catalogCache.delete(this.catalogCache.keys().next().value!);
    return result;
  }

  /**
   * Fetch metadata for a single video. Tries multiple client profiles
   * because the plain WEB_REMIX player call is often bot-gated.
   */
  public async getTrack(videoId: string, signal?: AbortSignal): Promise<YtmSong> {
    let lastError: Error | null = null;
    // Fast path: the VISIONOS resolver returns metadata with the stream
    // and warms the stream cache for the play that usually follows.
    try {
      const resolved = await resolveStream(videoId, { signal });
      if (resolved.title) {
        const author = resolved.author || 'Unknown Artist';
        let artist = 'Unknown Artist';
        let album = 'YouTube Music';
        if (author.includes(' - Topic')) artist = author.replace(/ - Topic$/, '');
        else {
          const parts = author.split(' - ');
          if (parts.length >= 2) { artist = parts[0]; album = parts.slice(1).join(' - '); }
          else artist = author;
        }
        return {
          videoId,
          title: cleanSongTitle(resolved.title),
          artist,
          album,
          durationSeconds: resolved.durationSeconds,
          thumbnailUrl: resolved.thumbnailUrl || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
        };
      }
    } catch (err: any) {
      signal?.throwIfAborted();
      lastError = err instanceof Error ? err : new Error(String(err));
    }

    for (let i = 0; i < PLAYER_CLIENTS.length; i++) {
      try {
        const data = await this.innertubePost(
          'player',
          {
            context: { client: { ...PLAYER_CLIENTS[i] } },
            videoId,
            contentCheckOk: true,
            racyCheckOk: true,
          },
          i
        );

        const details = data?.videoDetails;
        if (!details || !details.videoId) {
          const reason = data?.playabilityStatus?.reason || data?.playabilityStatus?.status;
          throw new Error(reason || 'Track details unavailable');
        }

        const author: string = details.author || 'Unknown Artist';
        let artist = 'Unknown Artist';
        let album = 'YouTube Music';
        if (author.includes(' - Topic')) {
          artist = author.replace(/ - Topic$/, '');
        } else {
          const parts = author.split(' - ');
          if (parts.length >= 2) {
            artist = parts[0];
            album = parts.slice(1).join(' - ');
          } else {
            artist = author;
          }
        }

        const thumbnails: JsonLike[] = details?.thumbnail?.thumbnails ?? [];
        const best = [...thumbnails].sort((a, b) => (b.width || 0) - (a.width || 0))[0];

        return {
          videoId: details.videoId,
          title: cleanSongTitle(String(details.title || 'Unknown Title')),
          artist,
          album,
          durationSeconds: Math.round(Number(details.lengthSeconds || 0)),
          thumbnailUrl:
            best?.url || `https://i.ytimg.com/vi/${details.videoId}/hqdefault.jpg`,
        };
      } catch (err: any) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }

    throw lastError || new Error('Track not found on YouTube Music');
  }

  /**
   * Resolve a playable audio-only stream URL for a video.
   * Delegates to the VISIONOS resolver (IOS + Piped fallbacks inside).
   */
  public async resolveAudioStream(videoId: string, signal?: AbortSignal): Promise<ResolvedAudioStream> {
    const resolved = await resolveStream(videoId, { signal });
    return {
      videoId: resolved.videoId,
      url: resolved.url,
      mimeType: resolved.mimeType,
      bitrate: resolved.bitrate,
      contentLength: resolved.contentLength,
      approxDurationMs: resolved.durationSeconds ? resolved.durationSeconds * 1000 : undefined,
      itag: resolved.itag,
      clientUsed: resolved.clientUsed,
      expiresInSeconds: Math.max(0, Math.round((resolved.expiresAt - Date.now()) / 1000)),
    };
  }
}

export const youtubeMusicClient = new YoutubeMusicClient();

/**
 * Fetch a public playlist's raw InnerTube browse pages (VL<id> +
 * continuation walk), ported from src/server/import/importRoutes.ts.
 * The client parses pages with parseYtmPlaylistResponse.
 */
export async function fetchPlaylistPages(id: string, signal?: AbortSignal): Promise<{ title: string; pages: any[] }> {
  const client = youtubeMusicClient as unknown as {
    innertubePost: (endpoint: string, body: JsonLike, clientIndex?: number, signal?: AbortSignal) => Promise<JsonLike>;
  };
  const context = { client: { clientName: 'WEB_REMIX', clientVersion: '1.20240401.01.00', hl: 'en', gl: 'US' } };
  const raw = await client.innertubePost('browse', { context, browseId: `VL${id}` }, 0, signal);
  const pages: any[] = [raw];
  const continuation = (node: any): string | undefined => {
    if (!node || typeof node !== 'object') return undefined;
    const token = node.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token
      || node.nextContinuationData?.continuation;
    if (token) return token;
    for (const value of Object.values(node)) { const found = continuation(value); if (found) return found; }
    return undefined;
  };
  let token = continuation(raw);
  const visited = new Set<string>();
  while (token) {
    if (visited.has(token)) throw new Error('YouTube repeated a playlist page; retry the sync');
    if (visited.size >= 500) throw new Error('Playlist exceeds the supported pagination window');
    visited.add(token);
    const page = await client.innertubePost('browse', { context, continuation: token }, 0, signal);
    pages.push(page);
    token = continuation(page);
  }
  const title = raw?.header?.musicDetailHeaderRenderer?.title?.runs?.[0]?.text
    || raw?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.title
    || 'YouTube Music playlist';
  return { title, pages };
}
