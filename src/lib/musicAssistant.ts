import type { useApp } from '../context/AppContext.js';
import type { usePlayer } from '../hooks/usePlayer.js';
import type { Playlist, Track } from '../types/index.js';
import type { AiAction, SongRef } from './aiActions.js';
import { sortPlaylistTracks } from './playlistOrder.js';
import { cachedSearchYoutubeMusic } from './ytmusic/youtubeMusic.js';
import { LIKED_PLAYLIST_ID, likedSongsPlaylist } from './likedSongs.js';
import { dbService } from './db.js';

type Library = ReturnType<typeof useApp>;
type Player = ReturnType<typeof usePlayer>;
export type ActionResult = { label: string; tracks?: Track[]; playlist?: Playlist; unavailable?: string[] };
export type CardState = { pending?: boolean; result?: ActionResult; error?: string };
const normalize = (value = '') => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function compactTrack(track: Track) {
  return { id: track.id, title: track.title.slice(0, 100), artist: track.artist.slice(0, 90) };
}

export function findAssistantPlaylist(library: Library, id?: string): Playlist | undefined {
  return id === LIKED_PLAYLIST_ID ? likedSongsPlaylist(library.favorites) : library.displayPlaylists.find(playlist => playlist.id === id);
}

export function buildMusicContext(
  library: Library, player: Player, focusId: string | undefined, prompt: string, discovered: Track[], fromLibrary = false,
) {
  const words = new Set(normalize(prompt).split(' ').filter(word => word.length > 2));
  const relevance = (text: string) => normalize(text).split(' ').filter(word => words.has(word)).length;
  const score = (track: Track) => relevance(track.title + ' ' + track.artist);
  const focus = findAssistantPlaylist(library, focusId);
  const local = [...library.tracks as Track[]].filter(track => track.source !== 'podcast').sort((a, b) => score(b) - score(a));
  const localById = new Map(local.map(track => [track.id, track]));
  const playlists = [...(focus?.id === LIKED_PLAYLIST_ID ? [focus] : []), ...library.displayPlaylists as Playlist[]]
    .sort((a, b) => Number(b.id === focusId) - Number(a.id === focusId) || relevance(b.title) - relevance(a.title)).slice(0, 30);
  return JSON.stringify({
    currentView: focus ? 'playlist' : fromLibrary ? 'library' : 'chat',
    current: player.currentTrack ? compactTrack(player.currentTrack) : null,
    playing: player.isPlaying,
    shuffle: player.shuffle,
    repeat: player.repeatMode,
    positionSeconds: Math.round(player.currentTime || 0),
    queueTotal: Math.max(0, player.queue.length - player.currentQueueIndex - 1),
    queue: player.queue.slice(player.currentQueueIndex + 1, player.currentQueueIndex + 21)
      .map(item => ({ queueId: item.queueId, ...compactTrack(item.track) })),
    recentlyPlayed: (library.recentHistory || []).slice(0, 8).flatMap((entry: any) => {
      const track = entry.track ?? localById.get(entry.trackId);
      return track ? [compactTrack(track)] : [];
    }),
    likedCount: library.favorites?.size ?? 0,
    activePlaylist: focus ? { id: focus.id, title: focus.title } : null,
    playlists: playlists.map(playlist => ({ id: playlist.id, title: playlist.title.slice(0, 90), editable: playlist.id !== LIKED_PLAYLIST_ID && !playlist.savedFrom, songs: playlist.trackIds.length })),
    activePlaylistSongs: (focus?.trackIds || []).slice(0, 25).flatMap((id: string) => {
      const track = localById.get(id);
      return track ? [compactTrack(track)] : [];
    }),
    librarySongs: local.slice(0, 22).map(compactTrack),
    discovery: discovered.slice(0, 12).map(compactTrack),
  });
}

const commandLabels = {
  play: 'Resume playback', pause: 'Pause playback', next: 'Skip to next song', previous: 'Go to previous song',
  shuffle: 'Toggle shuffle', repeat_one: 'Repeat current song', repeat_all: 'Repeat all', repeat_off: 'Turn repeat off',
};

export function describeMusicAction(action: AiAction, playlists: Playlist[], byId: Map<string, Track>) {
  const playlist = 'playlistId' in action ? playlists.find(item => item.id === action.playlistId)?.title || 'Playlist' : '';
  switch (action.type) {
    case 'playback': return commandLabels[action.command];
    case 'find_songs': return 'Find songs · ' + action.query;
    case 'create_playlist': return 'Create playlist · ' + action.title;
    case 'add_to_playlist': return 'Add songs to ' + playlist;
    case 'show_playlist': return 'Open ' + playlist;
    case 'play_playlist': return 'Play ' + playlist;
    case 'clear_queue': return 'Clear upcoming queue';
    case 'remove_from_queue': return 'Remove song from queue';
    default: {
      const label = { play_song: 'Play', queue_song: 'Queue', play_next: 'Play next', like_song: 'Save to Liked Songs' }[action.type];
      return label + ' · ' + (byId.get(action.song.id || '')?.title || action.song.title || 'Song');
    }
  }
}

export async function runMusicAction(action: AiAction, library: Library, player: Player, byId: Map<string, Track>, signal: AbortSignal): Promise<ActionResult> {
  const label = describeMusicAction(action, library.displayPlaylists, byId);
  const playable = (track: Track) => library.isOnline || library.isDownloaded(track.id);
  const songLabel = (ref: SongRef) => ref.title ? [ref.title, ref.artist].filter(Boolean).join(' by ') : ref.id ?? 'Unknown song';
  async function findSong(ref: SongRef) {
    signal.throwIfAborted();
    const saved = ref.id && byId.get(ref.id);
    if (saved) return saved;
    const title = normalize(ref.title), artist = normalize(ref.artist);
    if (!title || !artist) return;
    const match = (track: Track) => normalize(track.title) === title && normalize(track.artist) === artist;
    const local = [...byId.values()].find(match);
    if (local) return local;
    const results = await cachedSearchYoutubeMusic(ref.title + ' ' + ref.artist, 'songs', signal);
    return results.find(match);
  }
  async function resolveSong(ref: SongRef) {
    const track = await findSong(ref);
    if (!track) throw new Error('Couldn’t match ' + songLabel(ref) + ' in your library or the catalog.');
    return track;
  }
  async function resolveSongs(refs: SongRef[], allowUnavailable = false) {
    const result = new Map<string, Track>();
    const unavailable: string[] = [];
    for (let index = 0; index < refs.length; index += 3) {
      signal.throwIfAborted();
      const group = refs.slice(index, index + 3);
      const matches = await Promise.all(group.map(ref => allowUnavailable ? findSong(ref).catch(() => {
        signal.throwIfAborted();
        return undefined;
      }) : resolveSong(ref)));
      matches.forEach((track, offset) => {
        if (track) result.set(track.id, track);
        else unavailable.push(songLabel(group[offset]));
      });
    }
    signal.throwIfAborted();
    return { tracks: [...result.values()], unavailable };
  }

  signal.throwIfAborted();
  switch (action.type) {
    case 'find_songs': {
      const tracks = (await cachedSearchYoutubeMusic(action.query, 'songs', signal)).slice(0, 6);
      return { label: tracks.length ? 'Songs found' : 'No songs matched', tracks };
    }
    case 'create_playlist': {
      const { tracks, unavailable } = await resolveSongs(action.songs, true);
      await library.addTracksToLibrary(tracks);
      signal.throwIfAborted();
      const playlist = await library.createPlaylist(action.title, undefined, tracks.map(track => track.id), {sort:'date-old'});
      return { label: 'Playlist created', playlist, tracks, unavailable };
    }
    case 'add_to_playlist': {
      if (!library.editablePlaylists.some(playlist => playlist.id === action.playlistId)) throw new Error('That playlist is unavailable or read-only.');
      const { tracks } = await resolveSongs(action.songs);
      await library.addTracksToLibrary(tracks);
      signal.throwIfAborted();
      const playlist = await library.addTracksToPlaylist(action.playlistId, tracks.map(track => track.id));
      if (!playlist) throw new Error('That playlist is no longer available.');
      return { label: 'Playlist updated', playlist, tracks };
    }
    case 'play_playlist': case 'show_playlist': {
      const playlist = library.editablePlaylists.some(item => item.id === action.playlistId)
        ? await dbService.getPlaylist(action.playlistId)
        : findAssistantPlaylist(library, action.playlistId);
      signal.throwIfAborted();
      if (!playlist) throw new Error('That playlist is no longer available.');
      if (action.type === 'play_playlist') {
        const tracks = playlist.trackIds.flatMap(id => { const track = byId.get(id); return track && playable(track) ? [track] : []; });
        const queue = sortPlaylistTracks(tracks, playlist.savedFrom ? 'date-old' : playlist.playback?.sort, playlist.customOrder);
        if (!queue.length) throw new Error('This playlist has no playable songs.');
        await player.playPlaylist(playlist.id, queue, playlist.playback?.shuffle ?? false);
      }
      return { label, playlist };
    }
    case 'playback': {
      const handlers = { play: player.play, pause: player.pause, next: player.next, previous: player.previous,
        shuffle: player.toggleShuffle, repeat_one: () => player.setRepeatMode('one'), repeat_all: () => player.setRepeatMode('all'),
        repeat_off: () => player.setRepeatMode('off') };
      handlers[action.command]();
      return { label };
    }
    case 'clear_queue':
      player.clearQueue();
      return { label: 'Upcoming queue cleared' };
    case 'remove_from_queue': {
      const item = player.queue.slice(player.currentQueueIndex + 1).find(item => item.queueId === action.queueId);
      if (!item) throw new Error('That song is no longer in the upcoming queue.');
      player.removeFromQueue(action.queueId);
      return { label: 'Removed from queue', tracks: [item.track] };
    }
    default: {
      const track = await resolveSong(action.song);
      signal.throwIfAborted();
      if (action.type !== 'like_song' && !playable(track)) throw new Error('Connect or download this song first.');
      if (action.type === 'play_song') await player.playTrack(track, [track]);
      if (action.type === 'play_next') player.playNext(track);
      if (action.type === 'queue_song' && !player.addToQueue(track)) return { label: 'Already in queue', tracks: [track] };
      if (action.type === 'like_song') await library.saveLikedSong(track);
      return { label, tracks: [track] };
    }
  }
}
