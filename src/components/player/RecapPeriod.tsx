import React,{useEffect,useMemo,useState} from 'react';
import {ChevronLeft,ChevronRight,Music2,Mic2,Disc3,CalendarDays,CalendarCheck,Share2} from 'lucide-react';
import {periodBounds,numericDate,rankPlays,type PlayEntry,type WeeklySnapshot} from '../../lib/recap.js';
import type {Track} from '../../types/index.js';
import {Artwork} from '../common/Artwork.js';
import {RecapArtistArtwork} from '../common/RecapArtistArtwork.js';
import {useApp} from '../../context/AppContext.js';
import { playTrack } from '../../hooks/usePlayer.js';
import {artistRoute} from '../../lib/ytmusic/catalog.js';
import {useRecapGenres} from '../../lib/recapGenres.js';
import {RecapShareDialog} from './RecapShareDialog.js';
import type {RecapStoryRanks} from '../../lib/recapStory.js';
export function RecapPeriod({mode,entries,tracks,now,snapshot,ownerName,editorial=false}:{editorial?:boolean;snapshot?:WeeklySnapshot;ownerName?:string;mode:'daily'|'weekly';entries:PlayEntry[];tracks:Track[];now:number}){
 const [offset,setOffset]=useState(mode==='weekly'?-1:0),{navigate,isOnline,isDownloaded,route}=useApp();
 useEffect(()=>{if(mode!=='weekly')return;const reset=()=>setOffset(-1);window.addEventListener('sonora:open-weekly-recap',reset);return()=>window.removeEventListener('sonora:open-weekly-recap',reset);},[mode]);
 const bounds=periodBounds(now,mode,offset),{start,end}=snapshot||bounds,weekly=mode==='weekly';
 const startDay = new Date(start).getDate();
 const days = weekly ? startDay+' – '+new Date(end-1).getDate() : String(startDay);
 const fullDate = weekly ? numericDate(start)+' – '+numericDate(end-1) : numericDate(start);
 const selected=useMemo(()=>snapshot?snapshot.entries:entries.filter(e=>e.playedAt>=start&&e.playedAt<end),[entries,start,end,snapshot]);
 const genres=useRecapGenres(selected, tracks, isOnline && (route.type==='recap'||route.type==='profile-listening'));
 const ranks=useMemo(()=>({song:rankPlays(selected,tracks,'song'),artist:rankPlays(selected,tracks,'artist'),genre:rankPlays(selected,tracks,'genre',3,genres)}),[selected,tracks,genres]);
 const first=ranks.song[0];
 const trackIndex = useMemo(() => new Map(tracks.map(track => [track.id,track])),[tracks]);
 const artistCount = new Set(selected.map(entry => (trackIndex.get(entry.trackId) || entry.track)?.artist?.trim().toLowerCase()).filter(Boolean)).size;
 const [story,setStory]=useState<RecapStoryRanks|null>(null);
 const openStory=()=>setStory({artists:ranks.artist,songs:rankPlays(selected,tracks,'song',6)});
 const playSelection = (track: Track) => {
   if (editorial) navigate({type:'home'});
   void playTrack(track);
 };
 const title = weekly ? 'Weekly recap' : 'Daily recap';
 const controls = <div className="recap-edition-controls">
   <div className="recap-edition-date">
     {!weekly && <button className="player-icon" aria-label="Previous day" onClick={() => setOffset(value => value - 1)}><ChevronLeft size={20}/></button>}
     <strong aria-live="polite" title={fullDate} data-studio={mode+'-recap-date'}>
       <span className="recap-date-weekdays" aria-hidden="true">{days}</span>
       <span className="recap-date-full" aria-hidden="true">{fullDate}</span>
       <span className="sr-only">{days} ({fullDate})</span>
     </strong>
     {!weekly && <button className="player-icon" aria-label="Next day" disabled={offset>=0} onClick={() => setOffset(value => Math.min(0,value+1))}><ChevronRight size={20}/></button>}
   </div>
   {first && <button type="button" className={editorial ? 'recap-share-trigger recap-share-plain' : 'action-button recap-share-trigger'} aria-label={'Share '+mode+' recap'} onClick={openStory}><Share2 size={17}/>Share recap</button>}
 </div>;
 const totals = <div className="recap-edition-totals">
   <div><strong>{selected.length.toLocaleString()}</strong><span>{selected.length === 1 ? "play" : "plays"}</span></div>
   <div><strong>{new Set(selected.map(entry => entry.trackId)).size}</strong><span>{new Set(selected.map(entry => entry.trackId)).size === 1 ? "song" : "songs"}</span></div>
   <div><strong>{artistCount}</strong><span>{artistCount === 1 ? "artist" : "artists"}</span></div>
 </div>;
 const dialog = <RecapShareDialog ranks={story} period={mode} ownerName={ownerName} onClose={() => setStory(null)}/>;
 if (editorial) return <section className={'recap-edition recap-editorial '+(weekly?'recap-edition-weekly':'recap-edition-daily')} aria-label={title}>
   <div className="recap-poster">
     {first?.track && <Artwork track={first.track} className="recap-poster-background" thumbnail/>}
     <div className="recap-poster-content">
       <header className="recap-editorial-heading"><h2>{title}</h2>{controls}</header>
       {first?.track ? <div className="recap-spotlight">
         <button disabled={!isOnline&&!isDownloaded(first.track.id)} className="recap-spotlight-cover" aria-label={'Play '+first.name} onClick={() => playSelection(first.track!)}><Artwork track={first.track}/></button>
         <div><p className="eyebrow">MOST ON REPEAT</p><h3>{first.name}</h3><p>{first.track.artist}</p><span>{first.count} {first.count === 1 ? 'play' : 'plays'}</span></div>
       </div> : <p className="recap-poster-empty">{weekly ? 'No plays in this week.' : 'No plays on this day yet.'}</p>}
       {selected.length > 0 && totals}
     </div>
   </div>
   {dialog}
   {snapshot && selected.length > 0 && <ListeningRhythm entries={selected} start={start} end={end}/>}
   {selected.length > 0 && <div className="recap-editorial-ranks">
     {(['song','artist','genre'] as const).map(kind => <section className={'recap-ranking recap-editorial-'+kind} key={kind}>
       <header data-studio={mode+'-recap-'+kind+'-heading'}><h3>{kind==='song'?'Top songs':kind==='artist'?'Top artists':'Top genres'}</h3></header>
       {ranks[kind].length ? <ol>{ranks[kind].map((item,index) => <li key={item.name+index}>
         <button type="button" disabled={kind==='song'&&(!item.track||!isOnline&&!isDownloaded(item.track.id))} onClick={() => {
           if (kind==='song' && item.track) playSelection(item.track);
           if (kind==='artist' && item.track) navigate(artistRoute(item.track));
           if (kind==='genre') navigate({type:'search',query:item.name+' music'});
         }}>
           {kind==='song'&&item.track&&<Artwork track={item.track} thumbnail/>}
           {kind==='artist'&&item.track&&<RecapArtistArtwork track={item.track}/>}
           <span className="recap-editorial-item"><strong>{item.name}</strong><small>{kind==='song'?item.track?.artist:item.unique.size+(item.unique.size === 1 ? ' track' : ' tracks')}</small></span>
           <span className="recap-editorial-count">{item.count} <small>{item.count === 1 ? 'play' : 'plays'}</small></span>
         </button>
       </li>)}</ol> : <p className="taste-empty">Genre details aren’t available for these songs.</p>}
     </section>)}
   </div>}
 </section>;
 return <section className={'recap-edition '+(weekly?'recap-edition-weekly':'recap-edition-daily')} aria-label={weekly?'Weekly recap':'Daily recap'}>
 <header className="recap-edition-heading"><div><p className="eyebrow">{weekly?'THE WEEK, WRAPPED':'ONE DAY. YOUR SOUND.'}</p><h2>{weekly?'Weekly recap':'Daily recap'}</h2></div>{weekly?<CalendarCheck size={24}/>:<CalendarDays size={24}/>}</header>
 {controls}
 {weekly&&<p className="recap-edition-note">Frozen on Saturday Â· your week, saved</p>}
 {dialog}
 {selected.length?<><div className="recap-spotlight">{first?.track&&<button disabled={!isOnline&&!isDownloaded(first.track.id)} className="recap-spotlight-cover" aria-label={'Play '+first.name} onClick={()=>void playTrack(first.track!)}><Artwork track={first.track}/></button>}<div><p className="eyebrow">MOST ON REPEAT</p><h3>{first?.name||'Your listening story'}</h3><p>{first?.track?.artist}</p><span>{first?.count||0} {first?.count === 1 ? "play" : "plays"}</span></div></div>
 {totals}
 <div className="recap-edition-rankings">{(['song','artist','genre'] as const).map(kind=>{const Icon=kind==='song'?Music2:kind==='artist'?Mic2:Disc3;return <section className="recap-ranking" key={kind}><header data-studio={mode+'-recap-'+kind+'-heading'}><h3><Icon size={16}/>Top {kind==='song'?'songs':kind==='artist'?'artists':'genres'}</h3></header>{ranks[kind].length?ranks[kind].map((item,i)=><button className="recap-ranked-row" data-offline-unavailable={kind==='song'&&!isOnline&&!!item.track&&!isDownloaded(item.track.id)} key={item.name+i} disabled={kind==='song'&&(!item.track||!isOnline&&!isDownloaded(item.track.id))} onClick={()=>{if(kind==='song'&&item.track)void playTrack(item.track);if(kind==='artist'&&item.track)navigate(artistRoute(item.track));if(kind==='genre')navigate({type:'search',query:item.name+' music'});}}><span className="recap-rank">{String(i+1).padStart(2,'0')}</span>{item.track&&kind==='song'&&<Artwork track={item.track}/>} {item.track&&kind==='artist'&&<RecapArtistArtwork track={item.track}/>}<span className="recap-ranked-name"><strong>{item.name}</strong><small>{kind==='song'?item.track?.artist:item.unique.size+(item.unique.size === 1 ? ' track played' : ' tracks played')}</small></span><span className="recap-count"><strong>{item.count}</strong><small>{item.count === 1 ? "play" : "plays"}</small></span></button>):<p className="taste-empty">Genre details aren’t available for these songs.</p>}</section>;})}</div></>:<div className="recap-edition-empty"><Music2 size={26}/><h3>{weekly?'No listening in this completed week.':'A fresh page in your diary.'}</h3><p>{weekly?'Your next weekly recap unlocks after Saturday ends.':'Play something you love. Your daily recap grows as you listen.'}</p></div>}
 </section>;
}

function ListeningRhythm({entries,start,end}:{entries:PlayEntry[];start:number;end:number}) {
 const day = 86400000;
 const bins = Array.from({length:7}, () => 0);
 for (const entry of entries) {
   const index = Math.floor((entry.playedAt - start) / day);
   if (entry.playedAt < end && index >= 0 && index < bins.length) bins[index]++;
 }
 const peak = Math.max(1, ...bins);
 return <section className="listening-rhythm" aria-label="Plays by day">
   <h3>Plays by day</h3>
   <ol>{bins.map((count,index) => {
     const date = new Date(start + index * day + day/2);
     const label = date.toLocaleDateString(undefined,{weekday:'short'});
     return <li key={index} aria-label={label + ', ' + count + (count === 1 ? ' play' : ' plays')}>
       <span className="listening-rhythm-count" aria-hidden="true">{count}</span>
       <span className="listening-rhythm-track" aria-hidden="true"><i style={{height:(count/peak*100)+'%'}}/></span>
       <span aria-hidden="true">{label}</span>
     </li>;
   })}</ol>
 </section>;
}
