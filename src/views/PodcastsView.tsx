import { useEffect, useState } from 'react';
import { ArrowLeft, Check, Loader2, Mic, Pause, Play, Plus, Search, WifiOff } from 'lucide-react';
import type { PodcastShow, Track } from '../types/index.js';
import { useApp } from '../context/AppContext.js';
import { usePlayer } from '../hooks/usePlayer.js';
import { fetchPodcastEpisodes, podcastArtwork, searchPodcasts, setPodcastFollowed, useFollowedPodcasts } from '../lib/podcasts.js';
import { podcastBackRoute } from '../lib/navigation.js';
import { useAppearance } from '../lib/appearance.js';
import { Artwork } from '../components/common/Artwork.js';
import { PodcastEpisodeRow } from '../components/common/PodcastEpisodeRow.js';
import { notify } from '../components/common/ToastHost.js';
import { SpotifyCollection } from '../components/spotify/SpotifyCollection.js';

export function PodcastShowList({ shows, from }: { shows: PodcastShow[]; from: 'library' | 'search' }) {
  const { navigate, tracks, isOnline, isDownloaded } = useApp();
  const player = usePlayer({ progress: false, subscribeQueue: false });
  const [opening, setOpening] = useState('');

  async function playShow(show: PodcastShow, saved: Track[]) {
    setOpening(show.id);
    try {
      const episodes = isOnline ? await fetchPodcastEpisodes(show.id).catch(error => {
        if (!saved.length) throw error;
        return saved;
      }) : saved;
      if (!episodes.length) { notify('This podcast has no playable episodes.', true); return; }
      await player.playTrack(episodes[0], episodes);
    } catch { notify('Couldn’t play this podcast. Try opening it first.', true); }
    finally { setOpening(''); }
  }

  return <div className="playlist-library-list">{shows.map(show => {
    const saved = tracks.filter(track => track.podcastShowId === show.id && isDownloaded(track.id));
    const active = player.currentTrack?.podcastShowId === show.id;
    const playing = active && (player.isPlaying || player.isLoading);
    return <div className="playlist-library-row" key={show.id}>
      <button className="playlist-library-open" onClick={() => navigate({ type: 'podcast', id: show.id, show, from })}>
        <Artwork track={podcastArtwork(show)} className="playlist-row-art" />
        <span className="min-w-0 text-left"><strong className="block truncate">{show.title}</strong><small>Podcast{show.publisher ? ' · ' + show.publisher : ''}</small></span>
      </button>
      <button className="player-icon playlist-quick-play" aria-label={(playing ? 'Pause ' : 'Play ') + show.title}
        disabled={!!opening || (!isOnline && !saved.length)} onClick={() => active ? player.togglePlay() : void playShow(show, saved)}>
        {opening === show.id || active && player.isLoading ? <Loader2 size={20} className="animate-spin"/> : playing ? <Pause size={20} fill="currentColor"/> : <Play size={20} fill="currentColor"/>}
      </button>
    </div>;
  })}</div>;
}

export function PodcastSearchResults({ query, active }: { query: string; active: boolean }) {
  const { isOnline } = useApp();
  const term = query.trim();
  const [result, setResult] = useState<{ term: string; shows?: PodcastShow[]; error?: string }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!active || !isOnline || term.length < 2) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void searchPodcasts(term, controller.signal).then(shows => {
        if (!controller.signal.aborted) setResult({ term, shows });
      }).catch(error => {
        if (!controller.signal.aborted) setResult({ term, error: error.message });
      });
    }, 300);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [active, isOnline, term, retry]);

  if (!isOnline) return <p className="inline-message"><WifiOff size={17}/>You’re offline. Open downloaded episodes in Your Library.</p>;
  if (term.length < 2) return <div className="empty-state"><Search size={26}/><h2>Find a podcast</h2><p>Search by show name or publisher.</p></div>;
  if (result?.term !== term) return <p className="inline-message" role="status"><Loader2 size={17} className="animate-spin"/>Searching podcasts…</p>;
  if (result.error) return <div role="alert" className="error-card"><p>{result.error}</p><button className="action-button" onClick={() => { setResult(undefined); setRetry(value => value + 1); }}>Try again</button></div>;
  if (!result.shows?.length) return <div className="empty-state"><Mic size={26}/><h2>No podcasts found</h2><p>Try another name or publisher.</p></div>;
  return <PodcastShowList shows={result.shows} from="search"/>;
}

export function PodcastDetailView({ show, from, active }: { show: PodcastShow; from: 'library' | 'search'; active: boolean }) {
  const { navigate, tracks, isOnline, isDownloaded } = useApp();
  const player = usePlayer({ progress: false, subscribeQueue: false });
  const spotify = useAppearance().style === 'spotify';
  const following = useFollowedPodcasts().some(item => item.id === show.id);
  const [savingFollow, setSavingFollow] = useState(false);
  const [catalog, setCatalog] = useState<Track[]>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    if (!active || !isOnline) return;
    const controller = new AbortController();
    setError('');
    void fetchPodcastEpisodes(show.id, controller.signal).then(episodes => {
      if (!controller.signal.aborted) setCatalog(episodes);
    }).catch(error => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [active, isOnline, show.id, retry]);

  const saved = tracks.filter(track => track.podcastShowId === show.id && isDownloaded(track.id));
  const episodes = isOnline ? [...(catalog ?? []), ...saved.filter(track => !catalog?.some(episode => episode.id === track.id))] : saved;
  const playing = player.currentTrack?.podcastShowId === show.id && (player.isPlaying || player.isLoading);
  const start = () => {
    if (player.currentTrack?.podcastShowId === show.id) player.togglePlay();
    else if (episodes.length) void player.playTrack(episodes[0], episodes);
  };
  async function follow() {
    setSavingFollow(true);
    try { await setPodcastFollowed(show, !following); }
    catch { notify('Couldn’t update your followed podcasts.', true); }
    finally { setSavingFollow(false); }
  }

  const back = () => navigate(podcastBackRoute(from));
  const art = podcastArtwork(show);
  const cover = <div className="playlist-cover-frame"><Artwork track={art} className="playlist-hero-cover" /></div>;
  const followButton = <button className={spotify ? 'spotify-pill' : 'action-button'} aria-pressed={following} disabled={savingFollow} onClick={() => void follow()}>
    {following ? <Check size={17}/> : <Plus size={17}/>} {following ? 'Following' : 'Follow'}
  </button>;
  const playButton = <button className={spotify ? 'spotify-play-circle' : 'primary-button'} aria-label={playing ? 'Pause podcast' : 'Play podcast'} disabled={!episodes.length} onClick={start}>
    {playing ? <Pause size={20} fill="currentColor"/> : <Play size={20} fill="currentColor"/>}{!spotify && (playing ? 'Pause' : 'Play')}
  </button>;
  const details = episodes.length + (episodes.length === 1 ? ' episode' : ' episodes');

  return <div id="podcast-detail-view" className="page-stack">
    {spotify ? <SpotifyCollection title={show.title} back={back} backLabel={from === 'search' ? 'Back to Search' : 'Back to Library'}
      tint={art} cover={cover} meta={show.publisher} details={details} actions={<>{followButton}<span className="spotify-action-spacer"/>{playButton}</>}/> : <>
      <button className="text-button self-start" onClick={back}><ArrowLeft size={17}/>Back to {from === 'search' ? 'Search' : 'Library'}</button>
      <header className="collection-hero playlist-detail-hero">
        {cover}<div className="playlist-detail-copy"><h1>{show.title}</h1><p>{show.publisher}</p><p className="playlist-detail-stats">{details}</p></div>
        <div className="playlist-detail-playback">{playButton}{followButton}</div>
      </header>
    </>}
    <section className="section-stack" aria-label="Episodes">
      <div className="section-heading"><h2>{isOnline ? 'Episodes' : 'Downloaded episodes'}</h2></div>
      {isOnline && !catalog && !error && <p className="inline-message" role="status"><Loader2 size={17} className="animate-spin"/>Loading episodes…</p>}
      {isOnline && error && <div className="error-card" role="alert"><p>{error}</p><button className="action-button" onClick={() => setRetry(value => value + 1)}>Try again</button></div>}
      {!episodes.length && (!isOnline || catalog && !error) && <p className="inline-message">{isOnline ? 'No playable episodes are available.' : 'This podcast has no downloaded episodes on this device.'}</p>}
      <div className="song-list">{episodes.map(episode => <PodcastEpisodeRow key={episode.id} episode={episode} queue={episodes}/>)}</div>
    </section>
  </div>;
}
