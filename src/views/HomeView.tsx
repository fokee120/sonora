import { GothamMark, GothamScene } from '../components/common/Gotham.js';
import { LIKED_PLAYLIST_ID } from '../lib/likedSongs.js';
import { ListeningHubButton } from './ListeningHub.js';
import {ListenTogetherButton} from '../components/player/ListenTogether.js';
import { OfflineIndicator } from '../components/common/OfflineIndicator.js';
import { ComicScene } from '../components/common/ComicScene.js';
import { comicHero } from '../lib/comicHeroes.js';
import { useAppearance } from '../lib/appearance.js';
import {loadProfileResource,profileAvatarResource} from '../lib/profileCache.js';
import React, {useEffect,useState} from 'react';
import {useCloudAccount} from '../lib/cloudAccount.js';
import { Settings, ArrowUpRight, Play, Heart, Download, Headphones } from 'lucide-react';
import { useApp } from '../context/AppContext.js';
import { playTrack } from '../hooks/usePlayer.js';
import { TrackRow } from '../components/common/TrackRow.js';
import { Artwork } from '../components/common/Artwork.js';
import { ProfilePhoto } from '../components/common/ProfilePhoto.js';
import { PlaylistCover } from '../components/common/PlaylistCover.js';
import { RecommendationsSection } from '../components/home/RecommendationsSection.js';
import type { Track } from '../types/index.js';
import { useServerFeatures } from '../lib/serverSync.js';

export const HomeView: React.FC = () => {
  const { recentHistory, displayTracks, displayPlaylists, favorites, navigate, isLoadingLibrary, isOnline, isDownloaded } = useApp();
  const account=useCloudAccount();
  const serverFeatures=useServerFeatures();
  const [avatar,setAvatar]=useState<{uid:string;picture?:string}>();
  useEffect(()=>{
    const uid=account.profile?.uid;
    if(!account.authenticated||!uid)return;
    let active=true;
    const refresh=()=>{void loadProfileResource<{picture?:string}>(uid,profileAvatarResource(uid))
      .then(value=>{if(active)setAvatar({uid,picture:value.picture});}).catch(()=>{});};
    refresh();
    window.addEventListener('sonora:profile-changed',refresh);
    return()=>{active=false;window.removeEventListener('sonora:profile-changed',refresh);};
  },[account.authenticated,account.profile?.uid]);
  const recent = recentHistory.map(item => displayTracks.find(track => track.id === item.trackId)).filter((track): track is Track => !!track).slice(0, 6);
  const playableRecent=recent.filter(track=>isOnline||isDownloaded(track.id));
  const featured = recent[0] || displayTracks[0];
  const hour = new Date().getHours();
  const appearance = useAppearance();
  const noir = appearance.style === 'gotham';
  const issue = appearance.style === 'comics' ? comicHero(appearance.comicHeroId) : null;
  return <div id="home-view" className="page-stack">
    <header className="home-header page-heading"><div>{noir ? <GothamMark/> : <p className="eyebrow">SONORA</p>}<h1>{noir ? 'Gotham Nights' : hour < 12 ? 'Good morning.' : hour < 18 ? 'Good afternoon.' : 'Good evening.'}</h1></div>
      <div className="home-header-actions">{serverFeatures && <ListenTogetherButton mobileOnly/>}<ListeningHubButton/><button className="player-icon settings-shortcut" title="Settings" aria-label="Settings" onClick={() => navigate({ type: 'settings' })}><Settings size={22} /></button>{serverFeatures&&account.authenticated&&account.profile?.uid!=='guest'&&<button className="home-profile-bubble" aria-label="Your profile" onClick={()=>navigate({type:'profile'})}><ProfilePhoto profileId={account.profile?.uid ?? ''} picture={avatar?.uid === account.profile?.uid ? avatar?.picture : undefined} initials={account.profile?.displayName?.slice(0,1)||'♪'}/></button>}</div>
    </header>
    <OfflineIndicator />
    {noir ? <section className="noir-feature" aria-label="Start listening">
      <GothamScene venue="rooftop" eager/>
      <div className="noir-program">
        <span className="eyebrow">Tonight’s selection</span>
        <h2>After <em>Hours</em></h2>
        {featured && <div className="noir-selection">
          <Artwork track={featured} alt={featured.album || featured.title}/>
          <div><strong>{featured.title}</strong><small>{featured.artist}</small></div>
        </div>}
        <button className="primary-button" disabled={!!featured&&!isOnline&&!isDownloaded(featured.id)}
          onClick={() => featured ? playTrack(featured, recent.length ? recent : displayTracks) : navigate({type:'search'})}>
          {featured ? <Play size={16} fill="currentColor"/> : <Headphones size={17}/>}
          {featured ? 'Drop the needle' : 'Discover music'}
        </button>
      </div>
    </section> : <section className={'listening-hero ' + (featured ? 'has-artwork' : '')} aria-label="Start listening">
      <div className="hero-copy"><span className="eyebrow">{featured ? 'PICK UP WHERE YOU LEFT OFF' : 'A LITTLE MORE YOU'}</span>
        <h2>{featured ? 'Back to your\nfavorites.' : 'Your world.\nOn repeat.'}</h2>
        <p>{featured ? featured.title + ' · ' + featured.artist : 'The songs you love. The ones you haven’t found yet. All in one place.'}</p>
        <button disabled={!!featured&&!isOnline&&!isDownloaded(featured.id)} className="primary-button" onClick={() => featured ? playTrack(featured, recent.length ? recent : displayTracks) : navigate({ type: 'search' })}>{featured ? <Play size={17} fill="currentColor" /> : <Headphones size={18} />}{featured ? 'Listen again' : 'Find your sound'}</button>
      </div>
      {issue && <ComicScene heroId={issue.id} placement="home"/>}
      {featured ? <div className="hero-artwork"><Artwork track={featured} alt={featured.album || featured.title}/></div> : !issue && <div className="sonora-record" aria-hidden="true"><div className="record-label"><span>s</span></div></div>}
    </section>}
    <div className="collection-shortcuts">
      <button onClick={() => navigate({ type: 'playlist', id: LIKED_PLAYLIST_ID })}>{noir && <GothamScene venue="diner"/>}<span className="shortcut-icon favorite-icon"><Heart size={21} fill="currentColor" /></span><span><strong>Liked songs</strong><small>{favorites.size ? favorites.size + (favorites.size === 1 ? ' favorite' : ' favorites') : 'Keep what moves you'}</small></span><ArrowUpRight size={17} /></button>
      <button onClick={() => navigate({ type: 'downloads' })}>{noir && <GothamScene venue="shop"/>}<span className="shortcut-icon"><Download size={21} /></span><span><strong>Downloads</strong><small>Ready when you are</small></span><ArrowUpRight size={17} /></button>
    </div>
    {isLoadingLibrary && <div className="skeleton-rows" role="status" aria-label="Loading your library"><i /><i /><i /></div>}
    {recent.length > 0 && <section data-testid="recently-played" className="section-stack"><div className="section-heading"><div><p className="eyebrow">FAMILIAR FAVORITES</p><h2>Recently played</h2></div><button className="text-button" disabled={!playableRecent.length} onClick={() => playableRecent.length&&playTrack(playableRecent[0], playableRecent)}><Play size={14} fill="currentColor" />Play all</button></div>
      <div className="song-list">{recent.map((track, index) => <TrackRow key={track.id} track={track} index={index} tracksContext={recent} />)}</div>
    </section>}
    {displayPlaylists.length > 0 && <section className="section-stack"><div className="section-heading"><h2>Made yours</h2><button className="text-button" onClick={() => navigate({ type: 'library' })}>Your playlists <ArrowUpRight size={15} /></button></div><div className="playlist-shelf">{displayPlaylists.slice(0, 4).map(playlist => <button key={playlist.id} className="playlist-tile" onClick={() => navigate({ type: 'playlist', id: playlist.id })}><PlaylistCover playlist={playlist} tracks={displayTracks} /><strong>{playlist.title}</strong><small>{playlist.trackIds.length} {playlist.trackIds.length === 1 ? "song" : "songs"}</small></button>)}</div></section>}
    <RecommendationsSection />
  </div>;
};

