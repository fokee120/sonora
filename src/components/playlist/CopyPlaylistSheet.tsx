import { useState } from 'react';
import { Plus, X } from 'lucide-react';
import { useApp } from '../../context/AppContext.js';
import { Overlay } from '../common/Overlay.js';
import { PlaylistCover } from '../common/PlaylistCover.js';
import { notify } from '../common/ToastHost.js';
import type { Playlist } from '../../types/index.js';

export function CopyPlaylistSheet({ playlist, onClose }: { playlist: Playlist; onClose: () => void }) {
  const { editablePlaylists, tracks, createPlaylist, addTracksToPlaylist, navigate } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const close = () => { if (!busy) onClose(); };

  const copy = async (destination?: Playlist) => {
    if (busy || playlist.savedFrom?.unavailable) return;
    setBusy(true);
    setError('');
    try {
      if (destination) {
        const updated = await addTracksToPlaylist(destination.id, playlist.trackIds);
        if (!updated) throw Error('This playlist is no longer available.');
        notify('Songs added to ' + updated.title);
      } else {
        const created = await createPlaylist(playlist.title + ' (copy)', playlist.description, playlist.trackIds,
          { sort: 'date-old' }, playlist.artworkUrl);
        navigate({ type: 'playlist', id: created.id });
        notify('Created an editable copy');
      }
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Couldn’t copy this playlist. Try again.');
    } finally { setBusy(false); }
  };

  return <Overlay isOpen onClose={close} label="Add to a playlist" variant="picker">
    <header className="playlist-picker-header">
      <div className="min-w-0">
        <h2 className="text-xl font-semibold">Add to a playlist</h2>
        <p className="truncate text-sm text-zinc-400">{playlist.title}</p>
      </div>
      <button className="player-icon" disabled={busy} aria-label="Close playlist copy menu" onClick={close}><X size={20}/></button>
    </header>
    <div className="playlist-picker-options" aria-busy={busy}>
      {error && <p role="alert">{error}</p>}
      <button className="action-button" disabled={busy} onClick={() => void copy()}><Plus size={17}/>Create a copy</button>
      {editablePlaylists.map(destination => <button key={destination.id} className="playlist-library-row playlist-picker-choice"
        disabled={busy || !playlist.trackIds.length} aria-label={'Add songs to ' + destination.title}
        onClick={() => void copy(destination)}>
        <PlaylistCover playlist={destination} tracks={tracks} className="playlist-row-art"/>
        <span className="truncate">{destination.title}</span>
      </button>)}
    </div>
  </Overlay>;
}
