import type { FC } from 'react';
import { CheckCircle2, Download, Loader2, Pause, Play, RotateCw } from 'lucide-react';
import { useApp } from '../../context/AppContext.js';
import { usePlayer } from '../../hooks/usePlayer.js';
import { offlineManager } from '../../lib/offline/OfflineManager.js';
import type { Track } from '../../types/index.js';
import { Artwork } from './Artwork.js';
import { notify } from './ToastHost.js';

export const PodcastEpisodeRow: FC<{ episode: Track; queue: Track[] }> = ({ episode, queue }) => {
  const { isOnline, isDownloaded, isDownloading, downloadTrack, removeDownload } = useApp();
  const player = usePlayer({ progress: false, subscribeQueue: false });
  const current = player.currentTrack?.id === episode.id;
  const playing = current && (player.isPlaying || player.isLoading);
  const downloaded = isDownloaded(episode.id);
  const downloading = isDownloading(episode.id);
  const state = offlineManager.getDownloadState(episode.id);
  const failed = state?.status === 'failed';
  const downloadLabel = downloading ? 'Cancel download for ' : downloaded ? 'Remove download for ' : failed ? 'Retry download for ' : 'Download ';
  const date = episode.releasedAt && new Date(episode.releasedAt);
  const time = date && Number.isFinite(+date) ? date.toLocaleDateString(undefined, { dateStyle: 'medium' }) : '';
  const subtitle = [episode.artist, time, episode.duration > 0 ? Math.max(1, Math.round(episode.duration / 60)) + ' min' : ''].filter(Boolean).join(' · ');

  async function changeDownload() {
    try {
      if (downloading) offlineManager.cancelDownload(episode.id);
      else if (downloaded) await removeDownload(episode.id);
      else await downloadTrack(episode);
    } catch {
      notify('Couldn’t update the episode download. Try again.', true);
    }
  }

  return <div className="song-row-shell podcast-episode-row" data-track-id={episode.id}>
    <div className="track-row group relative flex items-center gap-3 px-4 py-3" data-playing={playing || undefined}>
      <button className="podcast-episode-play" disabled={!isOnline && !downloaded} aria-label={(playing ? 'Pause ' : 'Play ') + episode.title}
        onClick={() => current ? player.togglePlay() : void player.playTrack(episode, queue)}>
        <Artwork track={episode} thumbnail="row" className="podcast-episode-art" />
        <span className="song-row-copy min-w-0"><strong className="block truncate">{episode.title}</strong><small className="block truncate">{subtitle}</small></span>
        {playing ? <Pause size={18} fill="currentColor"/> : <Play size={18} fill="currentColor"/>}
      </button>
      <button className="player-icon" aria-label={downloadLabel + episode.title} title={downloadLabel + episode.title}
        disabled={!isOnline && !downloading && !downloaded} onClick={() => void changeDownload()}>
        {downloading ? <Loader2 size={19} className="animate-spin"/> : downloaded ? <CheckCircle2 size={19}/> : failed ? <RotateCw size={18}/> : <Download size={19}/>}
      </button>
      {downloading && <span className="row-download-meter" role="progressbar" aria-label={'Download progress for ' + episode.title}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={state?.progress ?? 0}><span style={{ width: Math.max(2, state?.progress ?? 0) + '%' }}/></span>}
    </div>
    {failed && <p className="podcast-download-error" role="status">{state.error || 'This episode couldn’t be downloaded. Try again.'}</p>}
  </div>;
};
