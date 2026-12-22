import { GothamScene } from '../components/common/Gotham.js';
import { audioCache } from '../lib/offline/AudioCache.js';
import {ytmSongToTrack, searchYoutubeVideos} from '../lib/ytmusic/youtubeMusic.js';
import {LOCAL_ONLY} from '../lib/localOnly.js';
import {hintResolveTracks} from '../lib/playHints.js';
import {useServerFeatures} from '../lib/serverSync.js';
import {useCloudAccount} from '../lib/cloudAccount.js';
import {SocialProfile} from '../components/settings/SocialProfile.js';
import type { Track } from '../types/index.js';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Search, X, Loader2, ArrowUpRight, Clock3, WifiOff } from 'lucide-react';
import { useApp } from '../context/AppContext.js';
import { TrackRow } from '../components/common/TrackRow.js';
import { ArtistCards, AlbumCards } from '../components/common/CatalogCards.js';
import { searchCatalog, artistRoute, type CatalogArtist, type CatalogAlbum } from '../lib/ytmusic/catalog.js';
import { Artwork } from '../components/common/Artwork.js';
import { ProfilePhoto } from '../components/common/ProfilePhoto.js';
import { ArrowUpLeft, CirclePlus } from 'lucide-react';
import { useAppearance } from '../lib/appearance.js';
import { SpotifyProfileButton, useSpotifyIdentity } from '../components/spotify/SpotifyShell.js';
import { SpotifySearchResults } from '../components/spotify/SpotifySearchResults.js';
import { PodcastSearchResults } from './PodcastsView.js';
const moods = [{ label: 'Slow mornings', query: 'acoustic soul morning', color: 'sage', note: 'Ease into the day' }, { label: 'After hours', query: 'late night r&b', color: 'violet', note: 'A little less ordinary' }, { label: 'In the zone', query: 'instrumental jazz focus', color: 'sand', note: 'Find your flow' }, { label: 'Turn it up', query: 'indie dance favorites', color: 'clay', note: 'Follow the feeling' }];
const HISTORY_KEY = 'sonora:recent-searches';
const RECENT_LIMIT = 6;
const CATALOG_SEARCH_TTL_MS = 5 * 60_000;

function readSearchHistory(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && !!entry.trim()) : [];
  } catch {
    return [];
  }
}

export const SearchView: React.FC = () => {
  const { route, navigate, displayTracks, displayPlaylists, isOnline, ytResults, isSearchingYt, searchYoutubeMusic, clearYtResults, setPlaylistPickerTrack } = useApp();
  const style = useAppearance().style;
  const spotify = style === 'spotify';
  const identity = useSpotifyIdentity(spotify);
  const [focused, setFocused] = useState(false);
  const [mixed, setMixed] = useState<{ term: string; artists: CatalogArtist[]; albums: CatalogAlbum[] }>();
  const completedMixedSearch = useRef<{ key: string; artists?: number; albums?: number }>();
  const account = useCloudAccount();
  const serverFeatures = useServerFeatures();
  const viewer = account.profile?.uid;
  const [recentResults, setRecentResults] = useState<{ viewer: string; items: Record<string, Track> }>();
  const recentTracks = recentResults?.viewer === viewer ? recentResults?.items ?? {} : {};
  const setRecentTracks = (update: (previous: Record<string, Track>) => Record<string, Track>) => {
    if (!viewer) return;
    setRecentResults(previous => ({ viewer, items: update(previous?.viewer === viewer ? previous.items : {}) }));
  };
  useEffect(() => {
    if (!spotify || !viewer) return;
    try {
      const items = JSON.parse(localStorage.getItem('sonora:spotify-recent-results:' + viewer) || '{}');
      setRecentResults({ viewer, items: items && typeof items === 'object' ? items : {} });
    } catch { setRecentResults({ viewer, items: {} }); }
  }, [spotify, viewer]);
  const [query, setQuery] = useState('');
  const [podcastSearch, setPodcastSearch] = useState(false);
  const [submittedQuery, setSubmittedQuery] = useState('');
  const [youtube,setYoutube]=useState(false),[videos,setVideos]=useState<Track[]>([]),[videoLoading,setVideoLoading]=useState(false);

  const [peopleMode,setPeopleMode]=useState(false),[people,setPeople]=useState<any[]>([]),[personId,setPersonId]=useState(''),[peopleLoading,setPeopleLoading]=useState(false),[peopleError,setPeopleError]=useState('');
  useEffect(()=>{if(podcastSearch||!peopleMode||!account.authenticated||!query.trim()){setPeople([]);setPeopleLoading(false);setPeopleError('');return;}const controller=new AbortController();setPeopleLoading(true);setPeopleError('');const timer=setTimeout(()=>{fetch('/api/account/people?q='+encodeURIComponent(query.trim()),{signal:controller.signal}).then(r=>{if(!r.ok)throw Error('Couldn’t search profiles.');return r.json();}).then(setPeople).catch(e=>{if(!controller.signal.aborted)setPeopleError(e.message);}).finally(()=>{if(!controller.signal.aborted)setPeopleLoading(false);});},350);return()=>{clearTimeout(timer);controller.abort();};},[podcastSearch,peopleMode,account.authenticated,query]);
  const [kind,setKind]=useState<'songs'|'artists'|'albums'>('songs');
  const [catalog,setCatalog]=useState<{artists:CatalogArtist[];albums:CatalogAlbum[]}>({artists:[],albums:[]});
  const [catalogLoading,setCatalogLoading]=useState(false);
  const completedCatalogSearch = useRef<{ key: string; expiresAt: number } | null>(null);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [history, setHistory] = useState(readSearchHistory);
  const [showHistory, setShowHistory] = useState(false);
  const [musicResultQuery, setMusicResultQuery] = useState('');
  const remember = useCallback((value: string) => {
    const term = value.trim();
    if (!term) return;
    setHistory(previous => [term, ...previous.filter(entry => entry.toLowerCase() !== term.toLowerCase())]);
  }, []);
  const commitSearch = useCallback((value: string) => {
    remember(value);
    if (spotify) setSubmittedQuery(value.trim());
  }, [remember, spotify]);
  const rememberTrack = (query: string, track: Track) => {
    commitSearch(query);
    if (spotify) setRecentTracks(previous => Object.fromEntries([[query, track], ...Object.entries(previous).filter(([term]) => term !== query)].slice(0, 24)));
  };
  const clearQuery = () => {
    setQuery('');
    setError('');
    clearYtResults();
    if (spotify) {
      setSubmittedQuery('');
      setYoutube(false);
      setSaved(false);
      setPeopleMode(false);
      setPersonId('');
      setKind('songs');
    }
  };
  const cancelSearch = () => {
    (document.activeElement as HTMLElement | null)?.blur();
    if (podcastSearch) setQuery('');
    else clearQuery();
    setFocused(false);
  };
  useEffect(() => {
    if (spotify && viewer && recentResults?.viewer === viewer) {
      try { localStorage.setItem('sonora:spotify-recent-results:' + viewer, JSON.stringify(recentResults.items)); } catch {}
    }
  }, [spotify, viewer, recentResults]);
  const selectSearch = (term: string) => {
    commitSearch(term);
    setQuery(term);
    setShowHistory(false);
  };
  useEffect(() => {
    try {
      if (history.length) localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
      else localStorage.removeItem(HISTORY_KEY);
    } catch { /* The search remains usable when browser storage is unavailable. */ }
  }, [history]);
  useEffect(() => {
    if (route.type !== 'search') return;
    if (route.category === 'podcasts') {
      setPodcastSearch(true);
      if (route.query) setQuery(route.query);
    } else if (route.category === 'artists') {
      setPodcastSearch(false);
      setPeopleMode(false);
      setSaved(false);
      setYoutube(false);
      setKind('artists');
      setError('');
      if (route.query) setQuery(route.query);
    } else if (route.query) {
      setPodcastSearch(false);
      setQuery(route.query);
      commitSearch(route.query);
    }
  }, [route, commitSearch]);
  useEffect(() => {
    if (podcastSearch || youtube || peopleMode || saved || !isOnline || route.type !== 'search' || kind !== 'songs') return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      if (!query.trim()) { clearYtResults(); return; }
      setError('');
      void searchYoutubeMusic(query, 'songs', controller.signal).then(tracks => {
        if (tracks && !controller.signal.aborted) {
          setMusicResultQuery(query.trim());
          audioCache.enqueueSearch(tracks, controller.signal);
          hintResolveTracks(tracks); // local-only: warm top results' stream URLs
        }
      }).catch(reason => {
        if (!controller.signal.aborted) setError(reason.message || 'Search failed. Try again.');
      });
    }, 350);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [podcastSearch, query, saved, isOnline, searchYoutubeMusic, clearYtResults, retry, route.type, kind, peopleMode, youtube]);

  useEffect(()=>{
    if(podcastSearch||youtube||peopleMode||saved||!isOnline||route.type!=='search'||kind==='songs')return;
    const term = query.trim();
    const key = JSON.stringify([kind, term, retry]);
    const completed = completedCatalogSearch.current;
    if (completed?.key === key && completed.expiresAt > Date.now()) return;
    completedCatalogSearch.current = null;
    setCatalog({artists:[],albums:[]});
    setError('');
    setCatalogLoading(!!term);
    if (!term) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void searchCatalog(term, kind, controller.signal).then(result => {
        if (controller.signal.aborted) return;
        completedCatalogSearch.current = { key, expiresAt: Date.now() + CATALOG_SEARCH_TTL_MS };
        setCatalog(result);
      }).catch(error => {
        if (!controller.signal.aborted) setError(error.message || 'Search failed. Try again.');
      }).finally(() => {
        if (!controller.signal.aborted) setCatalogLoading(false);
      });
    }, 350);
    return()=>{clearTimeout(timer);controller.abort();};
  },[podcastSearch,query,kind,saved,isOnline,retry,route.type,peopleMode,youtube]);
  useEffect(()=>{
    if(podcastSearch||!youtube||peopleMode||saved||!isOnline||route.type!=='search')return;
    const controller=new AbortController();setVideos([]);setError('');setVideoLoading(!!query.trim());
    if(!query.trim())return;
    const timer=setTimeout(()=>{searchYoutubeVideos(query.trim(),controller.signal).then(tracks=>{if(controller.signal.aborted)return;setVideos(tracks);if(!LOCAL_ONLY)audioCache.enqueueSearch(tracks,controller.signal);else hintResolveTracks(tracks);}).catch(e=>{if(!controller.signal.aborted)setError(e.message);}).finally(()=>{if(!controller.signal.aborted)setVideoLoading(false);});},350);
    return()=>{clearTimeout(timer);controller.abort();};
  },[podcastSearch,youtube,peopleMode,saved,isOnline,route.type,query,retry]);
  useEffect(() => {
    const term = query.trim();
    if (podcastSearch || !spotify || !term || saved || peopleMode || youtube || !isOnline || route.type !== 'search' || kind !== 'songs') return;
    const key = JSON.stringify([term, retry]);
    const cached = completedMixedSearch.current;
    const completed = cached?.key === key ? cached : { key };
    completedMixedSearch.current = completed;
    const now = Date.now();
    const pending = (['artists', 'albums'] as const).filter(kind => (completed[kind] ?? 0) <= now);
    if (!pending.length) return;
    setMixed(previous => previous?.term === term ? {
      ...previous,
      artists: pending.includes('artists') ? [] : previous.artists,
      albums: pending.includes('albums') ? [] : previous.albums,
    } : previous);

    const controller = new AbortController();
    const load = async (kind: 'artists' | 'albums') => {
      const result = await searchCatalog(term, kind, controller.signal).catch(() => null);
      if (controller.signal.aborted || !result) return;
      completed[kind] = Date.now() + CATALOG_SEARCH_TTL_MS;
      setMixed(previous => ({
        ...(previous?.term === term ? previous : { term, artists: [], albums: [] }),
        [kind]: result[kind],
      }));
    };
    const timer = setTimeout(() => {
      for (const kind of pending) void load(kind);
    }, 350);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [podcastSearch, spotify, query, saved, peopleMode, youtube, isOnline, route.type, kind, retry]);
  const local = saved || !isOnline;
  const term = query.trim();
  const results = local ? displayTracks.filter(track => track.source !== 'podcast' && (track.title + ' ' + track.artist).toLowerCase().includes(term.toLowerCase())) : youtube ? videos : kind === 'songs' && term && musicResultQuery === term ? ytResults : [];
  const rememberResult = () => commitSearch(term);
  const loading=!local&&(youtube?videoLoading:kind==='songs'?isSearchingYt:catalogLoading);
  const catalogCount=kind==='artists'?catalog.artists.length:catalog.albums.length;
  const count=local||youtube||kind==='songs'?results.length:catalogCount;
  const fromCollection=[...new Map<string,Track>(displayTracks.filter(track=>track.source!=='podcast').map(track=>[track.artist,track] as [string,Track])).values()].slice(0,8);
  const spotifyMixed = spotify && !local && !youtube && kind === 'songs' && !!term;
  const mixedResults = spotifyMixed && mixed?.term === term ? mixed : undefined;
  const matchingPlaylists = spotifyMixed ? displayPlaylists.filter(playlist => playlist.title.toLowerCase().includes(term.toLowerCase())).slice(0, 3) : [];
  const showSpotifyFilters = spotify && !!term && term === submittedQuery;
  const suggestions = spotify && focused && term && !showSpotifyFilters && !peopleMode
    ? [...new Set([term, ...results.slice(0, 4).map(track => track.title), ...(mixedResults?.artists.slice(0, 2).map(artist => artist.name) ?? [])])].slice(0, 5) : [];
  const sourceTabs = (
    <div className={spotify ? 'spotify-filter-tabs' : 'segmented-tabs search-source-tabs'} role="group" aria-label="Search sources">
      <button aria-pressed={!saved && !peopleMode && !youtube} onClick={() => { setYoutube(false); setSaved(false); setPeopleMode(false); }}>YT Music</button>
      <button aria-pressed={youtube && !saved && !peopleMode} onClick={() => { setYoutube(true); setSaved(false); setPeopleMode(false); setKind('songs'); setError(''); }}>YouTube</button>
      <button aria-pressed={saved && !peopleMode} onClick={() => { setSaved(true); setYoutube(false); setPeopleMode(false); }}>Saved songs</button>
      {serverFeatures && <button aria-pressed={peopleMode} onClick={() => { setPeopleMode(true); setYoutube(false); setPersonId(''); }}>People</button>}
    </div>
  );
  const categoryTabs = (
    <div className={spotify ? 'spotify-filter-tabs' : 'discovery-filters'} role="group" aria-label="Search categories">
      {(['songs', 'artists', 'albums'] as const).map(value => <button key={value}
        aria-pressed={!podcastSearch && !peopleMode && !saved && !youtube && kind === value}
        onClick={() => { setPodcastSearch(false); setPeopleMode(false); setSaved(false); setYoutube(false); setKind(value); setError(''); }}>
        {value[0].toUpperCase() + value.slice(1)}
      </button>)}
      <button aria-pressed={podcastSearch} onClick={() => setPodcastSearch(true)}>Podcasts</button>
    </div>
  );
  return <div id="search-view" className="page-stack" data-spotify-search-active={spotify && focused || undefined}>
    <div className={spotify ? 'spotify-search-head spotify-sticky' : 'standard-search-head'}>
    {(!spotify || !focused) && <header className="page-heading">{style === 'gotham' && !query && <GothamScene venue="reverie" rain/>}{spotify && <SpotifyProfileButton identity={identity}/>}<div><p className="eyebrow">{style==='gotham' ? 'City lights' : 'FOLLOW YOUR CURIOSITY'}</p><h1>Search</h1></div></header>}
    <div className="spotify-search-rail"><form className="search-field" onSubmit={e => { e.preventDefault(); if (!podcastSearch) rememberResult(); e.currentTarget.querySelector('input')?.blur(); }}><button type="submit" aria-label="Submit search"><Search size={21} /></button><input onPointerDown={event=>{if(document.activeElement!==event.currentTarget){event.preventDefault();event.currentTarget.focus({preventScroll:true});}}} id="search-input" onFocus={spotify ? () => setFocused(true) : undefined} aria-label={podcastSearch?'Search podcasts':peopleMode?'Search people':'Search songs'} type="search" enterKeyHint="search" value={query} onChange={event => { if (podcastSearch) setQuery(event.target.value); else if (!event.target.value.trim() && spotify) clearQuery(); else { setQuery(event.target.value); setError(''); if (!event.target.value.trim()) clearYtResults(); } }} placeholder={podcastSearch?'Search podcasts…':peopleMode?'Search people by name…':spotify?'What do you want to listen to?':'Songs, artists, something you love…'} autoComplete="off" autoCorrect="off" spellCheck={false} />{query && <button type="button" aria-label="Clear search" onClick={() => podcastSearch ? setQuery('') : clearQuery()}><X size={19} /></button>}</form>{spotify && focused && <button className="spotify-search-cancel" onClick={cancelSearch}>Cancel</button>}</div>
    {spotify && <div className="spotify-results-filters">{!podcastSearch && showSpotifyFilters && sourceTabs}{categoryTabs}</div>}
    </div>
    {!spotify && <>{!podcastSearch && sourceTabs}{categoryTabs}</>}
    {podcastSearch ? <section aria-label="Podcast search results"><PodcastSearchResults query={query} active={route.type === 'search'}/></section> : <>
    {!!suggestions.length && <div className="spotify-search-suggestions" aria-label="Search suggestions">
      {suggestions.map(suggestion => <button key={suggestion} onClick={() => selectSearch(suggestion)}><Search size={16}/><span>{suggestion}</span><ArrowUpLeft size={16}/></button>)}
    </div>}
    {!term && history.length > 0 && <section className="section-stack" aria-label="Search history">
      <div className="section-heading">
        <h2>{showHistory ? 'Search history' : 'Recent searches'}</h2>
        <div className="search-history-actions">
          <button className="text-button" aria-expanded={showHistory} aria-controls="search-history-list" onClick={() => setShowHistory(value => !value)}>{showHistory ? 'Show less' : 'Full history'}</button>
          <button className="text-button" onClick={() => { setHistory([]); setShowHistory(false); if (spotify) setRecentTracks(() => ({})); }}>Clear</button>
        </div>
      </div>
      <div id="search-history-list" className="recent-searches">
        {(showHistory ? history : history.slice(0, spotify ? 9 : RECENT_LIMIT)).map(q => {
          if (!spotify) return <button key={q} onClick={() => selectSearch(q)}><Clock3 size={16}/><span>{q}</span><ArrowUpRight size={16}/></button>;
          const track = recentTracks[q];
          return <div className="spotify-recent-search" key={q}>
            <button onClick={() => selectSearch(q)}>
              {track ? <Artwork track={track} thumbnail/> : <span className="spotify-recent-placeholder"><Clock3 size={19}/></span>}
              <span><strong>{track?.title ?? q}</strong><small>{track ? 'Song · ' + track.artist : 'Search'}</small></span>
            </button>
            {track && <button className="player-icon" aria-label={'Add ' + track.title + ' to a playlist'} onClick={() => setPlaylistPickerTrack(track)}><CirclePlus size={19}/></button>}
            <button className="player-icon" aria-label={'Remove search ' + q} onClick={() => {
              setHistory(previous => previous.filter(entry => entry !== q));
              setRecentTracks(previous => Object.fromEntries(Object.entries(previous).filter(([term]) => term !== q)));
            }}><X size={18}/></button>
          </div>;
        })}
      </div>
    </section>}
    {peopleMode ? <section className="section-stack">{!account.authenticated?<div className="empty-state"><h2>Find your people</h2><p>Connect your PC server in Settings to search profiles.</p><button className="action-button" onClick={()=>navigate({type:'settings'})}>Open settings</button></div>:personId?<><button className="text-button" onClick={()=>setPersonId('')}>← Search results</button><SocialProfile initialProfileId={personId}/></>:<>{peopleLoading&&<p role="status">Searching profiles…</p>}{peopleError&&<p role="alert">{peopleError}</p>}{!peopleLoading&&!peopleError&&!query.trim()&&<p>Search for someone by their profile name.</p>}{!peopleLoading&&!peopleError&&!!query.trim()&&!people.length&&<p>No profiles found.</p>}<div className="social-list">{people.map(p=><button className="social-person" key={p.id} onClick={()=>{rememberResult();navigate({type:'profile',id:p.id});}}><ProfilePhoto profileId={p.id} picture={p.picture} initials="♪"/><strong>{p.name}</strong></button>)}</div></>}</section> : <>
    {!isOnline && <p className="inline-message"><WifiOff size={17} />You’re offline. Search your saved songs here.</p>}
    {error && <div role="alert" className="error-card"><strong>Couldn’t reach the music.</strong><p>{error}</p><button className="action-button" onClick={() => setRetry(n => n + 1)}>Try again</button></div>}
    {loading && <div className="search-loading" role="status"><span><Loader2 size={17} className="animate-spin" />Searching…</span><div className="skeleton-rows" aria-hidden="true"><i /><i /><i /><i /></div></div>}
    {!spotifyMixed && results.length > 0 && !loading && <section className="section-stack"><div className="section-heading"><h2>{local ? 'In your library' : youtube ? 'YouTube · Audio only' : 'Songs'}</h2></div><div className="song-list" aria-label="Search results">{results.map((track, index) => <TrackRow key={track.id} track={track} index={index} tracksContext={results} onSelect={spotify ? () => rememberTrack(term, track) : rememberResult} />)}</div></section>}
    {!local && !youtube && kind!=="songs" && !!query.trim() && !loading && catalogCount>0 && <section className="section-stack"><div className="section-heading"><h2>{kind==="artists"?"Artists":"Albums"}</h2></div>{kind==="artists"?<ArtistCards artists={catalog.artists} onSelect={rememberResult}/>:<AlbumCards albums={catalog.albums} onSelect={rememberResult}/>}</section>}
    {spotifyMixed && !loading && <SpotifySearchResults tracks={results} playlists={matchingPlaylists}
      artists={mixedResults?.artists ?? []} albums={mixedResults?.albums ?? []}
      onSelect={rememberResult} onTrack={track => rememberTrack(term, track)}/>}
    {!(spotify && focused && !term && history.length) && !count && !matchingPlaylists.length && !mixedResults?.artists.length && !mixedResults?.albums.length && !loading && !error && (query.trim() || local ? <div className="empty-state"><Search size={28} /><h2>{query ? (kind==='songs'||local?'No songs found.':kind==='artists'?'No artists found.':'No albums found.') : 'Your music, a little closer.'}</h2><p>{query ? 'Try another song, artist, or a few different words.' : 'Search your saved songs by title or artist.'}</p></div> : <>
      <section className="section-stack"><div className="section-heading"><div><h2>Find a feeling</h2><p>Search for your next favorite.</p></div></div><div className="mood-grid">{moods.map((m, i) => <button key={m.label} className={'mood-card mood-' + m.color} onClick={() => selectSearch(m.query)}><span className="mood-number">0{i + 1}</span><ArrowUpRight size={19} /><strong>{m.label}</strong><small>{m.note}</small><span className="mood-lines" aria-hidden="true" /></button>)}</div></section>
      {fromCollection.length>0 && <section className="section-stack"><div className="section-heading"><h2>From your collection</h2></div><div className="collection-artists">{fromCollection.map(track=><button key={track.artist} onClick={()=>navigate(artistRoute(track))}><Artwork track={track}/><strong>{track.artist}</strong><small>Explore artist</small></button>)}</div></section>}
    </>)}
    </>}
    </>}
  </div>;
};
