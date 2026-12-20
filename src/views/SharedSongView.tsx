import { useEffect, useState } from 'react';
import { ArrowLeft, ExternalLink, Music2 } from 'lucide-react';
import { useApp } from '../context/AppContext.js';
import { fetchYoutubeTrack } from '../lib/ytmusic/youtubeMusic.js';
import { TrackRow } from '../components/common/TrackRow.js';
import type { Track } from '../types/index.js';

export function SharedSongView({ id }: { id: string }) {
  const { tracks, navigate, isOnline } = useApp();
  const local = tracks.find((track: Track) => track.id === 'ytm:' + id);
  const [track, setTrack] = useState<Track>();
  const [error, setError] = useState(false);

  useEffect(() => {
    if (local || !isOnline) return;
    const controller = new AbortController();
    setError(false);
    void fetchYoutubeTrack(id, controller.signal).then(setTrack).catch(() => {
      if (!controller.signal.aborted) setError(true);
    });
    return () => controller.abort();
  }, [id, local?.id, isOnline]);
  const song = local ?? track;

  return <section className="page-stack"><button className="text-button self-start" onClick={() => navigate({type:'home'})}><ArrowLeft size={16}/>Home</button>
    <header className="page-heading"><h1>Shared song</h1><Music2 size={24}/></header>
    {song ? <div className="song-list"><TrackRow track={song} index={0} tracksContext={[song]}/></div>
      : <p role="status">{error ? 'Sonora couldn’t load this song.' : isOnline ? 'Loading song…' : 'Connect to load this song.'}</p>}
    <a className="text-button self-start" href={'https://music.youtube.com/watch?v=' + id} target="_blank" rel="noreferrer">Open in YouTube Music <ExternalLink size={15}/></a>
  </section>;
}
