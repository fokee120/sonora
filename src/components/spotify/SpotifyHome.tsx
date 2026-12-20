import { ListeningHubButton } from '../../views/ListeningHub.js';
import {ListenTogetherButton} from '../player/ListenTogether.js';
import { LIKED_PLAYLIST_ID } from '../../lib/likedSongs.js';
import React, { useEffect, useMemo, useState } from 'react';
import { Download, Heart, Music2 } from 'lucide-react';
import { useApp } from '../../context/AppContext.js';
import { followedPlaylistOwner } from '../../lib/followedPlaylists.js';
import { playTrack } from '../../hooks/usePlayer.js';
import { albumRoute } from '../../lib/ytmusic/catalog.js';
import { Artwork } from '../common/Artwork.js';
import { PlaylistCover } from '../common/PlaylistCover.js';
import { RecommendationsSection } from '../home/RecommendationsSection.js';
import { SpotifyProfileButton, useSpotifyIdentity } from './SpotifyShell.js';
import type { Track } from '../../types/index.js';

import { SpotifyCard, SpotifyShelf } from './SpotifyShelf.js';

export function SpotifyHome() {
  const { route, displayPlaylists, displayTracks, favorites, recentHistory, navigate, isOnline, isDownloaded, isLoadingLibrary } = useApp();
  const identity = useSpotifyIdentity();
  const [music, setMusic] = useState(false);
  const [showAllRecents, setShowAllRecents] = useState(false);
  const playlists = useMemo(() => [...displayPlaylists].sort((a, b) =>
    (b.lastPlayedAt || b.updatedAt) - (a.lastPlayedAt || a.updatedAt)), [displayPlaylists]);
  const byId = useMemo(() => new Map(displayTracks.map(track => [track.id, track])), [displayTracks]);
  const recents = useMemo(() => [...new Map(recentHistory.flatMap(entry => {
    const track = entry.track ?? byId.get(entry.trackId);
    return track ? [[track.id, track] as const] : [];
  })).values()], [recentHistory, byId]);
  const albums = useMemo(() => {
    const seen = new Set<string>();
    return displayTracks.filter(track => favorites.has(track.id) && track.album && !seen.has(track.albumId || track.album + track.artist)
      && !!seen.add(track.albumId || track.album + track.artist)).slice(0, 12);
  }, [displayTracks, favorites]);
  const playable = (track: Track) => isOnline || isDownloaded(track.id);

  useEffect(() => {
    if (route.type !== 'home' || route.section !== 'recents') return;
    setShowAllRecents(true);
    const frame = requestAnimationFrame(() => document.getElementById('spotify-recents')?.scrollIntoView({ block: 'start' }));
    return () => cancelAnimationFrame(frame);
  }, [route]);

  return <div id="home-view" className="spotify-home">
    <header className="spotify-sticky spotify-home-header">
      <SpotifyProfileButton identity={identity}/>
      <button className="spotify-pill" aria-pressed={!music} onClick={() => setMusic(false)}>All</button>
      <button className="spotify-pill" aria-pressed={music} onClick={() => setMusic(true)}>Music</button>
      <ListenTogetherButton mobileOnly/><ListeningHubButton/>
    </header>
    <div className="spotify-shortcuts">
      {playlists.slice(0, 8).map(playlist => <button key={playlist.id} onClick={() => navigate({ type: 'playlist', id: playlist.id })}>
        <PlaylistCover playlist={playlist} tracks={displayTracks}/><strong>{playlist.title}</strong>
      </button>)}
      {playlists.length < 8 && <button onClick={() => navigate({ type: 'playlist', id: LIKED_PLAYLIST_ID })}><span className="spotify-liked-icon"><Heart size={20} fill="currentColor"/></span><strong>Liked Songs</strong></button>}
      {!music && playlists.length < 7 && <button onClick={() => navigate({ type: 'downloads' })}><span className="spotify-download-icon"><Download size={20}/></span><strong>Downloads</strong></button>}
    </div>
    {isLoadingLibrary && !playlists.length && !recents.length && <div className="skeleton-rows" role="status" aria-label="Loading your library"><i/><i/><i/></div>}
    {!!playlists.length && <SpotifyShelf title="Your playlists">
      {playlists.slice(0, 16).map(playlist => <SpotifyCard key={playlist.id}
        artwork={<PlaylistCover playlist={playlist} tracks={displayTracks}/>} title={playlist.title} caption={followedPlaylistOwner(playlist) ?? identity.name}
        onClick={() => navigate({ type: 'playlist', id: playlist.id })}/>)}
    </SpotifyShelf>}
    {!!recents.length && <SpotifyShelf title="Jump back in">
      {recents.slice(0, 10).map(track => <SpotifyCard key={track.id} artwork={<Artwork track={track} thumbnail/>}
        title={track.album || track.title} caption={track.artist} type={track.album ? 'Album' : 'Song'}
        onClick={() => track.album ? navigate(albumRoute(track)) : void playTrack(track, recents)}/>)}
    </SpotifyShelf>}
    <div id="spotify-recents">
      {recents.length ? <SpotifyShelf compact title="Recents" action={recents.length > 12 && <button onClick={() => setShowAllRecents(value => !value)}>{showAllRecents ? 'Show less' : 'Show all'}</button>}>
        {recents.slice(0, showAllRecents ? undefined : 12).map(track => <SpotifyCard key={track.id}
          artwork={<Artwork track={track} thumbnail/>} title={track.title} caption={'Song · ' + track.artist}
          disabled={!playable(track)} onClick={() => void playTrack(track, recents)}/>)}
      </SpotifyShelf> : route.type === 'home' && route.section === 'recents' && <div className="spotify-empty"><Music2/><p>Your recently played songs will appear here.</p></div>}
    </div>
    {!!albums.length && <SpotifyShelf title="Albums featuring songs you like">
      {albums.map(track => <SpotifyCard key={track.id} artwork={<Artwork track={track} thumbnail/>}
        title={track.album} caption={track.artist} type="Album" onClick={() => navigate(albumRoute(track))}/>)}
    </SpotifyShelf>}
    <RecommendationsSection spotify/>
  </div>;
}
