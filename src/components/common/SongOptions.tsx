import React, {useState} from 'react';
import {Download, Heart, ListPlus, Play, Plus, Share2, Trash2, X} from 'lucide-react';
import type {QueueSource, Track} from '../../types/index.js';
import {useApp} from '../../context/AppContext.js';
import {usePlayer} from '../../hooks/usePlayer.js';
import {offlineManager} from '../../lib/offline/OfflineManager.js';
import {playUiSound} from '../../lib/uiFeedback.js';
import {shareSong} from '../../lib/shareSong.js';
import {albumRoute, artistRoute} from '../../lib/ytmusic/catalog.js';
import {isYoutubeTrack} from '../../lib/ytmusic/youtubeMusic.js';
import {Artwork} from './Artwork.js';
import {Overlay} from './Overlay.js';
import {notify} from './ToastHost.js';

export function SongOptions({track, onClose, onSelect, onRemoveFromPlaylist, queueSource, playlistAliases, playable = true}: {
  track: Track; onClose: () => void; onSelect?: () => void; onRemoveFromPlaylist?: () => Promise<void>;
  queueSource?: QueueSource; playable?: boolean; playlistAliases?: readonly string[];
}) {
  const {navigate, addTracksToLibrary, toggleFavorite, isFavorite, isDownloaded, isDownloading,
    downloadTrack, removeDownload, setPlaylistPickerTrack, isOnline} = useApp();
  const {playNext, addToQueue} = usePlayer({progress:false, subscribeQueue:false});
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState(false);
  const favorite = isFavorite(track.id);
  const downloaded = isDownloaded(track.id);
  const downloading = isDownloading(track.id);
  const downloadState = offlineManager.getDownloadState(track.id);
  const option = 'w-full flex items-center px-2.5 rounded-lg hover:bg-white/10';

  async function toggleDownload() {
    if (downloading) {
      offlineManager.cancelDownload(track.id);
      notify('Download cancelled');
    } else {
      playUiSound(downloaded ? 'toggle' : 'download');
      try {
        if (downloaded) await removeDownload(track.id);
        else await downloadTrack(track);
        notify(downloaded ? 'Download removed' : 'Added to downloads');
      } catch { notify('Could not update this download. Try again.', true); }
    }
    onClose();
  }

  return <Overlay isOpen onClose={onClose} label={'Options for ' + track.title}>
    <div className="song-menu-actions w-full p-5 space-y-1 text-sm text-zinc-200" onClick={event => event.stopPropagation()}>
      <header className="song-menu-header">
        <Artwork track={track}/>
        <div><strong>{track.title}</strong><small>{track.artist}</small></div>
        <button className="player-icon" aria-label="Close song options" onClick={onClose}><X size={20}/></button>
      </header>
      <button className={option} onClick={async () => {
        try {
          await addTracksToLibrary([track]);
          await toggleFavorite(track.id);
          onClose();
          notify(favorite ? 'Removed from liked songs' : 'Saved to liked songs');
        } catch { setError('Could not save this song. Try again.'); }
      }}><Heart size={19} fill={favorite ? 'currentColor' : 'none'}/><span>{favorite ? 'Remove from Liked Songs' : 'Save to Liked Songs'}</span></button>
      <button className={option} disabled={!playable} onClick={() => { playNext(track, queueSource); onClose(); notify('Playing next'); }}><Play size={19}/><span>Play Next</span></button>
      <button className={option} disabled={!playable} onClick={() => {
        const added = addToQueue(track, queueSource);
        onClose();
        notify(added ? 'Added to queue' : 'Already in queue');
      }}><ListPlus size={19}/><span>Add to Queue</span></button>
      <button className={option} onClick={() => { onClose(); onSelect?.(); navigate(artistRoute(track)); }}><span className="menu-catalog-symbol" aria-hidden="true">↗</span><span>Go to artist</span></button>
      {track.album && !['YouTube Music','YouTube Video'].includes(track.album) && <button className={option} onClick={() => { onClose(); onSelect?.(); navigate(albumRoute(track)); }}><span className="menu-catalog-symbol" aria-hidden="true">◉</span><span>Go to album</span></button>}
      <button className={option} onClick={() => { onClose(); setPlaylistPickerTrack(track, playlistAliases); }}><Plus size={19}/><span>Add to Playlist</span></button>
      <button className={option} disabled={!downloaded && !downloading && (!playable || !isOnline)} onClick={() => void toggleDownload()}>
        <Download size={19}/><span>{downloading ? 'Cancel download' : downloaded ? 'Remove Offline File' : downloadState?.status === 'failed' ? 'Retry download' : 'Download song'}</span>
      </button>
      {isYoutubeTrack(track) && <button className={option} onClick={() => { void shareSong(track); onClose(); }}><Share2 size={19}/><span>Share song</span></button>}
      {onRemoveFromPlaylist && <button className={option + ' text-rose-300'} disabled={removing} onClick={async () => {
        setRemoving(true);
        setError('');
        try { await onRemoveFromPlaylist(); onClose(); notify('Removed from playlist'); }
        catch { setError('Could not remove this song. Please try again.'); setRemoving(false); }
      }}><Trash2 size={19}/><span>{removing ? 'Removing…' : 'Remove from playlist'}</span></button>}
      {error && <p role="alert" className="px-2.5 text-rose-300">{error}</p>}
    </div>
  </Overlay>;
}
