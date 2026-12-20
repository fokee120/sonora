import {CustomPlaylistOrder} from '../components/playlist/CustomPlaylistOrder.js';
import { AiLauncher } from '../components/common/AiLauncher.js';
import { useAiSettings } from '../lib/aiSettings.js';
import { LIKED_PLAYLIST_ID, likedSongsPlaylist } from '../lib/likedSongs.js';
import {sortPlaylistTracks} from '../lib/playlistOrder.js';
import { playlistCoverId, readPlaylistCover } from '../lib/playlistCover.js';
import { formatCollectionDuration } from '../lib/collectionDuration.js';
import { ImportProgressAuto as ImportProgress } from '../components/playlist/ImportProgressAuto.js';
import { PlaylistTools } from '../components/playlist/PlaylistTools.js';
import { PlaylistSuggestions } from '../components/playlist/PlaylistSuggestions.js';
import { CopyPlaylistSheet } from '../components/playlist/CopyPlaylistSheet.js';
import { followedPlaylistOwner, refreshFollowedPlaylist } from '../lib/followedPlaylists.js';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { ArrowLeft, Play, Shuffle, Download, CheckCircle2, Trash2, Plus, Search, X, Loader2 } from 'lucide-react';
import { useApp } from '../context/AppContext.js';
import { usePlayer } from '../hooks/usePlayer.js';
import { TrackRow } from '../components/common/TrackRow.js';
import { PlaylistCover } from '../components/common/PlaylistCover.js';
import { Artwork } from '../components/common/Artwork.js';
import { Overlay } from '../components/common/Overlay.js';
import { notify } from '../components/common/ToastHost.js';
import { offlineManager } from '../lib/offline/OfflineManager.js';
import type { PlaylistSort, Track } from '../types/index.js';
import './playlist-detail.css';
import { ArrowDownCircle, ArrowDownUp, List, MoreHorizontal, Pause, Pin, Share, Music2 } from 'lucide-react';
import { useAppearance } from '../lib/appearance.js';
import { SpotifyAvatar, useSpotifyIdentity } from '../components/spotify/SpotifyShell.js';
import { SpotifyCollection, shareSonora } from '../components/spotify/SpotifyCollection.js';

export const PlaylistDetailView: React.FC<{ playlistId: string; reveal?: { trackId: string } }> = ({ playlistId, reveal }) => {
  const { playlists, tracks: allTracks, favorites, navigate, deletePlaylist, addTrackToPlaylist, removeTrackFromPlaylist, saveLikedSong, downloadTrack, downloadPlaylist, removePlaylistDownload, isOnline, updatePlaylist } = useApp();
  const { enabled: aiEnabled } = useAiSettings();
  const { playPlaylist, currentTrack, playlistId: activePlaylist, togglePlay, toggleShuffle, isPlaying, isLoading, shuffle } = usePlayer({progress:false,subscribeQueue:false});
  const coverInput = useRef<HTMLInputElement>(null);
  const spotify = useAppearance().style === 'spotify';
  const identity = useSpotifyIdentity(spotify);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [editOrder, setEditOrder] = useState(false);
  const [coverBusy, setCoverBusy] = useState(false);
  const [coverError, setCoverError] = useState('');
  const [showAddModal, setShowAddModal] = useState(false);
  const [showCopy, setShowCopy] = useState(false);
  const [showDelete, setShowDelete] = useState(false);
  const [searchFilter, setSearchFilter] = useState('');
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [, setRevision] = useState(0);
  useEffect(() => offlineManager.subscribe(() => setRevision(n => n + 1)), []);
  const tracksById = useMemo(() => new Map(allTracks.map(track => [track.id, track])), [allTracks]);
  const liked = playlistId === LIKED_PLAYLIST_ID;
  const [likedSort, setLikedSort] = useState<PlaylistSort>(() => {
    const saved = localStorage.getItem('sonora:liked-playlist-sort');
    return saved === 'date-old' || saved === 'artist' || saved === 'album' || saved === 'title' ? saved : 'date-new';
  });
  const playlist = liked ? likedSongsPlaylist(favorites) : playlists.find(p => p.id === playlistId);
  const shuffleActive = activePlaylist === playlistId ? shuffle : !!playlist?.playback?.shuffle;
  const followed = playlist?.savedFrom;
  useEffect(() => {
    if (isOnline && playlist?.savedFrom) void refreshFollowedPlaylist(playlist);
  }, [isOnline, playlistId, followed?.profileId, followed?.playlistId]);
  useEffect(() => {
    const track = reveal && tracksById.get(reveal.trackId);
    if (track && playlist?.trackIds.includes(track.id)) {
      setFilter(query => (track.title + ' ' + track.artist).toLowerCase().includes(query.toLowerCase()) ? query : '');
    }
  }, [reveal]);
  useEffect(() => { if (!liked && currentTrack && playlist?.trackIds.includes(currentTrack.id)) void updatePlaylist(playlistId, { lastPlayedAt: Date.now() }); }, [playlistId, currentTrack?.id]);
  if (!playlist) return <div className="empty-state"><h2>Playlist not found.</h2><p>It may have been removed from your library.</p><button className="action-button" onClick={() => navigate({ type: 'library' })}>Back to Library</button></div>;
  const playlistTracks = playlist.trackIds.map(id => tracksById.get(id)).filter((t): t is Track => !!t);
  const ownerName = followedPlaylistOwner(playlist);
  const sort = liked ? likedSort : followed ? 'date-old' : playlist.playback?.sort || 'date-new';
  const openOwner = () => navigate({ type: 'profile', id: followed?.profileId });
  const ordered = sortPlaylistTracks(playlistTracks,sort,playlist.customOrder);
  const shown = ordered.filter(t => (t.title + ' ' + t.artist).toLowerCase().includes(filter.toLowerCase()));
  const downloadProgress = offlineManager.getPlaylistDownloadProgress(playlist);
  const allDownloaded = downloadProgress.total > 0 && downloadProgress.completed === downloadProgress.total;
  const downloadingCount = downloadProgress.active;
  const downloadedCount = downloadProgress.completed;
  const downloadPinned = allDownloaded && playlist.keepDownloaded !== false;
  const failedCount = playlistTracks.filter(t => offlineManager.getDownloadState(t.id)?.status === 'failed').length;
  const duration = formatCollectionDuration(playlistTracks.reduce((n, t) => n + (t.duration || 0), 0));
  const play = (shuffle = playlist.playback?.shuffle ?? false) => {
    void playPlaylist(playlist.id,ordered,shuffle).catch(()=>notify('Couldn’t start this playlist. Try again.',true));
  };
  // When this playlist is already the playing context, the Shuffle control
  // only toggles shuffle — the current song keeps playing and the queue
  // continues from it. It must never restart the playlist from track one.
  const toggleCollectionShuffle = () => {
    if (activePlaylist === playlist.id && currentTrack && playlist.trackIds.includes(currentTrack.id)) toggleShuffle();
    else play(!shuffleActive);
  };
  const playlistTrackIds = showAddModal ? new Set(playlist.trackIds) : undefined;
  const candidateQuery = searchFilter.toLowerCase();
  const candidates = playlistTrackIds ? allTracks.filter(t => !playlistTrackIds.has(t.id) && (t.title + ' ' + t.artist).toLowerCase().includes(candidateQuery)) : [];
  const changeOrder = async (nextSort: PlaylistSort, customOrder?: string[]) => {
    if (liked) {
      localStorage.setItem('sonora:liked-playlist-sort', nextSort);
      setLikedSort(nextSort);
      return;
    }
    await updatePlaylist(playlist.id, { playback: { sort: nextSort }, ...(customOrder ? { customOrder } : {}) });
  };
  const renderSong=(track:Track,index:number)=><TrackRow key={track.id} track={track} index={index} tracksContext={shown} queueSource={{playlistId:playlist.id,tracks:ordered,shuffle:playlist.playback?.shuffle??false}} onPlay={()=>{if(activePlaylist===playlist.id&&currentTrack?.id===track.id)togglePlay();else void playPlaylist(playlist.id,ordered,playlist.playback?.shuffle??false,track).catch(()=>notify('Couldn’t start this song. Try again.',true));}} reason={playlist.estimatedMatches?.some(match => match.trackId === track.id) ? 'Estimated match · top search result' : undefined} onRemoveFromPlaylist={followed || liked ? undefined : () => removeTrackFromPlaylist(playlist.id, track.id)}/>;
  const downloadingLabel = liked ? (downloadingCount ? 'Cancel Liked Songs downloads' : allDownloaded ? 'Liked Songs available offline' : 'Download Liked Songs')
    : downloadingCount ? 'Cancel playlist downloads'
    : downloadPinned ? 'Remove playlist download' : allDownloaded ? 'Keep playlist downloaded' : 'Download playlist';
  const changeDownloads = async () => {
    try {
      if (liked) {
        if (downloadingCount) playlistTracks.forEach(track => offlineManager.cancelDownload(track.id));
        else for (const track of playlistTracks) if (!offlineManager.isTrackDownloaded(track.id)) await downloadTrack(track);
      } else if (downloadingCount) { offlineManager.cancelPlaylistDownloads(playlist); notify('Downloads cancelled'); }
      else if (downloadPinned) {
        await removePlaylistDownload(playlist);
        notify('The playlist stays available offline for 24 hours');
      } else {
        await downloadPlaylist(playlist);
        notify(allDownloaded ? 'Playlist download restored' : 'Playlist added to downloads');
      }
    } catch { notify('Couldn’t update downloads. Try again.', true); }
  };
  const sourceURL = playlist.source?.type === 'spotify' && /^[a-zA-Z0-9]+$/.test(playlist.source.id)
    ? 'https://open.spotify.com/playlist/' + playlist.source.id : undefined;
  const playbackActive = activePlaylist === playlist.id && (isPlaying || isLoading);
  const sortOptions = <>{!liked && <option value="custom">Custom order</option>}<option value="date-new">Date added · newest first</option><option value="date-old">Date added · oldest first</option><option value="artist">Artist</option><option value="album">Album name</option><option value="title">Title</option></>;
  const updateSort = (value: string) => {
    setEditOrder(false);
    void changeOrder(value as typeof sort).catch(() => notify('Couldn’t save the playlist order.', true));
  };
  const copyAction = followed && <button className="action-button" disabled={followed.unavailable} onClick={() => setShowCopy(true)}>
    <Plus size={17}/>Add to a playlist
  </button>;
  const cover = followed || liked ? <div className="playlist-cover-frame"><PlaylistCover playlist={playlist} tracks={allTracks} className="playlist-hero-cover"/></div>
    : <button className="playlist-cover-button" aria-label="Change playlist cover" title="Change playlist cover" disabled={coverBusy} onClick={() => coverInput.current?.click()}>
    <PlaylistCover playlist={playlist} tracks={allTracks} className="playlist-hero-cover"/>
  </button>;
  return <div id="playlist-detail-view" className="page-stack" data-liked-songs={liked || undefined}>
    {!spotify && <div className="flex items-center justify-between"><button className="text-button self-start" onClick={() => navigate({ type: 'library' })}><ArrowLeft size={17}/><span>Back</span></button>
      {aiEnabled && <AiLauncher playlistId={playlist.id}/>}
    </div>}
    <ImportProgress playlistId={playlist.id} renderHeader={spotifyAction => <>
    {spotify ? <SpotifyCollection title={playlist.title} cover={cover}
      tint={playlist.artworkUrl ? { id: playlistCoverId(playlist), artworkUrl: playlist.artworkUrl, original: true } : playlistTracks.find(track => track.artworkUrl)}
      back={() => navigate({ type: 'library' })} backLabel={liked ? 'Back to Library' : undefined} description={followed && !followed.ownerName ? undefined : playlist.description}
      meta={followed ? <button onClick={openOwner}>{ownerName}</button>
        : <button onClick={() => navigate({ type: 'profile' })}><SpotifyAvatar identity={identity}/>{identity.name}</button>}
      details={<><Music2 size={12}/>{playlistTracks.length} {playlistTracks.length === 1 ? 'song' : 'songs'}{duration ? ' · ' + duration : ''}</>}
      actions={<>
        <button className="player-icon" aria-label={downloadingLabel} title={downloadingLabel}
          disabled={!playlistTracks.length || liked && allDownloaded || (!isOnline && !allDownloaded && !downloadingCount)}
          onClick={() => void changeDownloads()}>
          {downloadingCount ? <Loader2 size={22} className="animate-spin"/> : downloadPinned ? <CheckCircle2 size={22}/> : <ArrowDownCircle size={22}/>}
        </button>
        {!liked && <>
          <button className="player-icon" aria-label="Share playlist" onClick={() => void shareSonora(playlist.title, sourceURL)}><Share size={22}/></button>
          <button className="player-icon" aria-label="Playlist options" onClick={() => setOptionsOpen(true)}><MoreHorizontal size={24}/></button>
        </>}
        <span className="spotify-action-spacer"/>
        <button className="player-icon" aria-label={liked ? 'Shuffle Liked Songs' : 'Shuffle playlist'} aria-pressed={shuffleActive} disabled={!playlistTracks.length}
          onClick={toggleCollectionShuffle}><Shuffle size={24}/></button>
        <button className="spotify-play-circle" aria-label={playbackActive ? (isLoading ? 'Cancel loading' : liked ? 'Pause Liked Songs' : 'Pause playlist') : liked ? 'Play Liked Songs' : 'Play playlist'} disabled={!playlistTracks.length}
          onClick={() => playbackActive ? togglePlay() : play()}>
          {isLoading && playbackActive ? <Loader2 size={23} className="animate-spin"/> : playbackActive ? <Pause size={23} fill="currentColor"/> : <Play size={23} fill="currentColor"/>}
        </button>
      </>}
      tools={<>{aiEnabled && <AiLauncher playlistId={playlist.id}/>} {followed ? copyAction : <>
        <button className="spotify-pill" onClick={() => setShowAddModal(true)}><Plus size={17}/>Add</button>
        {!liked && <button className="spotify-pill" disabled={!playlistTracks.length} onClick={() => {
          setFilter('');
          if (sort === 'custom') setEditOrder(true);
          else void changeOrder('custom', ordered.map(track => track.id)).then(() => setEditOrder(true)).catch(() => notify('Couldn’t save the playlist order.', true));
        }}><List size={16}/>Edit</button>}
        <label className="spotify-pill spotify-sort-pill"><ArrowDownUp size={15}/>Sort<select aria-label="Sort playlist" value={sort} onChange={event => updateSort(event.target.value)}>{sortOptions}</select></label>
        {!liked && <PlaylistTools playlist={playlist} detailsLabel="Name & details" showPin={false}/>}
        {playlist.source?.type === 'spotify' && spotifyAction}
      </>}</>}
    /> : <div className="collection-hero playlist-detail-hero">
      <div className="playlist-detail-toolbar" role="group" aria-label="Playlist actions">
        {followed ? copyAction : <>
          {!liked && <PlaylistTools playlist={playlist}/>}
          <button className="player-icon" aria-label="Add songs" title="Add songs" onClick={() => setShowAddModal(true)}><Plus size={20}/></button>
          {spotifyAction}
        </>}
        {!liked && <button className="player-icon" title={followed ? "Remove from Library" : "Delete playlist"} aria-label={followed ? "Remove from Library" : "Delete playlist"} onClick={() => { setError(''); setShowDelete(true); }}><Trash2 size={18}/></button>}
        {playlistTracks.length > 0 && <button className="player-icon ml-auto"
          aria-label={downloadingCount ? downloadingLabel + ', ' + downloadedCount + ' of ' + downloadProgress.total + ' complete' : downloadingLabel}
          title={downloadingLabel} disabled={!isOnline && !allDownloaded && !downloadingCount} onClick={() => void changeDownloads()}>
          {downloadingCount ? <Loader2 className="animate-spin" size={19}/> : downloadPinned ? <CheckCircle2 size={19}/> : <Download size={19}/>}
        </button>}
      </div>
      {cover}

      <div className="playlist-detail-copy">
        <h1>{playlist.title}</h1>
        {followed && <button className="text-button self-start" onClick={openOwner}>{ownerName}</button>}
        {playlist.description && (!followed || followed.ownerName) && <p className="text-sm leading-relaxed">{playlist.description}</p>}
        <p className="playlist-detail-stats">{playlistTracks.length} {playlistTracks.length === 1 ? 'song' : 'songs'}{duration ? ' · ' + duration : ''}</p>
      </div>
      <div className="playlist-detail-playback">
        <button className="primary-button" disabled={!playlistTracks.length} onClick={() => play()}><Play size={17} fill="currentColor"/>Play</button>
        <button className="action-button" disabled={!playlistTracks.length} aria-pressed={shuffleActive} onClick={toggleCollectionShuffle}><Shuffle size={17}/>Shuffle</button>
      </div>
    </div>}
      {!followed && !liked && <input ref={coverInput} className="sr-only" tabIndex={-1} aria-label="Playlist cover photo" type="file" accept="image/*" onChange={async event => {
        const file = event.target.files?.[0]; event.target.value = ''; if (!file) return;
        setCoverBusy(true); setCoverError('');
        try { const artworkUrl = await readPlaylistCover(file); if(!artworkUrl)return; await updatePlaylist(playlist.id, {artworkUrl}); notify('Playlist cover updated'); }
        catch (reason) { setCoverError(reason instanceof Error ? reason.message : 'Couldn’t save that photo.'); }
        finally { setCoverBusy(false); }
      }}/>}
    {coverError && <p role="alert" className="text-sm text-rose-300">{coverError}</p>}
    {downloadingCount > 0 && <div className="playlist-offline-status">
      <div className="playlist-download-progress" role="progressbar" aria-label="Playlist download progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Number((downloadProgress.fraction*100).toFixed(2))} aria-valuetext={downloadProgress.completed+' of '+downloadProgress.total+(downloadProgress.total === 1 ? ' song saved' : ' songs saved')}><span style={{width:(downloadProgress.fraction*100)+'%'}}/></div>
    </div>}
    {failedCount > 0 && <p role="alert" className="text-sm text-rose-300">{failedCount} downloads couldn’t finish. Tap the download icon to retry.</p>}
    {spotify && <Overlay isOpen={optionsOpen} onClose={() => setOptionsOpen(false)} label="Playlist options" variant="picker">
      <div className="spotify-menu">
        <strong>{playlist.title}</strong>
        {playlist.source?.type !== 'spotify' && spotifyAction}
        <button onClick={() => {
          setOptionsOpen(false);
          void updatePlaylist(playlist.id, { pinnedAt: playlist.pinnedAt ? undefined : Date.now() })
            .then(() => notify(playlist.pinnedAt ? 'Playlist unpinned' : 'Playlist pinned'))
            .catch(() => notify('Couldn’t update playlist.', true));
        }}><Pin size={20}/>{playlist.pinnedAt ? 'Unpin' : 'Pin'} playlist</button>
        <button onClick={() => { setOptionsOpen(false); setError(''); setShowDelete(true); }}><Trash2 size={20}/>{followed ? 'Remove from Library' : 'Delete playlist'}</button>
      </div>
    </Overlay>}
    </>}/>
    <section className="section-stack">
      {!spotify && !followed && <>
        <div className="section-heading"><h2>Tracks</h2><button className="text-button" onClick={() => setShowAddModal(true)}><Plus size={16}/>Add songs</button></div>
        <label className="playlist-sort">Sort by<select aria-label="Sort playlist" value={sort} onChange={event => updateSort(event.target.value)}>{sortOptions}</select></label>
      </>}
      {playlistTracks.length > 8 && <div className="search-field compact-search playlist-filter"><Search size={18}/><input aria-label="Find in playlist" placeholder="Find in this playlist…" value={filter} onChange={e => setFilter(e.target.value)}/>{filter && <button aria-label="Clear playlist filter" onClick={() => setFilter('')}><X size={16}/></button>}</div>}
      {followed?.unavailable ? <div className="empty-state"><h2>This playlist is unavailable</h2><p>It may be private or removed.</p></div>
        : followed && !playlistTracks.length ? <div className="empty-state"><p>No songs in this playlist yet.</p></div>
        : !playlistTracks.length ? <div className="empty-state"><h2>Start with a song.</h2><p>Build a little world of your own.</p><button className="action-button" onClick={() => setShowAddModal(true)}><Plus size={16}/>Add saved songs</button><button className="text-button" onClick={() => navigate({ type: 'search' })}>Find something new</button></div> : !shown.length ? <div className="empty-state"><p>No songs match “{filter}”.</p></div> : <div>{sort==='custom'&&!filter?<CustomPlaylistOrder editFromHeader={spotify && editOrder} onDone={() => setEditOrder(false)} tracks={shown} renderTrack={renderSong} onSave={ids=>changeOrder('custom',ids)}/>:<div className="song-list">{shown.map(renderSong)}</div>}</div>}
    </section>
    {!followed && !liked && <PlaylistSuggestions playlist={playlist}/>}
    {followed && showCopy && <CopyPlaylistSheet playlist={playlist} onClose={() => setShowCopy(false)}/>}
    <Overlay isOpen={showAddModal} onClose={() => setShowAddModal(false)} label="Add Songs to Playlist"><div className="p-5 section-stack"><header className="section-heading"><div><p className="eyebrow">BUILD YOUR PLAYLIST</p><h2>Add songs</h2></div><button className="player-icon" aria-label="Close add songs" onClick={() => setShowAddModal(false)}><X size={22}/></button></header><div className="search-field"><Search size={18}/><input aria-label="Filter saved songs" placeholder="Filter songs by title or artist…" value={searchFilter} onChange={e => setSearchFilter(e.target.value)}/></div><div className="add-candidates">{candidates.length ? candidates.map(track => <div key={track.id} className="add-song-row"><Artwork track={track}/><span><strong>{track.title}</strong><small>{track.artist}</small></span><button className="player-icon" aria-label={'Add ' + track.title} onClick={async () => { try { if (liked) await saveLikedSong(track); else await addTrackToPlaylist(playlist.id, track.id); notify('Added to ' + playlist.title); } catch { notify('Couldn’t add this song. Try again.', true); } }}><Plus size={21}/></button></div>) : <div className="empty-state"><p>{allTracks.length ? 'No more matching songs to add.' : 'Discover some songs to start your collection.'}</p><button className="action-button" onClick={() => { setShowAddModal(false); navigate({ type: 'search' }); }}>Search music</button></div>}</div></div></Overlay>
    <Overlay isOpen={!liked && showDelete} onClose={() => !busy && setShowDelete(false)} label={followed ? "Remove followed playlist" : "Delete playlist"}><div className="p-6 section-stack"><h2 className="text-xl font-semibold">{followed ? "Remove" : "Delete"} “{playlist.title}”?</h2><p className="text-sm text-zinc-400 leading-relaxed">This removes the playlist from your library. Your songs and downloads stay saved.</p>{error && <p role="alert">{error}</p>}<div className="flex gap-3 justify-end"><button className="action-button" disabled={busy} onClick={() => setShowDelete(false)}>Keep playlist</button><button className="action-button text-rose-300" disabled={busy} onClick={async () => { setBusy(true); try { await deletePlaylist(playlist.id); setShowDelete(false); navigate({ type: 'library' }); notify(followed ? 'Playlist removed from Library' : 'Playlist deleted'); } catch { setError('Couldn’t delete this playlist. Try again.'); } finally { setBusy(false); } }}>{busy ? 'Removing…' : followed ? 'Remove from Library' : 'Delete playlist'}</button></div></div></Overlay>
  </div>;
};
