import {GothamScene} from '../common/Gotham.js';
import {activeLyricIndex} from '../../lib/activeLyric.js';
import React,{useEffect,useRef,useState} from 'react';
import {ArrowLeft,Check,ImagePlus,Loader2,Share2,X} from 'lucide-react';
import {usePlayer} from '../../hooks/usePlayer.js';
import {useAppearance} from '../../lib/appearance.js';
import {renderMoodCard,type MoodCardAspect} from '../../lib/mood/renderMoodCard.js';
import type {SongLyrics} from '../../lib/lyrics.js';
export function LyricsPanel({lyrics,title,artist='',artworkUrl,trackId,onClose}:{key?:string;lyrics:SongLyrics;title:string;artist?:string;artworkUrl?:string;trackId?:string;onClose:()=>void}){
 const {currentTime,seek}=usePlayer({subscribeQueue:false}),appearance=useAppearance(),root=useRef<HTMLDivElement>(null),touch=useRef(0);
 const [selecting,setSelecting]=useState(false),[selected,setSelected]=useState<number[]>([]),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const [aspect,setAspect]=useState<MoodCardAspect>('portrait');
 const [card,setCard]=useState<{url:string;file:File;width:number;height:number}|null>(null);const alive=useRef(true),generation=useRef(0);
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;generation.current++;};},[]);
 useEffect(()=>()=>{if(card)URL.revokeObjectURL(card.url);},[card]);
 const lines=lyrics.lines.length?lyrics.lines:lyrics.plain.split(/\r?\n/).map(text=>({time:0,text}));
 const active=activeLyricIndex(lyrics.lines,currentTime);
 useEffect(()=>{if(selecting||card||Date.now()-touch.current<4000)return;const line=root.current?.querySelector<HTMLElement>('[data-active="true"]');if(line&&root.current)root.current.scrollTo({top:line.offsetTop-root.current.offsetTop-root.current.clientHeight*.35,behavior:matchMedia('(prefers-reduced-motion:reduce)').matches?'instant':'smooth'});},[active,selecting,card]);
 const preview=async(requestedAspect:MoodCardAspect=aspect)=>{if(!selected.length||busy)return;setBusy(true);setError('');const current=++generation.current;try{const result=await renderMoodCard({lines:[...selected].sort((a,b)=>a-b).map(i=>lines[i].text),title,artist,appearance,artworkUrl,trackId,aspect:requestedAspect});if(!alive.current||generation.current!==current)return;const name=(title.replace(/[<>:"/\\|?*]/g,'').slice(0,60)||'Sonora')+' — mood.png';setAspect(requestedAspect);setCard({...result,url:URL.createObjectURL(result.blob),file:new File([result.blob],name,{type:'image/png'})});}catch(e){if(alive.current)setError(e instanceof Error?e.message:'Couldn’t create the image. Try again.');}finally{if(alive.current)setBusy(false);}};
 const canShare=!!card&&typeof navigator.share==='function'&&!!navigator.canShare?.({files:[card.file]});
 const share=async()=>{if(!card||!canShare)return;setError('');setBusy(true);try{await navigator.share({files:[card.file]});}catch(e){if((e as Error).name!=='AbortError')setError('Couldn’t open sharing. Touch and hold the image to save it instead.');}finally{if(alive.current)setBusy(false);}};
 const back=()=>{if(busy)return;if(card)setCard(null);else{setSelecting(false);setSelected([]);}setError('');};
 return <div className={'lyrics-full-view'+(selecting?' lyrics-selecting':'')} data-native-swipe>
 <header><div className="lyrics-heading">{selecting&&<button className="player-icon" aria-label={card?'Back to line selection':'Cancel line selection'} onClick={back} disabled={busy}><ArrowLeft size={20}/></button>}<div><h2>{card ? (appearance.style === 'gotham' ? 'Lyric card' : 'A little piece of this song') : selecting ? 'Select lyrics' : 'Lyrics'}</h2></div></div><button className="player-icon" aria-label="Close lyrics" onClick={onClose}><X size={22}/></button></header>
 {appearance.style==='gotham' && !selecting && <aside className="noir-libretto"><GothamScene venue="club"/><span>{artist}</span></aside>}
 {!selecting&&<button className="mood-start" onClick={()=>{setSelecting(true);setError('');}}><Share2 size={17}/>Share the mood<span>Turn a line into a keepsake</span></button>}
 {selecting&&!card&&<div className="mood-selection-heading"><p>Choose up to 10 lines</p><span aria-live="polite">{selected.length} / 10</span></div>}
 {card?<div className="mood-preview"><img className="mood-card-image" src={card.url} width={card.width} height={card.height} alt={'Lyric card: '+[...selected].sort((a,b)=>a-b).map(i=>lines[i].text).join(' / ')}/></div>:<div ref={root} className="lyrics-lines" onPointerDown={()=>touch.current=Date.now()} onWheel={()=>touch.current=Date.now()}>{selecting?lines.map((line,i)=>!!line.text.trim()&&<button key={i} className="mood-lyric-choice" aria-pressed={selected.includes(i)} disabled={!selected.includes(i)&&selected.length===10} onClick={()=>setSelected(ids=>ids.includes(i)?ids.filter(id=>id!==i):[...ids,i])}><span className="mood-line-check" aria-hidden="true">{selected.includes(i)&&<Check size={15}/>}</span><span>{line.text}</span></button>):lyrics.lines.length?lyrics.lines.map((line,i)=><button key={i} data-active={i===active} onClick={()=>seek(line.time)} aria-current={i===active?'true':undefined}>{line.text||'♪'}</button>):<p>{lyrics.plain}</p>}</div>}
 {error&&<p className="mood-error" role="alert">{error}</p>}
 {selecting?<footer className="mood-footer">{selected.length>2&&<div className="mood-aspect"><span>Card shape</span><div role="group" aria-label="Card shape">{(['portrait','landscape'] as const).map(shape=><button key={shape} aria-pressed={aspect===shape} disabled={busy} onClick={()=>{if(card)void preview(shape);else setAspect(shape);}}>{shape==='portrait'?'Portrait':'Landscape'}</button>)}</div></div>}{card?<><p>{canShare?'Choose Save Image in the share sheet to keep it in Photos.':'Touch and hold the card to save it to Photos. On desktop, right-click to save.'}</p>{canShare&&<button className="mood-primary" disabled={busy} onClick={()=>void share()}>{busy?<Loader2 className="animate-spin" size={18}/>:<Share2 size={18}/>}Save / share photo</button>}</>:<button className="mood-primary" disabled={!selected.length||busy} onClick={()=>void preview()}>{busy?<Loader2 className="animate-spin" size={18}/>:<ImagePlus size={18}/>} {busy?'Making your mood…':'Preview card'}</button>}</footer>:<small>Lyrics from LRCLIB</small>}
 </div>;
}
