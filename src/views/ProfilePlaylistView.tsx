import React,{useEffect,useState} from 'react';
import {ArrowLeft,Play,Shuffle,Library,Check} from 'lucide-react';
import {useApp} from '../context/AppContext.js';
import {notify} from '../components/common/ToastHost.js';
import {useCloudAccount} from '../lib/cloudAccount.js';
import {getProfileResource,loadProfileResource,profilePlaylistResource} from '../lib/profileCache.js';
import { playPlaylist } from '../hooks/usePlayer.js';
import {PlaylistCover} from '../components/common/PlaylistCover.js';
import {playlistCoverId} from '../lib/playlistCover.js';
import {TrackRow} from '../components/common/TrackRow.js';
import {formatCollectionDuration} from '../lib/collectionDuration.js';
import type {Track} from '../types/index.js';
import { refreshFollowedPlaylist, storeFollowedPlaylist, type PublishedPlaylistResult } from '../lib/followedPlaylists.js';
import { CirclePlus, Share } from 'lucide-react';
import { useAppearance } from '../lib/appearance.js';
import { SpotifyCollection, shareSonora } from '../components/spotify/SpotifyCollection.js';
export function ProfilePlaylistView({playlistId,profileId}:{playlistId:string;profileId:string}){
 const {navigate,playlists}=useApp();
 const spotify = useAppearance().style === 'spotify';
 const account=useCloudAccount(), viewer=account.profile?.uid;
 const resource=profilePlaylistResource(profileId,playlistId);
 type Result = PublishedPlaylistResult;
 const [result,setResult]=useState<Result|undefined>(()=>getProfileResource(viewer,resource));
 const [error,setError]=useState(''),[retry,setRetry]=useState(0);
 const playlist=result?.playlists.find(item=>item.id===playlistId), owner=result?.name||'';
 const duration = formatCollectionDuration(playlist?.tracks.reduce((sum, track) => sum + (track.duration || 0), 0) ?? 0);
 useEffect(()=>{
  if(!viewer)return;
  let active=true;
  setError('');
  setResult(getProfileResource(viewer,resource));
  void loadProfileResource<Result>(viewer,resource,30000).then(value=>{
   if(!active)return;
   if(!value.playlists.some(item=>item.id===playlistId))throw Error('This playlist is unavailable.');
   setResult(value);
  }).catch(()=>{if(active)setError('This playlist is unavailable. It may be private or removed.');});
  return()=>{active=false;};
 },[viewer,resource,playlistId,retry]);
 const [saving,setSaving]=useState(false),[saveError,setSaveError]=useState('');const saved=playlists.find(p=>p.savedFrom?.profileId===profileId&&p.savedFrom?.playlistId===playlistId);
 const tracks:Track[]=playlist?.tracks||[];
 const save = async () => {
   if (saved) { navigate({ type: 'playlist', id: saved.id }); return; }
   if (!viewer || !playlist || saving) return;
   setSaving(true);
   setSaveError('');
   try {
     const followed = await storeFollowedPlaylist(viewer, { profileId, playlistId }, { ownerName: owner, playlist }, Date.now());
     if (!followed) throw Error('Your account changed.');
     void refreshFollowedPlaylist(followed);
     notify('Playlist saved to your library');
   } catch {
     setSaveError('Couldn’t save this playlist. Try again.');
   } finally { setSaving(false); }
 };
 const play=(shuffle=false)=>{if(!tracks.length)return;void playPlaylist(playlistId,tracks,shuffle,undefined,profileId);};
 return <div id="profile-playlist-view" className="page-stack">{(!spotify || !playlist) && <button className="text-button self-start" onClick={()=>navigate({type:'profile',id:profileId})}><ArrowLeft size={17}/>Back to profile</button>}{error?<div className="error-card" role="alert"><p>{error}</p><button className="action-button" onClick={()=>setRetry(n=>n+1)}>Try again</button></div>:!playlist?<div className="skeleton-rows" role="status" aria-label="Loading playlist"><i/><i/><i/></div>:<>{spotify ? <SpotifyCollection title={playlist.title}
  cover={<PlaylistCover profileId={profileId} playlist={{...playlist,trackIds:tracks.map(track=>track.id)}} tracks={tracks}/>}
  tint={playlist.artworkUrl ? { id: playlistCoverId(playlist, profileId), artworkUrl: playlist.artworkUrl, original: true } : tracks.find(track => track.artworkUrl)}
  back={() => navigate({ type: 'profile', id: profileId })} backLabel="Back to profile"
  meta={<button onClick={() => navigate({ type: 'profile', id: profileId })}>{owner}</button>}
  details={tracks.length + (tracks.length === 1 ? ' song' : ' songs') + (duration ? ' · ' + duration : '')}
  actions={<>
    {account.profile?.uid !== profileId && <button className="player-icon" aria-label={saved ? 'In your library' : 'Add to library'} disabled={saving} onClick={() => void save()}>{saved ? <Check size={22}/> : <CirclePlus size={23}/>}</button>}
    <button className="player-icon" aria-label="Share playlist" onClick={() => void shareSonora(playlist.title)}><Share size={22}/></button>
    <span className="spotify-action-spacer"/>
    <button className="player-icon" aria-label="Shuffle playlist" disabled={!tracks.length} onClick={() => play(true)}><Shuffle size={23}/></button>
    <button className="spotify-play-circle" aria-label="Play" disabled={!tracks.length} onClick={() => play()}><Play size={23} fill="currentColor"/></button>
  </>}
/> : <div className="collection-hero profile-playlist-hero"><PlaylistCover profileId={profileId} playlist={{...playlist,trackIds:tracks.map(t=>t.id)}} tracks={tracks}/><div><p className="eyebrow">PLAYLIST BY {owner}</p><h1>{playlist.title}</h1><p>{tracks.length} {tracks.length === 1 ? 'song' : 'songs'}{duration ? ' · ' + duration : ''}</p><div className="profile-hero-actions">{account.profile?.uid!==profileId&&<button className="profile-secondary" disabled={saving} onClick={()=>void save()}>{saved?<Check size={17}/>:<Library size={17}/>} {saving?'Saving…':saved?'In your library':'Add to library'}</button>}<button className="profile-primary" disabled={!tracks.length} onClick={()=>play()}><Play size={18} fill="currentColor"/>Play</button><button className="profile-secondary" disabled={!tracks.length} onClick={()=>play(true)}><Shuffle size={17}/>Shuffle</button></div></div></div>}{saveError&&<p role="alert" className="inline-message">{saveError}</p>}<section className="section-stack"><h2>Songs</h2>{tracks.length?<div className="song-list">{tracks.map((track,index)=><TrackRow key={track.id} track={track} index={index} tracksContext={tracks} onPlay={()=>void playPlaylist(playlistId,tracks,false,track,profileId)}/>)}</div>:<div className="empty-state"><p>No songs in this playlist yet.</p></div>}</section></>}</div>;
}
