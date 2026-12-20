import {cropImage} from '../common/PhotoCropper.js';
import React,{useEffect,useRef,useState} from 'react';
import {Camera,Check,ChevronRight,Headphones,History,LockKeyhole,Music2,Pencil,Play,UserRound,Users,X} from 'lucide-react';
import {useCloudAccount,syncCloudLibrary} from '../../lib/cloudAccount.js';
import {getProfileResource,invalidateProfileResource,loadProfileResource,profileAvatarResource,profileSummaryResource} from '../../lib/profileCache.js';
import {useApp} from '../../context/AppContext.js';
import {PlaylistCover} from '../common/PlaylistCover.js';
import {Artwork} from '../common/Artwork.js';
import {ProfilePhoto, profilePhotoId} from '../common/ProfilePhoto.js';
import {Overlay} from '../common/Overlay.js';
import type {Track} from '../../types/index.js';
import { Settings, Share } from 'lucide-react';
import { useAppearance } from '../../lib/appearance.js';
import { artistRoute } from '../../lib/ytmusic/catalog.js';
import { useSpotifyTone } from '../spotify/SpotifyArtwork.js';
import { shareSonora, spotifyCoverClass } from '../spotify/SpotifyCollection.js';
const request=async(url:string,body?:unknown,signal?:AbortSignal)=>{const r=await fetch('/api/account/'+url,{signal,...(body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});if(!r.ok)throw Error('Couldn’t load or save this profile. Please try again.');return r.json();};
export function SocialProfile({initialProfileId}:{initialProfileId?:string}={}){
 const account=useCloudAccount(),{playlists,displayTracks,displayArtists,recentHistory,playTrack,navigate}=useApp();
 const viewer=account.profile?.uid, profileId=initialProfileId||viewer;
 const resource=profileId?profileSummaryResource(profileId):'';
 const cachedView=getProfileResource<any>(viewer,resource);
 const [view,setView]=useState<any>(()=>cachedView||null),[connections,setConnections]=useState<any>(null),[editing,setEditing]=useState(false),[form,setForm]=useState<any>(()=>cachedView?.settings||null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[loading,setLoading]=useState(true),[tab,setTab]=useState<'recap'|'history'|null>(null),[people,setPeople]=useState<'followers'|'following'|null>(null),[selected,setSelected]=useState<any>(null);
 const photo=useRef<HTMLInputElement>(null),generation=useRef(0);
 const [connectionsLoading,setConnectionsLoading]=useState(false),[connectionsError,setConnectionsError]=useState(''),[connectionsRetry,setConnectionsRetry]=useState(0);
 const load=async(revalidate=false)=>{
  if(!viewer||!profileId)return;
  const current=++generation.current;
  if(revalidate)invalidateProfileResource(viewer,resource);
  const cached=getProfileResource<any>(viewer,resource);
  if(cached){setView(cached);setForm(cached.settings||null);}
  else setView((previous:any)=>previous?.id===profileId?previous:null);
  setLoading(!cached);setError('');
  try{
   const result=cached??await loadProfileResource<any>(viewer,resource);
   if(current!==generation.current)return;
   setView(result);setForm(result.settings||null);setEditing(false);setTab(null);setSelected(null);setPeople(null);
   if(revalidate)setConnections(null);
  }catch(e){if(current===generation.current)setError((e as Error).message);}
  finally{if(current===generation.current)setLoading(false);}
 };
 useEffect(()=>{
  if(account.authenticated&&viewer)void load();
  else{setView(null);setLoading(false);}
  return()=>{generation.current++;};
 },[account.authenticated,viewer,resource]);
 useEffect(()=>{if(!people||!view?.id||connections)return;const controller=new AbortController();setConnectionsLoading(true);setConnectionsError('');void request('connections/'+encodeURIComponent(view.id),undefined,controller.signal).then(v=>{if(!controller.signal.aborted)setConnections(v);}).catch(e=>{if(!controller.signal.aborted)setConnectionsError(e.message);}).finally(()=>{if(!controller.signal.aborted)setConnectionsLoading(false);});return()=>controller.abort();},[people,view?.id,connections,connectionsRetry]);
 const spotify = useAppearance().style === 'spotify';
 const [allPlaylists, setAllPlaylists] = useState(false);
 useEffect(() => { setAllPlaylists(false); }, [profileId]);
 const [artistHistory, setArtistHistory] = useState<{ id: string; history: { track?: Track }[] }>();
 const profileTone = useSpotifyTone(viewer && view?.picture ? { id: profilePhotoId(viewer, view.id), artworkUrl: view.picture, original: true } : null, spotify);
 useEffect(() => {
  if (!spotify || !viewer || !view?.id || view.id === viewer || view.history == null) return;
  let active = true;
  const id = view.id;
  void loadProfileResource<{ history?: { track?: Track }[] }>(viewer, 'listening/' + encodeURIComponent(id))
   .then(value => { if (active) setArtistHistory({ id, history: value.history ?? [] }); }).catch(() => {});
  return () => { active = false; };
 }, [spotify, viewer, view?.id, view?.history]);
 if(!account.authenticated||!account.profile)return <div className="profile-empty"><UserRound size={30}/><h2>Your music has a home.</h2><p>Sign in to create your profile and find your people.</p><button className="action-button" onClick={()=>navigate({type:'settings'})}>Sign in with Google</button></div>;
 const own=view?.id===account.profile.uid;
 const save=async()=>{setBusy(true);setError('');try{await syncCloudLibrary();await request('profile',{...form,publicPlaylists:form.publicPlaylists.filter((id:string)=>playlists.some(p=>p.id===id&&!p.savedFrom))});invalidateProfileResource(account.profile!.uid,resource);
 invalidateProfileResource(account.profile!.uid,profileAvatarResource(account.profile!.uid));window.dispatchEvent(new Event('sonora:profile-changed'));await load();}catch(e){setError((e as Error).message);}finally{setBusy(false);}};
 const choosePhoto=async(event:React.ChangeEvent<HTMLInputElement>)=>{const f=event.target.files?.[0];event.target.value='';if(!f)return;setError('');try{const picture=await cropImage(f);if(picture)setForm((old:any)=>({...old,picture}));}catch(e){setError((e as Error).message);}};
 const visible=editing?playlists.filter(p=>!p.savedFrom).map(p=>({...p,tracks:p.trackIds.map(id=>displayTracks.find(t=>t.id===id)).filter(Boolean)})):own?view?.playlists.filter((p:any)=>view.settings.publicPlaylists.includes(p.id)):view?.playlists;
 const displayedPlaylists = spotify && !editing && !allPlaylists ? visible?.slice(0, 3) : visible;
 const showRecap=editing||(own?view?.settings.recapPublic:!!view?.recap),showHistory=editing||(own?view?.settings.historyPublic:!!view?.history);
 const picture=editing?form?.picture:view?.picture;
 const [visibleHistory, allArtists] = spotify && !editing && view
  ? [own ? recentHistory : artistHistory?.id === view.id ? artistHistory?.history ?? [] : [], displayArtists] as const
  : [[], []] as const;
 const playedArtists = new Map<string, Track>();
 for (const item of visibleHistory) {
  const track = item.track ?? ('trackId' in item && displayTracks.find(track => track.id === item.trackId));
  if (track?.artist && !playedArtists.has(track.artist)) playedArtists.set(track.artist, track);
  if (playedArtists.size === 8) break;
 }
 const profileLink = view?.id ? new URL('?profile=' + encodeURIComponent(view.id), location.origin).href : undefined;
 const privacy=(key:'recapPublic'|'historyPublic',label:string)=><label className="profile-privacy-control"><span><strong>{label}</strong><small>{form[key]?'Visible on your profile':'Only visible to you'}</small></span><input type="checkbox" role="switch" aria-label={'Share '+label.toLowerCase()} checked={form[key]} onChange={e=>setForm({...form,[key]:e.target.checked})}/></label>;
 return <section className="profile-design">{error&&<div className="error-card" role="alert"><p>{error}</p>{!view&&<button className="action-button" onClick={()=>void load(true)}>Try again</button>}</div>}{loading&&!view?<div className="profile-skeleton" role="status" aria-label="Loading profile"><div className="profile-hero"><div className="profile-avatar-wrap"><ProfilePhoto profileId={profileId || ''} className="profile-avatar" size={48}/></div></div><i/><i/><i/></div>:view&&<>
 <header className="profile-hero" style={spotify ? spotifyCoverClass(profileTone) : undefined}><div className="profile-avatar-wrap"><ProfilePhoto profileId={view.id} picture={picture ?? ''} className="profile-avatar" size={48}/>{editing&&<button className="profile-photo-edit" aria-label="Change profile picture" onClick={()=>photo.current?.click()}><Camera size={18}/></button>}<input ref={photo} type="file" hidden accept="image/png,image/jpeg,image/webp" onChange={choosePhoto}/></div><div className="profile-hero-copy"><p className="eyebrow">{editing?'MAKE IT YOURS':'LISTENER PROFILE'}</p>{editing?<label className="profile-name-edit"><span>Display name</span><input maxLength={80} value={form.name} onChange={e=>setForm({...form,name:e.target.value})}/></label>:<h1>{view.name}</h1>}<div className="profile-stat-links"><button onClick={()=>setPeople('followers')}><strong>{view.followers}</strong> followers</button><span>·</span><button onClick={()=>setPeople('following')}><strong>{view.following}</strong> following</button></div></div><div className="profile-hero-actions">{own?editing?<><button className="profile-primary" disabled={busy||!form.name.trim()} onClick={()=>void save()}><Check size={17}/>{busy?'Saving…':'Save changes'}</button><button className="profile-secondary" disabled={busy} onClick={()=>{setForm(view.settings);setEditing(false);setTab(null);setError('');}}>Cancel</button></>:<button className="profile-secondary" onClick={()=>setEditing(true)}><Pencil size={15}/>{spotify ? 'Edit' : 'Edit profile'}</button>:<button className={view.isFollowing?'profile-secondary':'profile-primary'} disabled={busy} onClick={async()=>{setBusy(true);try{await request('follow/'+encodeURIComponent(view.id),{follow:!view.isFollowing});await load(true);}catch(e){setError((e as Error).message);}finally{setBusy(false);}}}>{view.isFollowing?<Check size={16}/>:<Users size={16}/>} {view.isFollowing?'Following':'Follow'}</button>}{spotify && !editing && <>
   <button className="player-icon" aria-label="Share profile" onClick={() => void shareSonora(view.name, profileLink)}><Share size={22}/></button>
   {own && <button className="player-icon" aria-label="Settings and privacy" onClick={() => navigate({ type: 'settings' })}><Settings size={23}/></button>}
  </>}</div></header>
 <section className="profile-collection"><div className="profile-section-title"><div><p className="eyebrow">{editing?'YOUR COLLECTION':'A LITTLE OF THEIR WORLD'}</p><h2>{editing?'Choose what you share':'Playlists'}</h2></div>{spotify ? own && !editing && !!visible?.length && <button className="text-button" onClick={() => setEditing(true)}><Pencil size={16}/>Manage</button> : <span>{visible?.length||0}</span>}</div>{editing&&<p className="profile-hint">Private playlists appear here while you edit. Choose Public to share one.</p>}{visible?.length?<div className="profile-playlist-grid">{displayedPlaylists.map((p:any)=>{const tracks:Track[]=p.tracks||[],pub=editing&&form.publicPlaylists.includes(p.id);return <article className="profile-playlist-card" key={p.id}><button className="profile-playlist-open" onClick={()=>navigate({type:'playlist',id:p.id,profileId:view.id})}><PlaylistCover profileId={view.id} playlist={{...p,trackIds:tracks.map(t=>t.id)}} tracks={tracks}/><span className="profile-cover-play"><Play size={21} fill="currentColor"/></span><strong>{p.title}</strong><small>{spotify ? 'Playlist · ' + view.name : (p.trackCount ?? tracks.length) + ((p.trackCount ?? tracks.length) === 1 ? ' song' : ' songs')}</small></button>{editing&&<label className="profile-playlist-privacy"><span>{pub?<Users size={13}/>:<LockKeyhole size={13}/>} {pub?'Public':'Private'}</span><input type="checkbox" aria-label={'Make '+p.title+' public'} checked={pub} onChange={e=>setForm({...form,publicPlaylists:e.target.checked?[...form.publicPlaylists,p.id]:form.publicPlaylists.filter((id:string)=>id!==p.id)})}/></label>}</article>;})}</div>:<div className="profile-empty"><Music2 size={28}/><h3>{editing?'Your next playlist starts here.':'A quiet corner, for now.'}</h3><p>{editing?'Create a playlist in your library, then choose to share it here.':'Public playlists will appear here.'}</p></div>}{spotify && !editing && visible?.length > 3 && <button className="profile-secondary spotify-more-playlists" onClick={() => setAllPlaylists(value => !value)}>{allPlaylists ? 'Show fewer playlists' : 'See all playlists'}</button>}</section>
 {spotify && !editing && playedArtists.size > 0 && <section className="spotify-profile-artists">
   <h2>Recently played artists</h2>
   {[...playedArtists.values()].map(track => {
     const artist = allArtists.find(item => item.name === track.artist);
     return <button className="profile-person-row" key={track.artist} onClick={() => navigate(artistRoute(track))}>
       <Artwork track={{ id: artist?.id || track.id, artworkUrl: artist?.artworkUrl || track.artworkUrl }} thumbnail/>
       <strong>{track.artist}</strong>
     </button>;
   })}
  </section>}
 {editing&&<section className="profile-privacy"><div className="profile-section-title"><div><p className="eyebrow">ON YOUR TERMS</p><h2>Listening privacy</h2></div><LockKeyhole size={19}/></div>{privacy('recapPublic','Recap')}{privacy('historyPublic','History')}</section>}
 {tab&&<section className="profile-listening"><div className="profile-section-title"><h2>{tab==='recap'?'On repeat':'Listening history'}</h2><button className="player-icon" aria-label="Close listening section" onClick={()=>setTab(null)}><X size={18}/></button></div>{(tab==='recap'?view.recap:view.history)?.length?(tab==='recap'?view.recap:view.history).map((item:any,i:number)=><div className="profile-listen-row" key={i}><span className="profile-rank">{tab==='recap'?String(i+1).padStart(2,'0'):<History size={16}/>}</span><div><strong>{tab==='recap'?item.title:item.track?.title||'Song'}</strong><small>{tab==='recap'?item.artist:item.track?.artist}</small></div><span className="profile-listen-count">{tab==='recap'?item.count+(item.count === 1 ? ' play' : ' plays'):new Date(item.playedAt).toLocaleDateString()}</span></div>):<div className="profile-empty"><Headphones size={26}/><p>Your listening story starts with a song.</p></div>}</section>}
 {(showRecap||showHistory)&&<div className="profile-bottom-tabs">{showRecap&&<button aria-pressed={tab==='recap'} onClick={()=>navigate({type:'profile-listening',id:view.id,section:'recap'})}><Headphones size={17}/>Recap</button>}{showHistory&&<button aria-pressed={tab==='history'} onClick={()=>navigate({type:'profile-listening',id:view.id,section:'history'})}><History size={17}/>History</button>}</div>}
 <Overlay isOpen={!!people} onClose={()=>setPeople(null)} label={people==='followers'?'Followers':'Following'}><div className="profile-sheet"><header><h2>{people==='followers'?'Followers':'Following'}</h2><button className="player-icon" aria-label="Close connections" onClick={()=>setPeople(null)}><X size={20}/></button></header>{connectionsLoading?<p role="status">Loading connections…</p>:connectionsError?<div role="alert"><p>{connectionsError}</p><button className="text-button" onClick={()=>setConnectionsRetry(n=>n+1)}>Try again</button></div>:people&&connections?.[people]?.length?connections[people].map((p:any)=><button className="profile-person-row" key={p.id} onClick={()=>navigate({type:'profile',id:p.id})}><ProfilePhoto profileId={p.id} picture={p.picture ?? ''}/><strong>{p.name}</strong><ChevronRight size={17}/></button>):<div className="profile-empty"><Users size={26}/><p>{people==='followers'?'Your people will find you.':'A good connection starts with a follow.'}</p></div>}</div></Overlay>
 <Overlay isOpen={!!selected} onClose={()=>setSelected(null)} label={selected?.title||'Playlist'}><div className="profile-sheet"><header><h2>{selected?.title}</h2><button className="player-icon" aria-label="Close playlist" onClick={()=>setSelected(null)}><X size={20}/></button></header>{selected?.tracks?.map((t:Track)=><button className="profile-person-row" key={t.id} onClick={()=>void playTrack(t,selected.tracks)}><Artwork track={t}/><span className="profile-track-copy"><strong>{t.title}</strong><small>{t.artist}</small></span><Play size={16}/></button>)}</div></Overlay>
 </>}</section>;
}
