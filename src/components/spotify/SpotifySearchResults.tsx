import React from 'react';
import { useApp } from '../../context/AppContext.js';
import type { CatalogAlbum, CatalogArtist } from '../../lib/ytmusic/catalog.js';
import type { Playlist, Track } from '../../types/index.js';
import { AlbumCards, ArtistCards } from '../common/CatalogCards.js';
import { PlaylistCover } from '../common/PlaylistCover.js';
import { TrackRow } from '../common/TrackRow.js';

export function SpotifySearchResults({ tracks, albums, artists, playlists, onSelect, onTrack }: {
  tracks: Track[]; albums: CatalogAlbum[]; artists: CatalogArtist[]; playlists: Playlist[];
  onSelect: () => void; onTrack: (track: Track) => void;
}) {
  const { displayTracks, navigate } = useApp();
  const row = (track: Track, index: number) => <TrackRow key={track.id} track={track} index={index} tracksContext={tracks}
    showAlbum={false} onSelect={() => onTrack(track)} labelType="Song"/>;
  if (!tracks.length && !artists.length && !albums.length && !playlists.length) return null;
  return <section className="spotify-mixed-results" aria-label="Search results">
    {tracks[0] && row(tracks[0], 0)}
    {artists.length > 0 && <ArtistCards artists={artists.slice(0, 1)} onSelect={onSelect}/>}
    {playlists.map(playlist => <button className="catalog-card" key={playlist.id} onClick={() => {
      onSelect(); navigate({ type: 'playlist', id: playlist.id });
    }}><PlaylistCover playlist={playlist} tracks={displayTracks} className="catalog-cover"/>
      <strong>{playlist.title}</strong><small>Playlist</small></button>)}
    {tracks[1] && row(tracks[1], 1)}
    {albums.length > 0 && <AlbumCards albums={albums.slice(0, 2)} onSelect={onSelect}/>}
    {tracks.slice(2).map((track, index) => row(track, index + 2))}
  </section>;
}
