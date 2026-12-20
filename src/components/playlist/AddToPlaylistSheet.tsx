import React, { useState } from 'react';
import { Check, CirclePlus, Heart, Plus, X } from 'lucide-react';
import { useApp } from '../../context/AppContext.js';
import { useAppearance } from '../../lib/appearance.js';
import { PlaylistCover } from '../common/PlaylistCover.js';
import { notify } from '../common/ToastHost.js';
import { Overlay } from '../common/Overlay.js';
import type { Playlist, Track } from '../../types/index.js';

export function AddToPlaylistSheet({ track, aliases, isOpen, onClose }: { track: Track; aliases?: readonly string[]; isOpen: boolean; onClose: () => void }) {
  const { tracks, editablePlaylists, addTrackToPlaylist, removeTrackFromPlaylist, addTracksToLibrary, openCreatePlaylist, isFavorite, saveLikedSong, toggleFavorite } = useApp();
  const spotify = useAppearance().style === 'spotify';
  const likedId = isFavorite(track.id) ? track.id : aliases?.find(isFavorite);
  const liked = !!likedId;
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const close = () => { if (!saving) onClose(); };

  async function updateMembership(playlist: Playlist, includedId?: string) {
    setSaving(true);
    setError('');
    try {
      if (includedId) {
        await removeTrackFromPlaylist(playlist.id, includedId);
        notify('Removed from ' + playlist.title);
        return;
      }

      await addTracksToLibrary([track]);
      if (!await addTrackToPlaylist(playlist.id, track.id)) {
        setError('That playlist is no longer available.');
        return;
      }
      notify('Added to ' + playlist.title);
      onClose();
    } catch {
      setError(includedId ? 'Couldn’t remove this song. Try again.' : 'Couldn’t add this song. Try again.');
    } finally {
      setSaving(false);
    }
  }

  async function createWithSong() {
    setSaving(true);
    setError('');
    try {
      await addTracksToLibrary([track]);
      onClose();
      openCreatePlaylist(track.id);
    } catch {
      setError('Couldn’t save this song. Try again.');
    } finally {
      setSaving(false);
    }
  }

  return <Overlay isOpen={isOpen} onClose={close} label="Add to playlist" variant="picker" id="song-playlist-picker">
    <header className="playlist-picker-header">
      <div className="min-w-0">
        <h2 className="text-xl font-semibold">Add to playlist</h2>
        <p className="text-sm text-zinc-400 truncate">{track.title}</p>
      </div>
      <button className="player-icon" aria-label="Close playlist picker" onClick={close} disabled={saving}><X size={20} /></button>
    </header>
    <div className="playlist-picker-options" aria-busy={saving}>
      {error && <p role="alert" className="text-sm text-rose-300">{error}</p>}
      <button className="action-button playlist-picker-create" onClick={() => void createWithSong()} disabled={saving}><Plus size={17} />New playlist</button>
      {spotify && <button className="playlist-library-row playlist-picker-choice" aria-pressed={liked} disabled={saving} onClick={async () => {
        setSaving(true);
        setError('');
        try {
          if (likedId) await toggleFavorite(likedId);
          else await saveLikedSong(track);
          notify(liked ? 'Removed from Liked Songs' : 'Added to Liked Songs');
        } catch { setError('Couldn’t update Liked Songs. Try again.'); }
        finally { setSaving(false); }
      }}>
        <span className="playlist-row-art spotify-liked-icon"><Heart size={20} fill="currentColor"/></span>
        <span className="playlist-picker-label"><strong>Liked Songs</strong></span>
        <span className="playlist-picker-state" aria-hidden="true">{liked ? <span className="spotify-save-check"><Check size={17}/></span> : <CirclePlus size={24}/>}</span>
      </button>}
      {editablePlaylists.map(playlist => {
        const includedId = playlist.trackIds.includes(track.id) ? track.id : aliases?.find(id => playlist.trackIds.includes(id));
        const included = !!includedId;
        return <button
          key={playlist.id}
          className="playlist-library-row playlist-picker-choice"
          aria-label={playlist.title}
          aria-pressed={included}
          title={(included ? 'Remove from ' : 'Add to ') + playlist.title}
          disabled={saving}
          onClick={() => void updateMembership(playlist, includedId)}
        >
          <PlaylistCover playlist={playlist} tracks={tracks} className="playlist-row-art" />
          {spotify ? <span className="playlist-picker-label">
            <strong className="truncate">{playlist.title}</strong>
            <small>{playlist.trackIds.length} {playlist.trackIds.length === 1 ? 'song' : 'songs'}</small>
          </span> : <span className="truncate">{playlist.title}</span>}
          <span className="playlist-picker-state" aria-hidden="true">
            {spotify
              ? included ? <span className="spotify-save-check"><Check size={17} strokeWidth={2.5} /></span> : <CirclePlus size={24} />
              : included ? <Check size={20} strokeWidth={2.5} /> : <Plus size={20} />}
          </span>
        </button>;
      })}
    </div>
  </Overlay>;
}
