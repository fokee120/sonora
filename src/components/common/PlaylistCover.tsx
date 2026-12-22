import React from 'react';
import { Heart, ListMusic } from 'lucide-react';
import { Artwork } from './Artwork.js';
import { CachedImage } from './CachedImage.js';
import { playlistCoverId } from '../../lib/playlistCover.js';
import { LIKED_PLAYLIST_ID } from '../../lib/likedSongs.js';
import type { Playlist, Track } from '../../types/index.js';
export function PlaylistCover({ playlist, tracks, className = '', profileId }: { playlist: Playlist; tracks: Track[]; className?: string; profileId?: string }) {
  if (playlist.id === LIKED_PLAYLIST_ID) {
    return <span className={'playlist-cover liked-songs-cover spotify-liked-icon ' + className}><Heart className="liked-playlist-heart" fill="currentColor"/></span>;
  }
  const covers:Track[]=[];
  if(!playlist.artworkUrl){const byId=new Map(tracks.map(t=>[t.id,t]));for(const id of playlist.trackIds || []){const track=byId.get(id);if(track?.artworkUrl)covers.push(track);if(covers.length===4)break;}}
  const placeholder = <><ListMusic size={36} /><span className="cover-monogram" aria-hidden="true">{(playlist.title || (playlist as { name?: string }).name || '?').slice(0, 1).toUpperCase()}</span></>;
  return <span className={'playlist-cover ' + (covers.length >= 4 && !playlist.artworkUrl ? 'cover-mosaic ' : '') + className}>
    {playlist.artworkUrl ? (playlist.artworkUrl.startsWith('data:image/')
      ? <img src={playlist.artworkUrl} alt="" loading="lazy" decoding="async"/>
      : <CachedImage cacheId={playlistCoverId(playlist, profileId)} src={playlist.artworkUrl} fallback={placeholder}/>) : covers.length ? (covers.length >= 4 ? covers : covers.slice(0, 1)).map(t => <span key={t.id} className="cover-cell"><Artwork track={t} /></span>) : placeholder}
  </span>;
}
