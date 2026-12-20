import { ArrowUpRight, Check, ListMusic, Loader2, Music2, Play, Plus } from 'lucide-react';
import { Artwork } from './Artwork.js';
import { PlaylistCover } from './PlaylistCover.js';
import type { AiAction } from '../../lib/aiActions.js';
import type { CardState } from '../../lib/musicAssistant.js';
import type { Playlist, Track } from '../../types/index.js';

export function AiMusicCard({ action, label, track, playlist, state, disabled, onRetry, onOpen, onPlay, onQueue }: {
  action: AiAction; label: string; track?: Track; playlist?: Playlist; state?: CardState; disabled: boolean;
  onRetry: () => void; onOpen: (id: string) => void; onPlay: (track: Track) => void; onQueue: (track: Track) => void;
}) {
  const result = state?.result;
  const collection = result?.playlist || playlist;
  const tracks = [...new Map(result?.tracks?.map(item => [item.id, item])).values()];
  const song = tracks[0] ?? track;
  const singleSong = 'song' in action || (action.type === 'remove_from_queue' && !!song);
  const status = state?.pending ? <Loader2 className="animate-spin ai-action-status" size={19} aria-label="Applying action"/>
    : result ? <Check className="ai-action-status" size={18} aria-label="Action applied" aria-description={result.label}/>
    : state?.error && <button className="action-button" onClick={onRetry} disabled={disabled}>Retry</button>;
  const songControls = (item: Track) => <>
    <button className="player-icon" aria-label={'Play ' + item.title} onClick={() => onPlay(item)}><Play size={17} fill="currentColor"/></button>
    <button className="player-icon" aria-label={'Queue ' + item.title} onClick={() => onQueue(item)}><Plus size={19}/></button>
  </>;

  if (singleSong) return <div className="ai-music-card">
    <div className="ai-embedded-song ai-action-song">
      <div className="ai-card-icon">{song ? <Artwork track={song} thumbnail/> : <Music2 size={20}/>}</div>
      <span><strong>{song?.title || ('song' in action && action.song.title) || 'Song'}</strong>
        <small>{song?.artist || ('song' in action && action.song.artist) || ''}</small></span>
      {song && !state?.error && songControls(song)}
      {status}
    </div>
    {state?.error && <p className="ai-action-error" role="alert">{state.error}</p>}
  </div>;

  return <div className="ai-music-card">
    <div className="ai-music-card-head">
      <div className="ai-card-icon">{collection ? <PlaylistCover playlist={collection} tracks={tracks}/>
        : action.type === 'create_playlist' ? <ListMusic size={21}/> : <Music2 size={21}/>}</div>
      <div><small>{result ? result.label : label.startsWith('Create playlist') ? 'New playlist' : 'Sonora action'}</small>
        <strong>{result ? collection?.title || label : label}</strong></div>
      {status}
    </div>
    {!result && 'songs' in action && !!action.songs.length && <ul className="ai-proposed-tracks">{action.songs.map((reference, index) => <li key={index}>{reference.title || reference.id}{reference.artist ? ' · ' + reference.artist : ''}</li>)}</ul>}
    {result?.playlist && <button className="text-button" onClick={() => onOpen(result.playlist!.id)}>Open playlist <ArrowUpRight size={16}/></button>}
    {tracks.map(item => <div className="ai-embedded-song" key={item.id}>
      <Artwork track={item} thumbnail/><span><strong>{item.title}</strong><small>{item.artist}</small></span>
      {songControls(item)}
    </div>)}
    {Boolean(result?.unavailable?.length) && <p className="ai-proposed-tracks">Couldn’t add {result?.unavailable?.join(', ')}.</p>}
    {state?.error && <p className="ai-action-error" role="alert">{state.error}</p>}
  </div>;
}

