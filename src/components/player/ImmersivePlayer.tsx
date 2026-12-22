import { AeroAtmosphere } from './AeroAtmosphere.js';
import { ListeningEnvironment, ListeningFrame } from './ListeningEnvironment.js';
import { ComicStage } from '../common/ComicScene.js';
import { useAppearance } from '../../lib/appearance.js';
import {activeLyricIndex} from '../../lib/activeLyric.js';
import {useArtworkBrand} from '../../hooks/useArtworkBrand.js';
import React,{useCallback,useEffect,useRef,useState,useSyncExternalStore} from 'react';
import {Minimize2,Loader2,FileText,Play,Pause,SkipBack,SkipForward,Shuffle,Repeat,Repeat1,Video,VideoOff} from 'lucide-react';
import {useSongLyrics,type SongLyrics} from '../../lib/lyrics.js';
import {getFullscreenVideoPreference,getOfflineFullscreenVideos,setFullscreenVideoPreference,subscribePlaybackPreferences} from '../../lib/audio/playbackPreferences.js';
import {getSavedFullscreenVideo,saveFullscreenVideo} from '../../lib/offline/fullscreenVideos.js';
import {usePlayer} from '../../hooks/usePlayer.js';import {useServerOnline} from '../../hooks/useNetworkState.js';import {Overlay} from '../common/Overlay.js';import {Artwork} from '../common/Artwork.js';import {SeekBar} from './SeekBar.js';import {youtubeVideoId} from '../../lib/ytmusic/youtubeMusic.js';import {LOCAL_ONLY} from '../../lib/localOnly.js';

function seekVideo(video: HTMLVideoElement, songTime: number, songDuration: number) {
  if (!Number.isFinite(video.duration) || video.duration <= 0 || songDuration <= 0) return;
  // Open near the corresponding point in the clip. Between seeks, use its own
  // clock and let shorter edits loop while the audio keeps playing.
  const position = Math.min(songTime / songDuration, 0.98) * video.duration;
  if (Math.abs(video.currentTime - position) > 1) video.currentTime = position;
}

export function ImmersivePlayer({isOpen,onClose}:{isOpen:boolean;onClose:()=>void}){return <Overlay isOpen={isOpen} onClose={onClose} label="Fullscreen listening" variant="immersive"><ImmersiveScene onClose={onClose}/></Overlay>;}
function ImmersiveScene({onClose}:{onClose:()=>void}){
 const { style, comicHeroId, accent, background, pinkMode } = useAppearance();
 const comics = style === 'comics';
 const aero = style === 'aero';
 const p=usePlayer({subscribeQueue:false}),online=useServerOnline(),root=useRef<HTMLDivElement>(null),video=useRef<HTMLVideoElement>(null),controls=useRef<HTMLDivElement>(null),timer=useRef<ReturnType<typeof setTimeout>>(),keyboard=useRef(false),tapWasVisible=useRef(true);
 const interactive=(target:EventTarget|null)=>target instanceof Element&&!!target.closest('button,input,a,.immersive-lyrics');
 const lyrics=useSongLyrics(p.currentTrack,true),[lyricsChoice,setLyricsChoice]=useState<boolean|null>(null),[wide,setWide]=useState(()=>matchMedia('(min-width:760px)').matches);
 const brandColor=useArtworkBrand(p.currentTrack);
 const showLyrics=!!lyrics&&(lyricsChoice??wide);
 useEffect(()=>setLyricsChoice(null),[p.currentTrack?.id]);
 useEffect(()=>{const query=matchMedia('(min-width:760px)');const changed=()=>setWide(query.matches);query.addEventListener('change',changed);return()=>query.removeEventListener('change',changed);},[]);
 useEffect(()=>{const resize=()=>{const host=root.current?.closest('.overlay-surface') as HTMLElement|null;if(host)host.style.setProperty('--immersive-height',Math.round(Math.min(window.innerHeight,window.visualViewport?.height||window.innerHeight))+'px');};resize();window.addEventListener('resize',resize);window.visualViewport?.addEventListener('resize',resize);return()=>{window.removeEventListener('resize',resize);window.visualViewport?.removeEventListener('resize',resize);};},[]);
 const [visible,setVisible]=useState(true),[videoReady,setVideoReady]=useState(false);
 const [videoGate,setVideoGate]=useState<string>();
 const [clip,setClip]=useState<{ trackId: string; src: string; saved?: boolean; fallback?: string } | null>(null);
 const [availableVideoTrack,setAvailableVideoTrack]=useState<string>();
 const [failedSavedVideo,setFailedSavedVideo]=useState<string>();
 const videoPreference=useSyncExternalStore(subscribePlaybackPreferences,getFullscreenVideoPreference);
 const keepVideosOffline=useSyncExternalStore(subscribePlaybackPreferences,getOfflineFullscreenVideos);
 const videoVisible=videoPreference!==false;
 const source=videoVisible&&clip?.trackId===p.currentTrack?.id ? clip?.src||'' : '';
 const [allowsAutoplay,setAllowsAutoplay]=useState(() => !matchMedia('(prefers-reduced-motion: reduce)').matches && !('connection' in navigator && (navigator.connection as {saveData?: boolean})?.saveData));
 const videoEnabled=videoVisible&&(videoPreference===true||allowsAutoplay);
 const [needsGesture,setNeedsGesture]=useState(false);
 const current=useRef(p);current.current=p;
 const lastSongTime=useRef(p.currentTime);
 const playVideo=useCallback((element: HTMLVideoElement) => {
   element.defaultMuted=true;
   element.muted=true;
   const url=element.getAttribute('src');
   void element.play().catch((error: DOMException) => {
     if (element.isConnected && element.getAttribute('src') === url && error.name === 'NotAllowedError') {
       setNeedsGesture(true);
     }
   });
 },[]);
 const hide=()=>{if(timer.current)clearTimeout(timer.current);keyboard.current=false;setVisible(false);};
 const reveal=()=>{setVisible(true);if(timer.current)clearTimeout(timer.current);timer.current=setTimeout(()=>{if(!keyboard.current)setVisible(false);},4000);};
 useEffect(()=>{reveal();const el=root.current;let native=false;void el?.requestFullscreen?.().then(()=>{native=true;}).catch(()=>{});const changed=()=>{if(native&&!document.fullscreenElement)onClose();};document.addEventListener('fullscreenchange',changed);return()=>{if(timer.current)clearTimeout(timer.current);document.removeEventListener('fullscreenchange',changed);if(document.fullscreenElement===el)void document.exitFullscreen().catch(()=>{});};},[]);
 useEffect(()=>{if(controls.current)controls.current.inert=!visible;},[visible]);
 // The visual lookup + clip transcode is heavy server work (yt-dlp search,
 // ffmpeg x264). Starting it on track change made it compete with the
 // audio start it was supposed to decorate, so it waits until the song is
 // actually playing, plus a breath for the buffer to fill.
 useEffect(()=>{
   if(!p.isPlaying||!p.currentTrack)return;
   const trackId=p.currentTrack.id;
   const timer=setTimeout(()=>setVideoGate(trackId),1200);
   return()=>clearTimeout(timer);
 },[p.isPlaying,p.currentTrack?.id]);
 useEffect(()=>{
   if(videoGate!==p.currentTrack?.id)return;
   setClip(null);
   setVideoReady(false);
   setNeedsGesture(false);
   const track=p.currentTrack;
   if(!track)return;
   const id=youtubeVideoId(track);
   if(LOCAL_ONLY||!/^[\w-]{11}$/.test(id))return; // visual clips are server-side; artwork/lyrics remain
   const request=new AbortController();
   const {signal}=request;
   let objectUrl:string|undefined;
   const applySavedVideo=(saved:{path:string;blob:Blob})=>{
     if(signal.aborted)return;
     objectUrl=URL.createObjectURL(saved.blob);
     const controlled=navigator.serviceWorker?.controller;
     setClip({trackId:track.id,src:controlled?saved.path:objectUrl,saved:true,fallback:controlled?objectUrl:undefined});
   };
   const meta=new URLSearchParams({title:track.title,artist:track.artist});
   const useOfflineVideo=!online||failedSavedVideo!==track.id;
   const shouldSave=videoVisible&&keepVideosOffline&&useOfflineVideo;
   if(shouldSave)meta.set('offline','1');
   if(!videoVisible)meta.set('availability','1');
   void (async()=>{
     const saved=useOfflineVideo?await getSavedFullscreenVideo(id):undefined;
     if(signal.aborted)return;
     if(saved){
       setAvailableVideoTrack(track.id);
       if(videoVisible)applySavedVideo(saved);
       return;
     }
     if(!online){setAvailableVideoTrack(undefined);return;}
     const response=await fetch('/api/visual/'+id+'?'+meta,{signal,cache:'no-store'});
     const result=response.ok?await response.json():null;
     if(signal.aborted||!result)return;
     if(!result.available){setAvailableVideoTrack(undefined);return;}
     if(!videoVisible){setAvailableVideoTrack(track.id);return;}
     const src=result?.mediaSrc ?? result?.src;
     if(typeof src!=='string'||!/^\/api\/visual\/[\w-]{11}\/(?:media|clip)(?:\?ticket=[\w-]{32})?$/.test(src)){
       setAvailableVideoTrack(undefined);
       return;
     }
     setAvailableVideoTrack(track.id);
     if(shouldSave){
       const downloaded=await saveFullscreenVideo(id,src,signal).catch(()=>undefined);
       if(downloaded){applySavedVideo(downloaded);return;}
     }
     if(!signal.aborted)setClip({trackId:track.id,src});
   })().catch(()=>{});
   return()=>{
     request.abort();
     if(objectUrl)URL.revokeObjectURL(objectUrl);
   };
 },[p.currentTrack?.id,online,videoVisible,keepVideosOffline,failedSavedVideo,videoGate]);
 useEffect(()=>{
   const v=video.current;
   if(!v||!source)return;
   const playback=()=>{
     if(!p.isPlaying||document.hidden||!videoEnabled)v.pause();
     else if(!needsGesture&&v.paused)playVideo(v);
   };
   playback();
   document.addEventListener('visibilitychange',playback);
   return()=>document.removeEventListener('visibilitychange',playback);
 },[source,p.isPlaying,videoEnabled,needsGesture,playVideo]);
 useEffect(()=>{
   const previous=lastSongTime.current;
   lastSongTime.current=p.currentTime;
   if(videoReady&&video.current&&Math.abs(p.currentTime-previous)>2) {
     seekVideo(video.current,p.currentTime,p.duration);
   }
 },[p.currentTime,p.duration,videoReady]);
 if(!p.currentTrack)return null;
 const track=p.currentTrack;
 const showStartVideo=!!source&&p.isPlaying&&(!videoEnabled||needsGesture);
 const cover = <div className="immersive-cover"><Artwork track={track} alt={track.title+' album cover'} eager/></div>;
 return <div className={'immersive-scene' + (comics ? ' comic-immersive' : aero ? ' aero-immersive' : ' themed-immersive')} style={{'--brand-ink':brandColor,'--listening-accent':accent,'--listening-background':background} as React.CSSProperties}
 data-listening-style={style} data-pink-mode={pinkMode} data-playing={p.isPlaying} ref={root} tabIndex={-1} data-autofocus data-lyrics={showLyrics?'shown':'hidden'} data-controls={visible?'visible':'hidden'} onPointerMove={e=>{if(e.pointerType!=='touch'){keyboard.current=false;reveal();}}} onPointerDown={e=>{keyboard.current=false;tapWasVisible.current=visible;if(interactive(e.target))reveal();}} onClick={e=>{if(interactive(e.target))return;root.current?.focus({preventScroll:true});if(tapWasVisible.current)hide();else reveal();}} onFocusCapture={()=>{reveal();}} onKeyDown={e=>{if(e.code==='Space'&&!interactive(e.target)){e.preventDefault();if(!e.repeat){if(visible)hide();else reveal();}return;}keyboard.current=true;reveal();if(e.key==='Escape'){e.stopPropagation();onClose();}}}>
 {aero ? <AeroAtmosphere mode="fullscreen"/> : comics
   ? <div className="immersive-gloss" aria-hidden="true"><Artwork track={track}/></div>
   : <ListeningEnvironment theme={style}/>}
 <video ref={video} className={'immersive-video'+(source&&videoReady?' is-ready':'')}
   crossOrigin={source.startsWith('/offline-video/')?'anonymous':undefined} src={source||undefined}
   muted playsInline loop autoPlay={videoEnabled&&p.isPlaying&&!needsGesture}
   preload={videoEnabled?'auto':'none'} disablePictureInPicture disableRemotePlayback aria-hidden="true"
   onPlaying={event=>{
     if(!current.current.isPlaying||document.hidden){event.currentTarget.pause();return;}
     setVideoReady(true);
     setNeedsGesture(false);
   }} onError={()=>{
     if(!clip||!source)return;
     if(clip.fallback)setClip({...clip,src:clip.fallback,fallback:undefined});
     else {
       if(clip.saved&&online)setFailedSavedVideo(clip.trackId);
       else setAvailableVideoTrack(undefined);
       setClip(null);
     }
     setVideoReady(false);
     setNeedsGesture(false);
   }}/>
 <div className="immersive-shade" aria-hidden="true"/>
 <header className="immersive-brand"><svg viewBox="0 0 512 512" aria-hidden="true"><rect width="512" height="512" rx="112" fill="currentColor" opacity=".12"/><path d="M136 228v56M184 192v128M232 152v208M280 204v104M328 177v158M376 235v42" fill="none" stroke="currentColor" strokeWidth="23" strokeLinecap="round"/></svg><span>sonora</span></header>
 <div className="immersive-close" data-visible={visible||showStartVideo}>
   {showStartVideo&&<button className="immersive-start-video" onClick={()=>{
     setAllowsAutoplay(true);
     if(video.current)playVideo(video.current);
     reveal();
   }}><Video size={17}/>Play video</button>}
   {availableVideoTrack===track.id&&<button className="immersive-icon" aria-label="Fullscreen video" aria-pressed={videoVisible}
     title={videoVisible?'Hide video':'Show video'} onClick={()=>{
       if(videoVisible)video.current?.pause();
       setFullscreenVideoPreference(!videoVisible);
       reveal();
     }}>{videoVisible?<Video size={22}/>:<VideoOff size={22}/>}</button>}
   {lyrics&&<button className="immersive-icon" aria-label="Show fullscreen lyrics" aria-pressed={showLyrics} onClick={()=>{setLyricsChoice(!showLyrics);reveal();}}><FileText size={23}/></button>}
   <button className="immersive-icon" aria-label="Exit fullscreen listening" onClick={onClose}><Minimize2 size={23}/></button>
 </div>
 <div className={comics ? 'comic-immersive-layout' : aero ? 'aero-immersive-layout' : 'themed-immersive-layout'}>
 <main className="immersive-composition">{comics ? <ComicStage heroId={comicHeroId}>{cover}</ComicStage> : aero ? <div className="aero-immersive-art">{cover}</div> : <ListeningFrame theme={style}>{cover}</ListeningFrame>}<div className="immersive-label"><h1 title={track.title}>{track.title}</h1><p>{track.artist}</p></div>
 <div className="immersive-controls" ref={controls} aria-hidden={!visible}>
 <button className="immersive-icon" aria-label="Shuffle" aria-pressed={p.shuffle} onClick={p.toggleShuffle}><Shuffle size={21}/></button><button className="immersive-icon" aria-label="Previous song" onClick={p.previousSong}><SkipBack size={26} fill="currentColor"/></button>
 <button className="immersive-play" aria-label={p.isLoading?'Cancel loading':p.isPlaying?'Pause':'Play'} onClick={p.togglePlay}>{p.isLoading?<Loader2 className="animate-spin" size={27}/>:p.isPlaying?<Pause size={27} fill="currentColor"/>:<Play size={27} fill="currentColor"/>}</button>
 <button className="immersive-icon" aria-label="Next song" onClick={p.next}><SkipForward size={26} fill="currentColor"/></button><button className="immersive-icon" aria-label="Repeat" aria-pressed={p.repeatMode!=='off'} onClick={p.cycleRepeatMode}>{p.repeatMode==='one'?<Repeat1 size={21}/>:<Repeat size={21}/>}</button>
 </div></main>
 {showLyrics&&lyrics&&<ImmersiveLyrics key={track.id} lyrics={lyrics} position={p.currentTime} seek={p.seek}/>}</div>
 <footer className="immersive-timeline" data-visible={visible} inert={!visible}><SeekBar/>{p.error&&<p role="alert">{p.error}</p>}</footer>
 </div>;
}

function ImmersiveLyrics({lyrics,position,seek}:{key?:string;lyrics:SongLyrics;position:number;seek:(time:number)=>void}){
 const ref = useRef<HTMLElement>(null), manualUntil = useRef(0);
 const index = activeLyricIndex(lyrics.lines, position);
 const centerCurrent = useCallback((behavior: ScrollBehavior) => {
  const panel = ref.current;
  const active = panel?.querySelector<HTMLElement>('[data-current="true"]');
  if (!panel || !active || Date.now() < manualUntil.current) return;
  const top = active.offsetTop + (active.offsetHeight - panel.clientHeight) / 2;
  panel.scrollTo({ top, behavior });
 }, []);

 useEffect(() => {
  centerCurrent(matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth');
 }, [index, centerCurrent]);

 useEffect(() => {
  const panel = ref.current;
  if (!panel) return;
  const observer = new ResizeObserver(() => centerCurrent('instant'));
  observer.observe(panel);
  return () => observer.disconnect();
 }, [centerCurrent]);

 return <section className="immersive-lyrics" aria-label="Song lyrics" data-synced={lyrics.lines.length > 0} ref={ref} onWheel={()=>manualUntil.current=Date.now()+4000} onTouchMove={()=>manualUntil.current=Date.now()+4000}>
 {lyrics.lines.length?lyrics.lines.map((line,i)=>line.text.trim()&&<button key={i} data-current={i===index} aria-current={i===index?'true':undefined} aria-label={'Seek to lyric: '+line.text} onClick={()=>seek(line.time)}>{line.text}</button>):lyrics.plain.split(/\n+/).filter(Boolean).map((line,i)=><p key={i}>{line}</p>)}
 </section>;
}
