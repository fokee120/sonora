import { playerEngine } from '../lib/audio/PlayerEngine.js';
import { remotePlaybackCommand } from '../lib/sharedPlayback.js';
import { sortPlaylistTracks } from '../lib/playlistOrder.js';
import { rememberSwipePlaylist } from '../lib/swipePlaylist.js';
import {resumeImports,autoSyncImports} from '../lib/importJobs.js';
import { audioCache } from '../lib/offline/AudioCache.js';
import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Track,
  Album,
  Artist,
  Playlist,
  ViewRoute,
  StorageQuotaInfo,
} from '../types/index.js';
import { withCatalogOrigin } from '../lib/navigation.js';
import { migrateLegacyCatalog } from '../lib/legacyCatalogMigration.js';
import { dbService } from '../lib/db.js';
import { watchFollowedPlaylists } from '../lib/followedPlaylists.js';
import { cacheArtwork } from '../lib/artwork.js';
import { offlineManager } from '../lib/offline/OfflineManager.js';
import { useServerOnline } from '../hooks/useNetworkState.js';
import { reconnectToServer } from '../lib/serverConnection.js';
import {
  cachedSearchYoutubeMusic as searchYoutubeMusicApi,
  isYoutubeTrack,
} from '../lib/ytmusic/youtubeMusic.js';
import type { YtmFilter } from '../lib/ytmusic/youtubeMusic.js';

interface AppContextType {
  // Navigation
  route: ViewRoute;
  navigate: (route: ViewRoute) => void;

  // Connectivity
  isOnline: boolean;
  recheckConnection: () => Promise<boolean>;

  // Library data
  tracks: Track[];
  albums: Album[];
  artists: Artist[];
  setArtistFollowing: (artist: Artist, following: boolean) => Promise<void>;
  playlists: Playlist[];
  editablePlaylists: Playlist[];
  playlistTrackIds: ReadonlySet<string>;
  favorites: Set<string>;
  history: { trackId: string; playedAt: number; track?: Track }[];
  recentHistory: { trackId: string; playedAt: number; track?: Track }[];
  isLoadingLibrary: boolean;
  libraryError: string | null;
  refreshLibrary: () => Promise<void>;
  saveLikedSong: (track: Track) => Promise<void>;
  addTracksToLibrary: (tracks: Track[]) => Promise<void>;
  saveAlbumToLibrary: (album: Album) => Promise<void>;
  removeAlbumFromLibrary: (id: string) => Promise<void>;
  removeLibraryItems: (collection: 'playlists' | 'albums', ids: readonly string[]) => Promise<void>;

  // YouTube Music
  ytResults: Track[];
  ytFilter: YtmFilter;
  isSearchingYt: boolean;
  ytSearchError: string | null;
  searchYoutubeMusic: (query: string, filter?: YtmFilter, signal?: AbortSignal) => Promise<Track[] | undefined>;
  clearYtResults: () => void;

  playlistPickerTrack: Track | null;
  playlistPickerAliases?: readonly string[];
  setPlaylistPickerTrack: (track: Track | null, aliases?: readonly string[]) => void;

  // Create Playlist Modal
  isCreatePlaylistOpen: boolean;
  createPlaylistInitialTrackId?: string;
  openCreatePlaylist: (initialTrackId?: string) => void;
  closeCreatePlaylist: () => void;

  // Filtered views based on online/offline state
  displayTracks: Track[];
  displayAlbums: Album[];
  displayArtists: Artist[];
  displayPlaylists: Playlist[];

  // Offline manager helpers
  isDownloaded: (trackId: string) => boolean;
  isDownloading: (trackId: string) => boolean;
  downloadTrack: (track: Track) => Promise<void>;
  removeDownload: (trackId: string) => Promise<void>;
  downloadAlbum: (album: Album) => Promise<void>;
  removeAlbumDownload: (album: Album) => Promise<void>;
  downloadPlaylist: (playlist: Playlist) => Promise<void>;
  removePlaylistDownload: (playlist: Playlist) => Promise<void>;
  clearAllDownloads: () => Promise<void>;

  // Storage
  storageInfo: StorageQuotaInfo | null;
  refreshStorageInfo: () => Promise<void>;
  requestPersistStorage: () => Promise<boolean>;

  // Playlists
  createPlaylist: (
    title: string,
    description?: string,
    initialTrackIds?: string[],
    playback?: Playlist['playback'],
    artworkUrl?: string
  ) => Promise<Playlist>;
  updatePlaylist: (id: string, patch: Partial<Playlist>) => Promise<void>;
  deletePlaylist: (id: string) => Promise<void>;
  addTracksToPlaylist: (playlistId: string, trackIds: string[]) => Promise<Playlist | undefined>;
  addTrackToPlaylist: (playlistId: string, trackId: string) => Promise<boolean>;
  removeTrackFromPlaylist: (playlistId: string, trackId: string) => Promise<void>;

  // Favorites
  toggleFavorite: (trackId: string) => Promise<void>;
  isFavorite: (trackId: string) => boolean;

}

const AppContext = createContext<AppContextType | null>(null);

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const isOnline = useServerOnline();
  const [route, setRoute] = useState<ViewRoute>(() => {
    const params = new URLSearchParams(location.search);
    const song = params.get('song');
    if (song && /^[\w-]{11}$/.test(song)) return { type: 'shared-song', id: song };
    if (params.has('spotify')) return { type: 'settings', section: 'general' };
    const profile = params.get('profile');
    if (profile && /^[\w-]{1,128}$/.test(profile)) return { type: 'profile', id: profile };
    return { type: 'home' };
  });
  const navigate = useCallback((next: ViewRoute) => setRoute(previous => withCatalogOrigin(next, previous)), []);
  useEffect(() => {
    try { localStorage.removeItem('gdrive_access_token'); localStorage.removeItem('gdrive_user'); } catch {}
  }, []);

  const [tracks, setTracks] = useState<Track[]>([]);
  const [albums, setAlbums] = useState<Album[]>([]);
  const [artists, setArtists] = useState<Artist[]>([]);
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const editablePlaylists = useMemo(() => playlists.filter(playlist => !playlist.savedFrom), [playlists]);
  const playlistTrackIds = useMemo(() => {
    const ids = new Set<string>();
    for (const playlist of editablePlaylists) for (const id of playlist.trackIds) ids.add(id);
    return ids;
  }, [editablePlaylists]);
  const [favorites, setFavorites] = useState<Set<string>>(new Set());
  const [history, setHistory] = useState<{ trackId: string; playedAt: number; track?: Track }[]>([]);
  const [recentHistory, setRecentHistory] = useState<{ trackId: string; playedAt: number; track?: Track }[]>([]);

  const [isLoadingLibrary, setIsLoadingLibrary] = useState<boolean>(true);
  const [libraryError, setLibraryError] = useState<string | null>(null);

  const [storageInfo, setStorageInfo] = useState<StorageQuotaInfo | null>(null);
  const [downloadCounter, setDownloadCounter] = useState<number>(0); // To trigger reactivity on downloads

  // YouTube Music search state
  const [ytResults, setYtResults] = useState<Track[]>([]);
  const [ytFilter, setYtFilter] = useState<YtmFilter>('songs');
  const [isSearchingYt, setIsSearchingYt] = useState<boolean>(false);
  const ytErrorRef = useRef<string | null>(null);
  const ytSearchSequence = useRef(0);

  const saveDuration = useCallback(async (track: Track, duration: number) => {
    if (!Number.isFinite(duration) || duration <= 0) return;
    const updated = { ...track, duration };
    setTracks(previous => previous.map(item => item.id === track.id ? { ...item, duration } : item));
    setAlbums(previous => previous.map(album => {
      if (!album.tracks?.some(item => item.id === track.id)) return album;
      const albumTracks = album.tracks.map(item => item.id === track.id ? { ...item, duration } : item);
      return { ...album, tracks: albumTracks, duration: albumTracks.reduce((total, item) => total + item.duration, 0) };
    }));
    try {
      await dbService.saveTracks([updated]);
      await dbService.setSetting(`duration:${track.id}`, { key: track.metadataKey, duration });
    } catch (err) {
      console.warn('Could not cache track duration:', err);
    }
  }, []);

  useEffect(() => {
    const onDuration = (event: Event) => {
      const { track, duration } = (event as CustomEvent<{ track: Track; duration: number }>).detail;
      void saveDuration(track, duration);
    };
    window.addEventListener('track-duration', onDuration);
    return () => window.removeEventListener('track-duration', onDuration);
  }, [saveDuration]);


  const [playlistPicker, setPlaylistPicker] = useState<{ track: Track; aliases?: readonly string[] } | null>(null);
  const setPlaylistPickerTrack = useCallback((track: Track | null, aliases?: readonly string[]) => {
    setPlaylistPicker(track ? { track, aliases } : null);
  }, []);

  // Playlist Modal Controls
  const [isCreatePlaylistOpen, setIsCreatePlaylistOpen] = useState<boolean>(false);
  const [createPlaylistInitialTrackId, setCreatePlaylistInitialTrackId] = useState<string | undefined>(undefined);

  const openCreatePlaylist = useCallback((initialTrackId?: string) => {
    setCreatePlaylistInitialTrackId(initialTrackId);
    setIsCreatePlaylistOpen(true);
  }, []);

  const closeCreatePlaylist = useCallback(() => {
    setIsCreatePlaylistOpen(false);
    setCreatePlaylistInitialTrackId(undefined);
  }, []);

  // Subscribe to offline manager updates
  useEffect(() => {
    let completed = '';
    const unsub = offlineManager.subscribe(() => {
      setDownloadCounter((prev) => prev + 1);
      const next = [...offlineManager.getAllDownloadedTrackIds()].sort().join('\u0000');
      if (next !== completed) { completed = next; void refreshStorageInfo(); }
    });
    return unsub;
  }, []);

  // Storage info refresh
  const refreshStorageInfo = useCallback(async () => {
    try {
      const info = await offlineManager.getStorageEstimate();
      setStorageInfo(info);
    } catch (err) {
      console.warn('Storage info error:', err);
    }
  }, []);

  // User-owned catalog only; an empty server library must never replace local imports.
  const refreshLibrary = useCallback(async () => {
    setIsLoadingLibrary(true);
    setLibraryError(null);
    try {
      await migrateLegacyCatalog();
      setTracks(await dbService.getAllTracks());
      setAlbums(await dbService.getAllAlbums());
      setArtists(await dbService.getAllArtists());
    } catch (err: any) {
      setLibraryError(err.message || 'Failed to load local library.');
    } finally {
      setIsLoadingLibrary(false);
    }
  }, []);

  const setArtistFollowing = useCallback(async (artist: Artist, following: boolean) => {
    const updated = await dbService.setArtistFollowing(artist, following);
    if (!updated) return;
    setArtists(previous => [...previous.filter(item => item.id !== updated.id), updated]);
  }, []);

  const addTracksToLibrary = useCallback(async (incoming: Track[]) => {
    if (incoming.length === 0) return;
    await dbService.saveTracks(incoming);
    setTracks((previous) => {
      const byId = new Map(previous.map((track) => [track.id, track]));
      for (const track of incoming) byId.set(track.id, track);
      return Array.from(byId.values());
    });
  }, []);

  const saveLikedSong = useCallback(async (track: Track) => {
    await addTracksToLibrary([track]);
    await dbService.addFavorite(track.id);
    setFavorites(previous => new Set([...previous, track.id]));
  }, [addTracksToLibrary]);

  const saveAlbumToLibrary = useCallback(async (album: Album) => {
    if (!album.tracks?.length) throw new Error('This album has no available songs.');
    const saved = { ...album, savedAt: Date.now() };
    await dbService.saveAlbums([saved]);
    setAlbums(previous => [...previous.filter(item => item.id !== saved.id), saved]);
    void cacheArtwork({ id: 'album:' + saved.id, artworkUrl: saved.artworkUrl }).catch(() => {});
  }, []);

  const removeLibraryItems = useCallback(async (collection: 'playlists' | 'albums', ids: readonly string[]) => {
    await dbService.removeLibraryItems(collection, ids);
    const removed = new Set(ids);
    if (collection === 'albums') setAlbums(previous => previous.filter(album => !removed.has(album.id)));
    else setPlaylists(previous => previous.filter(playlist => !removed.has(playlist.id)));
  }, []);

  const removeAlbumFromLibrary = useCallback((id: string) => removeLibraryItems('albums', [id]), [removeLibraryItems]);

  // Merge YouTube Music tracks saved via offline downloads (IndexedDB)
  // into the active library so they show up in Library/Downloads/Search.
  const mergeSavedYoutubeTracks = useCallback(async () => {
    try {
      const allCached = await dbService.getAllTracks();
      const ytTracks = allCached.filter((t) => isYoutubeTrack(t));
      if (ytTracks.length === 0) return;
      setTracks((prev) => {
        const known = new Set(prev.map((t) => t.id));
        const additions = ytTracks.filter((t) => !known.has(t.id));
        return additions.length > 0 ? [...additions, ...prev] : prev;
      });
    } catch (err) {
      console.warn('Could not merge saved YouTube tracks:', err);
    }
  }, []);

  // Load Playlists, Favorites, and History
  const loadUserData = useCallback(async () => {
    try {
      const pls = await dbService.getAllPlaylists();
      setPlaylists(pls);

      const favs = await dbService.getFavorites();
      setFavorites(new Set(favs));

      const hist = await dbService.getPlayHistory(300);
      setHistory(hist);
      setRecentHistory(await dbService.getRecentHistory(30));
    } catch (err) {
      console.warn('Error loading user data:', err);
    }
  }, []);

  useEffect(() => {
    refreshLibrary();
    loadUserData();
    refreshStorageInfo();
  }, [refreshLibrary, loadUserData, refreshStorageInfo]);

  useEffect(() => {
    const update = () => { void Promise.all([dbService.getPlayHistory(300), dbService.getRecentHistory(30)])
      .then(([plays, recent]) => { setHistory(plays); setRecentHistory(recent); }); };
    window.addEventListener('sonora:history-changed', update);
    return () => window.removeEventListener('sonora:history-changed', update);
  }, []);

  useEffect(()=>{const refresh=()=>{void refreshLibrary();void loadUserData();};window.addEventListener('sonora:cloud-library-changed',refresh);return()=>window.removeEventListener('sonora:cloud-library-changed',refresh);},[refreshLibrary,loadUserData]);

  // React to download completions: newly saved YT tracks join the library
  useEffect(() => {
    let completed = '';
    const unsub = offlineManager.subscribe(() => {
      const next = [...offlineManager.getAllDownloadedTrackIds()].sort().join('\u0000');
      if (next !== completed) { completed = next; void mergeSavedYoutubeTracks(); }
    });
    return unsub;
  }, [mergeSavedYoutubeTracks]);

  // Re-merge saved YT tracks whenever the base library or connection changes
  useEffect(() => {
    void mergeSavedYoutubeTracks();
  }, [isOnline, isLoadingLibrary, mergeSavedYoutubeTracks]);

  // When connection changes, reload library
  useEffect(() => {
    if (isOnline) {
      refreshLibrary();
    }
  }, [isOnline, refreshLibrary]);

  // YouTube Music catalog search (server-proxied)
  const searchYoutubeMusic = useCallback(async (query: string, filter: YtmFilter = 'songs', signal?: AbortSignal) => {
    const trimmed = query.trim();
    const sequence = ++ytSearchSequence.current;
    setYtFilter(filter);
    if (!trimmed) {
      setYtResults([]);
      return;
    }
    setIsSearchingYt(true);
    try {
      const tracks = await searchYoutubeMusicApi(trimmed, filter, signal);
      if (sequence !== ytSearchSequence.current || signal?.aborted) return;
      ytErrorRef.current = null;
      setYtResults(tracks);
      return tracks;
    } catch (err: any) {
      if (err?.name === 'AbortError' || signal?.aborted) return;
      if (sequence !== ytSearchSequence.current) return;
      ytErrorRef.current = err?.message || 'YouTube Music search failed';
      setYtResults([]);
      throw err;
    } finally {
      if (sequence === ytSearchSequence.current) setIsSearchingYt(false);
    }
  }, []);

  const clearYtResults = useCallback(() => {
    ++ytSearchSequence.current;
    ytErrorRef.current = null;
    setYtResults([]);
    setIsSearchingYt(false);
  }, []);

  const ytSearchError = ytErrorRef.current;

  // Keep songs and playlists visible offline; row availability is enforced separately.
  const downloadedTrackIds = useMemo(() => offlineManager.getAllDownloadedTrackIds(), [downloadCounter]);

  const displayTracks = useMemo(
    () => tracks,
    [downloadedTrackIds, isOnline, tracks]
  );

  const displayAlbums = albums;

  const displayArtists = useMemo(
    () => isOnline
      ? artists
      : artists
          .map((artist) => {
            const artistTracks = displayTracks.filter((t) => t.artist === artist.name);
            if (artistTracks.length === 0) return null;
            return {
              ...artist,
              trackCount: artistTracks.length,
            };
          })
          .filter((a): a is Artist => a !== null),
    [artists, displayTracks, isOnline]
  );

  const displayPlaylists = useMemo(
    () => playlists,
    [downloadedTrackIds, isOnline, playlists]
  );

  // Offline helpers
  const isDownloaded = useCallback(
    (trackId: string) => offlineManager.isTrackDownloaded(trackId),
    []
  );

  const isDownloading = useCallback(
    (trackId: string) => offlineManager.isTrackDownloading(trackId),
    []
  );

  const downloadTrack = useCallback(async (track: Track) => {
    await offlineManager.downloadTrack(track);
    if (track.source === 'podcast' && offlineManager.getDownloadState(track.id)) {
      setTracks(previous => [...previous.filter(item => item.id !== track.id), track]);
    }
  }, []);

  const removeDownload = useCallback(async (trackId: string) => {
    await offlineManager.removeTrackDownload(trackId);
  }, []);

  const downloadAlbum = useCallback(async (album: Album) => {
    await offlineManager.downloadAlbum(album);
  }, []);

  const removeAlbumDownload = useCallback(async (album: Album) => {
    await offlineManager.removeAlbumDownload(album);
  }, []);

  const downloadPlaylist = useCallback(
    async (playlist: Playlist) => {
      await offlineManager.downloadPlaylist(playlist, tracks);
    },
    [tracks]
  );

  const removePlaylistDownload = useCallback(async (playlist: Playlist) => {
    await offlineManager.removePlaylistDownload(playlist);
  }, []);

  const clearAllDownloads = useCallback(async () => {
    await offlineManager.clearAllDownloads();
    await refreshStorageInfo();
  }, [refreshStorageInfo]);

  const requestPersistStorage = useCallback(async () => {
    const success = await offlineManager.requestPersistentStorage();
    await refreshStorageInfo();
    return success;
  }, [refreshStorageInfo]);

  useEffect(() => { if (isOnline) audioCache.enqueue(tracks); }, [tracks, isOnline]);

  useEffect(() => {
    const refreshImported = () => {
      void dbService.getAllPlaylists().then(setPlaylists);
      void dbService.getAllTracks().then(setTracks);
    };
    const addPlayedTrack = (event: Event) => {
      const track = (event as CustomEvent<Track>).detail;
      setTracks(previous => previous.some(item => item.id === track.id) ? previous : [...previous, track]);
    };
    window.addEventListener('sonora:imports-changed', refreshImported);
    window.addEventListener('sonora:played-track-saved', addPlayedTrack);
    void resumeImports();
    const timer = setInterval(() => {
      if (navigator.onLine) {
        void resumeImports();
        void autoSyncImports();
      }
    }, 60_000);
    return () => {
      window.removeEventListener('sonora:imports-changed', refreshImported);
      window.removeEventListener('sonora:played-track-saved', addPlayedTrack);
      clearInterval(timer);
    };
  }, []);
  useEffect(() => {
    const refresh = () => { void dbService.getAllPlaylists().then(setPlaylists); };
    window.addEventListener('sonora:playlist-offline-changed', refresh);
    return () => window.removeEventListener('sonora:playlist-offline-changed', refresh);
  }, []);
  useEffect(() => {
    const changed = (event: Event) => {
      const { playlist, tracks } = (event as CustomEvent<{ playlist?: Playlist; tracks: Track[] }>).detail;
      if (playlist) setPlaylists(previous => previous.some(item => item.id === playlist.id)
        ? previous.map(item => item.id === playlist.id ? playlist : item) : [playlist, ...previous]);
      if (tracks.length) setTracks(previous => [...new Map([...previous, ...tracks].map(track => [track.id, track])).values()]);
    };
    window.addEventListener('sonora:followed-playlist-changed', changed);
    const stop = watchFollowedPlaylists();
    return () => {
      stop();
      window.removeEventListener('sonora:followed-playlist-changed', changed);
    };
  }, []);

  // Playlist management
  const createPlaylist = useCallback(
    async (
      title: string,
      description?: string,
      initialTrackIds?: string[],
      playback?: Playlist['playback'],
      artworkUrl?: string
    ): Promise<Playlist> => {
      const newPl: Playlist = {
        id: 'pl_' + Math.random().toString(36).substring(2, 10),
        title: title.trim(),
        description: description?.trim() || '',
        trackIds: initialTrackIds ? Array.from(new Set(initialTrackIds)) : [],
        ...(playback && { playback }),
        ...(artworkUrl && { artworkUrl }),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      await dbService.savePlaylist(newPl);
      if (initialTrackIds?.length) rememberSwipePlaylist(newPl.id);
      setPlaylists((prev) => [newPl, ...prev]);
      return newPl;
    },
    []
  );

  useEffect(()=>{const refresh=()=>void dbService.getAllPlaylists().then(setPlaylists);window.addEventListener('sonora:playlist-playback-changed',refresh);return()=>window.removeEventListener('sonora:playlist-playback-changed',refresh);},[]);

  const orderEdits = useRef(new Map<string, number>());
  const updatePlaylist = useCallback(async (id: string, patch: Partial<Playlist>) => {
    const changesOrder = !!(patch.playback?.sort || patch.customOrder);
    const edit = (orderEdits.current.get(id) ?? 0) + 1;
    if (changesOrder) orderEdits.current.set(id, edit);
    const updated = await dbService.mutatePlaylist(id, latest => {
      if (latest.savedFrom) {
        const { pinnedAt, lastPlayedAt } = patch;
        if ('pinnedAt' in patch || 'lastPlayedAt' in patch) {
          return { ...latest, ...('pinnedAt' in patch && { pinnedAt }), ...('lastPlayedAt' in patch && { lastPlayedAt }) };
        }
        throw Error('Create a copy to edit this playlist.');
      }
      return { ...latest, ...patch, ...(patch.playback && { playback: { ...latest.playback, ...patch.playback } }), id, updatedAt: Date.now() };
    });
    if (!updated) return;
    setPlaylists(previous => previous.map(p => p.id === id ? updated : p));
    if (changesOrder) {
      const latest = await dbService.getPlaylist(id);
      if (!latest) return;
      const entries = await Promise.all(latest.trackIds.map(trackId => dbService.getTrack(trackId)));
      if (orderEdits.current.get(id) !== edit) return;
      const tracks = sortPlaylistTracks(entries.filter((track): track is Track => !!track), latest.playback?.sort, latest.customOrder);
      if (!remotePlaybackCommand({ action: 'playlistOrder', id, tracks })) playerEngine.setPlaylistOrder(id, tracks);
    }
  }, []);

  const deletePlaylist = useCallback((id: string) => removeLibraryItems('playlists', [id]), [removeLibraryItems]);

  const addTracksToPlaylist = useCallback(async (playlistId: string, ids: string[]) => {
    const updated = await dbService.mutatePlaylist(playlistId, playlist => {
      if (playlist.savedFrom) throw Error('Create a copy to edit this playlist.');
      const existing = new Set(playlist.trackIds);
      const additions = [...new Set(ids)].filter(id => !existing.has(id));
      return additions.length ? { ...playlist, trackIds: [...playlist.trackIds, ...additions], updatedAt: Date.now() }
        : playlist;
    });
    if (updated) setPlaylists(previous => previous.map(playlist => playlist.id === playlistId ? updated : playlist));
    return updated;
  }, []);

  const addTrackToPlaylist = useCallback(async (playlistId: string, trackId: string) => {
    if (!await addTracksToPlaylist(playlistId, [trackId])) return false;
    rememberSwipePlaylist(playlistId);
    return true;
  }, [addTracksToPlaylist]);

  const removeTrackFromPlaylist = useCallback(
    async (playlistId: string, trackId: string) => {
      const updated = await dbService.mutatePlaylist(playlistId, playlist => {
        if (playlist.savedFrom) throw Error('Create a copy to edit this playlist.');
        return { ...playlist, trackIds: playlist.trackIds.filter(id => id !== trackId), updatedAt: Date.now() };
      });
      if(updated)setPlaylists(previous=>previous.map(p=>p.id===playlistId?updated:p));
    },
    [playlists]
  );

  // Favorites
  const toggleFavorite = useCallback(
    async (trackId: string) => {
      const isFav = favorites.has(trackId);
      if (isFav) {
        await dbService.removeFavorite(trackId);
        setFavorites((prev) => {
          const next = new Set(prev);
          next.delete(trackId);
          return next;
        });
      } else {
        await dbService.addFavorite(trackId);
        setFavorites((prev) => {
          const next = new Set(prev);
          next.add(trackId);
          return next;
        });
      }
    },
    [favorites]
  );

  const isFavorite = useCallback(
    (trackId: string) => favorites.has(trackId),
    [favorites]
  );

  return (
    <AppContext.Provider
      value={{
        route,
        navigate,
        isOnline,
        recheckConnection: reconnectToServer,
        tracks,
        albums,
        artists,
        setArtistFollowing,
        playlists,
        editablePlaylists,
        playlistTrackIds,
        favorites,
        history,
        recentHistory,
        isLoadingLibrary,
        libraryError,
        refreshLibrary,
        addTracksToLibrary,
        saveLikedSong,
        saveAlbumToLibrary,
        removeAlbumFromLibrary,
        removeLibraryItems,
        ytResults,
        ytFilter,
        isSearchingYt,
        ytSearchError,
        searchYoutubeMusic,
        clearYtResults,
        playlistPickerTrack: playlistPicker?.track ?? null,
        playlistPickerAliases: playlistPicker?.aliases,
        setPlaylistPickerTrack,
        isCreatePlaylistOpen,
        createPlaylistInitialTrackId,
        openCreatePlaylist,
        closeCreatePlaylist,
        displayTracks,
        displayAlbums,
        displayArtists,
        displayPlaylists,
        isDownloaded,
        isDownloading,
        downloadTrack,
        removeDownload,
        downloadAlbum,
        removeAlbumDownload,
        downloadPlaylist,
        removePlaylistDownload,
        clearAllDownloads,
        storageInfo,
        refreshStorageInfo,
        requestPersistStorage,
        createPlaylist,
        updatePlaylist,
        deletePlaylist,
        addTracksToPlaylist,
        addTrackToPlaylist,
        removeTrackFromPlaylist,
        toggleFavorite,
        isFavorite,
      }}
    >
      {children}
    </AppContext.Provider>
  );
};

export function useApp() {
  const ctx = useContext(AppContext);
  if (!ctx) {
    throw new Error('useApp must be used within an AppProvider');
  }
  return ctx;
}
