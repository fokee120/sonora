import { GothamScene } from '../components/common/Gotham.js';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {usePlayer} from '../hooks/usePlayer.js';
import { LIKED_PLAYLIST_ID, likedSongsPlaylist } from '../lib/likedSongs.js';
import {sortPlaylistTracks} from '../lib/playlistOrder.js';
import {notify} from '../components/common/ToastHost.js';
import { Play, Pause, Shuffle, Loader2, Plus, Mic, ListMusic, Heart, Pin, Search, ArrowDownUp, Disc3, Check, X } from 'lucide-react';
import { useApp } from '../context/AppContext.js';
import { followedPlaylistOwner } from '../lib/followedPlaylists.js';
import { TrackRow } from '../components/common/TrackRow.js';
import { Overlay } from '../components/common/Overlay.js';
import { useLibraryLongPress } from '../hooks/useLibraryLongPress.js';
import type { Track, LibraryTab } from '../types/index.js';
import { PlaylistCover } from '../components/common/PlaylistCover.js';
import { AlbumCards } from '../components/common/CatalogCards.js';
import { Grid2X2, LayoutList } from 'lucide-react';
import { audioCache } from '../lib/offline/AudioCache.js';
import { findPlaylistSuggestions, playlistArtistSeeds } from '../lib/playlistRecommendations.js';
import { AiLauncher } from '../components/common/AiLauncher.js';
import { useAiSettings } from '../lib/aiSettings.js';
import { useAppearance } from '../lib/appearance.js';
import { SpotifyProfileButton, useSpotifyIdentity } from '../components/spotify/SpotifyShell.js';
import { useFollowedPodcasts } from '../lib/podcasts.js';
import { PodcastShowList } from './PodcastsView.js';
import { LibraryArtists } from './LibraryArtists.js';

const tabLabels: Record<LibraryTab, string> = { playlists: 'Playlists', songs: 'Songs', albums: 'Albums', podcasts: 'Podcasts', artists: 'Artists' };

export const LibraryView: React.FC = () => {
  const { route, displayTracks, displayPlaylists, displayAlbums, favorites, isOnline, isDownloaded, navigate, openCreatePlaylist, createPlaylist, addTracksToLibrary, removeLibraryItems } = useApp();
  const {playPlaylist,playlistId:activePlaylist,isPlaying,isLoading,togglePlay}=usePlayer({ progress: false, subscribeQueue: false });
  const [tab, setTab] = useState<LibraryTab>('playlists');
  const [selection, setSelection] = useState<Set<string> | null>(null);
  const selecting = selection !== null;
  const [action, setAction] = useState<'merge' | 'remove' | null>(null);
  const [mergeTitle, setMergeTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const actionInProgress = useRef(false);
  const hold = useLibraryLongPress(id => setSelection(new Set([id])), selection !== null);
  const [filter, setFilter] = useState('');
  const followedPodcasts = useFollowedPodcasts();
  useEffect(() => {
    if (route.type === 'library' && route.tab) {
      setTab(route.tab === 'downloads' ? 'songs' : route.tab);
      setSelection(null);
    }
  }, [route]);
  const { enabled: aiEnabled } = useAiSettings();
  const style = useAppearance().style;
  const spotify = style === 'spotify';
  const [albumSort, setAlbumSort] = useState<'recent' | 'artist' | 'title'>(() => {
    const saved = localStorage.getItem('sonora:album-sort');
    return saved === 'artist' || saved === 'title' ? saved : 'recent';
  });
  const gotham = style === 'gotham';
  const identity = useSpotifyIdentity(spotify);
  const [findLibrary, setFindLibrary] = useState(false);
  const [grid, setGrid] = useState(() => (localStorage.getItem('sonora:library-layout') ?? localStorage.getItem('sonora:spotify-library-layout')) === 'grid');
  const canToggleLayout = tab === 'playlists' || tab === 'podcasts' || (spotify && tab === 'albums');
  const filterInput = useRef<HTMLInputElement>(null);
  const [sort, setSort] = useState(() => localStorage.getItem('playlist-sort') || 'recent');
  const orderedPlaylists = [...displayPlaylists].sort((a,b) => Number(!!b.pinnedAt)-Number(!!a.pinnedAt) || (a.pinnedAt && b.pinnedAt ? b.pinnedAt-a.pinnedAt : sort === 'alphabetical' ? a.title.localeCompare(b.title) : (b.lastPlayedAt || b.updatedAt)-(a.lastPlayedAt || a.updatedAt)));
  const userPlaylists = orderedPlaylists.filter(playlist => playlist.id !== LIKED_PLAYLIST_ID);
  const firstUnpinned = userPlaylists.findIndex(playlist => !playlist.pinnedAt);
  const likedIndex = spotify ? 0 : firstUnpinned < 0 ? userPlaylists.length : firstUnpinned;
  const libraryPlaylists = [...userPlaylists.slice(0, likedIndex), likedSongsPlaylist(favorites), ...userPlaylists.slice(likedIndex)];
  const sorted = libraryPlaylists.filter(playlist => playlist.title.toLowerCase().includes(filter.toLowerCase()));
  const suggestionPlan = JSON.stringify(orderedPlaylists.filter(playlist => !playlist.savedFrom && playlist.trackIds.length)
    .map(playlist => [playlist.id, playlist.trackIds, playlistArtistSeeds(playlist, displayTracks)]));
  useEffect(() => {
    const controller = new AbortController();
    audioCache.setPlaylistOrder(orderedPlaylists.map(playlist => playlist.id));
    if (!isOnline || !orderedPlaylists.length) return;
    const start = setTimeout(async () => {
      try {
        for (const playlist of orderedPlaylists) {
          controller.signal.throwIfAborted();
          if (playlist.savedFrom || !playlist.trackIds.length) continue;
          const artists = playlistArtistSeeds(playlist, displayTracks);
          if (!artists.length) continue;
          const { items } = await findPlaylistSuggestions(playlist, displayTracks, { artists, online: true, signal: controller.signal });
          controller.signal.throwIfAborted();
          audioCache.enqueue(items.slice(0, 4), audioCache.playlistPriority(playlist.id));
        }
      } catch { /* A new library order replaces the running plan. */ }
    }, 2500);
    return () => { clearTimeout(start); controller.abort(); };
  }, [suggestionPlan, isOnline]);
  const librarySongs = displayTracks.filter(track => track.source !== 'podcast');
  const matchingSongs = librarySongs.filter(track => (track.title + ' ' + track.artist).toLowerCase().includes(filter.toLowerCase()));
  const playableSongs = isOnline ? matchingSongs : matchingSongs.filter(track => isDownloaded(track.id));
  const songs = isOnline ? matchingSongs : [...playableSongs, ...matchingSongs.filter(track => !isDownloaded(track.id))];
  const albums = [...displayAlbums]
    .filter(album => (album.title + ' ' + album.artist).toLowerCase().includes(filter.toLowerCase()))
    .sort((a, b) => {
      const byTitle = a.title.localeCompare(b.title, undefined, { sensitivity: 'base' });
      const byArtist = a.artist.localeCompare(b.artist, undefined, { sensitivity: 'base' });
      if (albumSort === 'artist') return byArtist || byTitle;
      if (albumSort === 'title') return byTitle || byArtist;
      return (b.savedAt || 0) - (a.savedAt || 0) || byTitle || byArtist;
    });
  const podcasts = followedPodcasts.filter(show => (show.title + ' ' + show.publisher).toLowerCase().includes(filter.toLowerCase()));
  const counts = { playlists: libraryPlaylists.length, songs: librarySongs.length, albums: displayAlbums.length, podcasts: followedPodcasts.length, artists: 0 };
  const selectable = tab === 'playlists' || tab === 'albums';
  const libraryKind = tab === 'albums' ? 'albums' : 'playlists';
  const selectedIds = [...(selection ?? [])].filter(id => (
    (libraryKind === 'albums' ? displayAlbums : libraryPlaylists).some(item => item.id === id)
  ));
  const canRemoveSelection = selectedIds.length > 0 && !selectedIds.includes(LIKED_PLAYLIST_ID);
  const itemName = libraryKind === 'albums' ? 'album' : 'playlist';
  const selectedLabel = selectedIds.length + ' ' + itemName + (selectedIds.length === 1 ? '' : 's');

  const toggle = (id: string) => setSelection(previous => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const closeAction = () => { if (!actionInProgress.current) setAction(null); };
  const openAction = (next: 'merge' | 'remove') => {
    setActionError('');
    if (next === 'merge') setMergeTitle(libraryKind === 'albums' ? 'Merged albums' : 'Merged playlists');
    setAction(next);
  };
  const trackById = useMemo(() => new Map<string, Track>(displayTracks.map(track => [track.id, track])), [displayTracks]);
  const tracksForPlaylist = (ids: string[]) => ids.flatMap<Track>(id => {
    const track = trackById.get(id);
    return track ? [track] : [];
  });

  const applySelection = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!action || !selectedIds.length || actionInProgress.current) return;
    if (action === 'merge' && (selectedIds.length < 2 || !mergeTitle.trim())) return;
    if (action === 'remove' && !canRemoveSelection) return;
    actionInProgress.current = true;
    setBusy(true);
    setActionError('');
    try {
      if (action === 'remove') {
        await removeLibraryItems(libraryKind, selectedIds);
        notify('Removed ' + selectedLabel);
      } else {
        const ids = new Set<string>();
        const missingAlbumsTracks = new Map<string, Track>();
        for (const id of selectedIds) {
          if (libraryKind === 'albums') {
            const album = displayAlbums.find(item => item.id === id);
            if (!album) continue;
            const songs = album.tracks?.length ? album.tracks : displayTracks.filter(track =>
              (track.albumId && [track.albumId, 'catalog:' + track.albumId].includes(id))
              || (track.album === album.title && track.artist === album.artist)
            );
            for (const track of songs) {
              ids.add(track.id);
              if (!trackById.has(track.id)) missingAlbumsTracks.set(track.id, track);
            }
          } else {
            const playlist = libraryPlaylists.find(item => item.id === id);
            if (!playlist) continue;
            const ordered = sortPlaylistTracks(tracksForPlaylist(playlist.trackIds), playlist.playback?.sort, playlist.customOrder);
            for (const track of ordered) ids.add(track.id);
            for (const trackId of playlist.trackIds) ids.add(trackId);
          }
        }
        await addTracksToLibrary([...missingAlbumsTracks.values()]);
        const merged = await createPlaylist(mergeTitle, undefined, [...ids], { sort: 'date-old' });
        setTab('playlists');
        setFilter('');
        navigate({ type: 'playlist', id: merged.id });
      }
      setAction(null);
      setSelection(null);
    } catch {
      setActionError(action === 'merge' ? 'Couldn’t merge these items. Try again.' : 'Couldn’t remove these items. Try again.');
    } finally {
      actionInProgress.current = false;
      setBusy(false);
    }
  };

  const filters = <div role="tablist" aria-label="Library categories" className={gotham ? "library-tabs noir-library-tabs" : "segmented-tabs library-tabs"} data-active-tab={tab}>{!gotham && <span className="library-tab-indicator" aria-hidden="true" />}{(Object.keys(tabLabels) as LibraryTab[]).map(value => <button key={value} role="tab" aria-selected={tab === value} onClick={() => { setTab(value); navigate({ type: 'library', tab: value }); setFilter(''); setSelection(null); }}><span>{tabLabels[value]}</span></button>)}</div>;
  return <div id="library-view" className="page-stack" data-selecting={selecting || undefined} data-spotify-grid={spotify && grid || undefined} data-library-grid={canToggleLayout && grid || undefined}>
    {spotify ? <header className="spotify-sticky spotify-library-header">
      <div><SpotifyProfileButton identity={identity}/><h1>Your Library</h1>
        {aiEnabled && !selecting && <AiLauncher/>}
        {tab !== 'artists' && <button className="player-icon" aria-label="Search your library" aria-expanded={findLibrary} onClick={() => {
          setFindLibrary(!findLibrary); if (findLibrary) setFilter(''); else requestAnimationFrame(() => filterInput.current?.focus());
        }}><Search size={23}/></button>}
        <button className="player-icon" aria-label="New playlist" onClick={() => openCreatePlaylist()}><Plus size={26}/></button>
      </div>
      <div>{filters}</div>
      {findLibrary && tab !== 'artists' && <div className="search-field compact-search"><Search size={18}/><input ref={filterInput} type="search" aria-label={'Filter ' + tab} placeholder="Find in Your Library" value={filter} onChange={event => setFilter(event.target.value)}/></div>}
    </header> : <>
      <header className="page-heading">
        {gotham && <>
          <GothamScene venue="shop"/>
          <span className="noir-library-blur" aria-hidden="true">
            <span className="noir-library-blur-scene"><GothamScene venue="shop"/></span>
          </span>
        </>}
        <div>{gotham && <p className="eyebrow">The record shop</p>}<h1>Library</h1></div>
        <div className="flex items-center gap-2 library-browse-control" inert={selecting} aria-hidden={selecting || undefined}>
          {aiEnabled && !selecting && <AiLauncher/>}
          <button className="player-icon outlined-icon" aria-label="New playlist" title="New playlist" onClick={() => openCreatePlaylist()}><Plus size={22} /></button>
        </div>
        {gotham && filters}
      </header>
      {!gotham && filters}
    </>}
    <div key={tab} {...(selectable ? hold : {})} onKeyDown={event => { if (selection && event.key === 'Escape') setSelection(null); }} role="tabpanel" aria-label={tabLabels[tab]} className={'library-panel library-panel-' + tab + ' section-stack'}>
      {tab !== 'artists' && <div className="library-toolbar-slot">
      {selectable && <div className="library-selection-toolbar" role="group" aria-label="Selection actions" inert={!selecting} aria-hidden={!selecting || undefined}>
        <span className="collection-count" aria-live="polite">{selectedIds.length} selected</span>
        <button className="text-button library-remove-selection" disabled={!canRemoveSelection} onClick={() => openAction('remove')}>Remove {selectedIds.length === 1 ? itemName : libraryKind}</button>
        <button className="action-button" disabled={selectedIds.length < 2} onClick={() => openAction('merge')}>Merge</button>
        <button className="player-icon" aria-label="Cancel selection" onClick={() => setSelection(null)}><X size={18} /></button>
      </div>}
      <div className="library-toolbar" inert={selecting} aria-hidden={selecting || undefined}>
        <span className="collection-count">{counts[tab]} {counts[tab] === 1 ? tab.slice(0, -1) : tab}</span>
        {tab === 'playlists' && <label className="sort-control">
          <ArrowDownUp size={14} />
          <select aria-label="Sort playlists" value={sort} onChange={e => {
            setSort(e.target.value);
            localStorage.setItem('playlist-sort', e.target.value);
          }}>
            <option value="recent">{spotify ? 'Recents' : 'Recent'}</option>
            <option value="alphabetical">Alphabetical</option>
          </select>
        </label>}
        {tab === 'albums' && <label className="sort-control">
          <ArrowDownUp size={14}/>
          <select aria-label="Sort albums" value={albumSort} onChange={event => {
            const sort = event.target.value as typeof albumSort;
            setAlbumSort(sort);
            localStorage.setItem('sonora:album-sort', sort);
          }}>
            <option value="recent">Recent</option>
            <option value="artist">Artist name</option>
            <option value="title">Album name</option>
          </select>
        </label>}
        {canToggleLayout && <button className="player-icon library-layout-toggle"
          aria-label={grid ? 'Show list view' : 'Show grid view'} onClick={() => {
            setGrid(!grid);
            localStorage.setItem('sonora:library-layout', grid ? 'list' : 'grid');
          }}>
          {grid ? <LayoutList size={19}/> : <Grid2X2 size={19}/>}
        </button>}
      </div>
      </div>}
      {!spotify && (tab === 'songs' || counts[tab] > 5) && <div className="search-field compact-search"><Search size={18} /><input aria-label={'Filter ' + tab} placeholder={'Find in your ' + tab + '…'} value={filter} onChange={e => setFilter(e.target.value)} /></div>}
      {tab === 'playlists' ? <>
        {!orderedPlaylists.length && !favorites.size && !filter && <div className="empty-state"><span className="empty-icon"><ListMusic size={28} /></span><h2>A place for every mood.</h2><p>Make a playlist from scratch or bring your favorites with you.</p><button className="primary-button" onClick={() => openCreatePlaylist()}><Plus size={17} />Create a playlist</button></div>}
        <div className="playlist-library-list">{sorted.map(playlist => {
          const active=activePlaylist===playlist.id;
          const available = tracksForPlaylist(playlist.trackIds);
          const selected = selection?.has(playlist.id);
          return <div key={playlist.id} className="playlist-library-row" data-playlist-id={playlist.id} data-library-selected={selected}>
            <button className="playlist-library-open" data-library-selection-id={playlist.id} aria-pressed={selected} aria-label={playlist.id === LIKED_PLAYLIST_ID ? playlist.title : undefined} onClick={() => selection ? toggle(playlist.id) : navigate({ type: 'playlist', id: playlist.id })}><PlaylistCover playlist={playlist} tracks={displayTracks} className="playlist-row-art"/><span className="min-w-0 text-left"><strong className="block truncate">{playlist.title}</strong><small>{!!playlist.pinnedAt&&<Pin size={12}/>}Playlist · {playlist.id === LIKED_PLAYLIST_ID ? playlist.trackIds.length + (playlist.trackIds.length === 1 ? ' song' : ' songs') : followedPlaylistOwner(playlist) ?? (spotify ? identity.name : playlist.trackIds.length + (playlist.trackIds.length === 1 ? ' song' : ' songs'))}{playlist.playback?.shuffle&&<Shuffle size={12} aria-label="Shuffle enabled"/>}</small></span><span className="library-selection-check playlist-selection-mark" data-selected={selected} aria-hidden="true"><Check size={15}/></span></button>
            <button className="player-icon playlist-quick-play library-browse-control" inert={selecting} aria-hidden={selecting || undefined} aria-label={(active&&isLoading?'Cancel loading ':active&&isPlaying?'Pause ':'Play ')+playlist.title} disabled={!available.length} onClick={()=>{if(active){togglePlay();return;}void playPlaylist(playlist.id,sortPlaylistTracks(available,playlist.savedFrom ? 'date-old' : playlist.playback?.sort,playlist.customOrder),playlist.playback?.shuffle??false).catch(()=>notify('Couldn’t start this playlist. Try again.',true));}}>{active&&isLoading?<Loader2 size={20} className="animate-spin"/>:active&&isPlaying?<Pause size={20} fill="currentColor"/>:<Play size={20} fill="currentColor"/>}</button>
          </div>;
        })}</div>
        {!!filter && !sorted.length && <div className="empty-state"><p>No playlists match “{filter}”.</p></div>}
      </> : tab === 'albums' ? (
        albums.length ? <AlbumCards fromLibrary albums={albums.map(album => ({ ...album, browseId: album.id }))} selection={selection ? { ids: selection, toggle } : undefined} /> :
        <div className="empty-state"><Disc3 size={27} />
          <h2>{filter ? 'No matching albums' : 'Save your favorite albums'}</h2>
          <p>{filter ? 'Try another album or artist.' : 'Open an album and choose Save to Library.'}</p>
          {!filter && <button className="action-button" onClick={() => navigate({ type: 'search' })}>Search music</button>}
        </div>
      ) : tab === 'artists' ? <LibraryArtists active={route.type === 'library'}/> : tab === 'podcasts' ? (
        podcasts.length ? <PodcastShowList shows={podcasts} from="library" /> :
          <div className="empty-state"><Mic size={27}/><h2>{filter ? 'No matching podcasts' : 'Follow your favorite podcasts'}</h2>
            {!filter && <button className="action-button" onClick={() => navigate({ type: 'search', category: 'podcasts' })}>Find podcasts</button>}
          </div>
      ) : <>
        <button className="liked-collection" onClick={() => navigate({ type: 'playlist', id: LIKED_PLAYLIST_ID })}><span className="shortcut-icon favorite-icon"><Heart size={22} fill="currentColor" /></span><span><strong>Liked songs</strong><small>All your favorites, together</small></span></button>
        {!isOnline && !!songs.length && <p className="artist-discovery-note">Downloaded songs appear first and can play offline.</p>}
        {!songs.length ? <div className="empty-state"><Search size={25} /><h2>{filter ? 'Nothing here yet' : 'Keep your favorites close.'}</h2><p>{filter ? 'Try a different song or artist.' : 'Songs you play, save, or download appear here.'}</p>{!filter && <button className="action-button" onClick={() => navigate({ type: 'search' })}>Discover music</button>}</div> : <div className="song-list">{songs.map((track, index) => <TrackRow key={track.id} track={track} index={index} tracksContext={playableSongs} />)}</div>}
      </>}
    </div>
    <Overlay isOpen={!!action} onClose={closeAction} label={action === 'remove' ? 'Remove from Library' : 'Merge ' + libraryKind}>
      <form className="p-5 section-stack" onSubmit={applySelection}>
        <h2 className="text-xl font-semibold">{action === 'remove' ? 'Remove ' + selectedLabel + '?' : 'Merge ' + selectedLabel}</h2>
        {action === 'remove' ? <p className="text-sm text-zinc-400">Your songs and downloads will stay saved.</p> :
          <label className="grid gap-2 text-sm">New playlist name<input className="settings-input" value={mergeTitle} onChange={event => setMergeTitle(event.target.value)} disabled={busy} /></label>}
        {actionError && <p role="alert">{actionError}</p>}
        <div className="flex justify-end gap-3">
          <button type="button" className="action-button" disabled={busy} onClick={closeAction}>Cancel</button>
          <button type="submit" className={action === 'remove' ? 'action-button text-rose-300' : 'primary-button'}
            disabled={busy || !selectedIds.length || (action === 'merge' && (selectedIds.length < 2 || !mergeTitle.trim()))}>{action === 'remove' ? 'Remove' : 'Merge'}</button>
        </div>
      </form>
    </Overlay>
  </div>;
};
