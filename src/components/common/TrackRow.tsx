import { getSwipePlaylist, rememberSwipePlaylist } from '../../lib/swipePlaylist.js';
import React, { useEffect, useRef, useState } from 'react';
import { useSwipeGesture } from '../../hooks/useSwipeGesture.js';
import { Artwork } from './Artwork.js';
import { observeSongRow } from './songRowVisibility.js';
import { SongOptions } from './SongOptions.js';
import {
  Play,
  Pause,
  Heart,
  Check,
  Loader2,
  MoreHorizontal,
  Plus,
  ListPlus,
} from 'lucide-react';
import { Track } from '../../types/index.js';
import { useApp } from '../../context/AppContext.js';
import { usePlayer } from '../../hooks/usePlayer.js';
import { offlineManager } from '../../lib/offline/OfflineManager.js';
import { artistRoute } from '../../lib/ytmusic/catalog.js';
import { notify } from './ToastHost.js';
import { playUiSound } from '../../lib/uiFeedback.js';
import { useAppearance } from '../../lib/appearance.js';
import { cancelPlaylistTrackReveal } from '../navigation/revealPlaylistTrack.js';
import { hintResolveTrack } from '../../lib/playHints.js';
import { audioCache } from '../../lib/offline/AudioCache.js';

interface TrackRowProps {
  track: Track;
  index: number;
  tracksContext?: Track[];
  showAlbum?: boolean;
  labelType?: string;
  reason?: string;
  queueSource?: import('../../types/index.js').QueueSource;
  onPlay?: () => void;
  onSelect?: () => void;
  onRemoveFromPlaylist?: () => Promise<void>;
  currentOverride?: boolean;
  playlistAliases?: readonly string[];
}

export const TrackRow: React.FC<TrackRowProps> = (props) => {
  const holder = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [height, setHeight] = useState(73);
  useEffect(() => {
    const element = holder.current;
    if (!element || typeof IntersectionObserver === 'undefined') { setVisible(true); return; }
    let prepared = false;
    return observeSongRow(element, inside => {
      if (inside === prepared) return;
      // Preserve the height of rows with extra metadata. Untouched rows need no layout reads.
      const measuredHeight = !inside && element.offsetHeight;
      if (measuredHeight) setHeight(measuredHeight);
      prepared = inside;
      setVisible(inside);
    });
  }, []);

  return <div ref={holder} data-track-id={props.track.id} className="track-row-slot"
    data-row-title={visible ? undefined : props.track.title} data-row-artist={visible ? undefined : props.track.artist}
    aria-hidden={visible ? undefined : true} style={visible ? undefined : { minHeight: height }}
    onAnimationEnd={event => {
      if (event.target === event.currentTarget && event.animationName === 'track-row-arrive') {
        event.currentTarget.classList.remove('track-row-arriving');
      }
    }}>
    {visible && <TrackRowContent {...props} />}
  </div>;
};

const TrackRowContent: React.FC<TrackRowProps> = ({
  track,
  index,
  tracksContext,
  showAlbum = true,
  labelType,
  reason,
  onRemoveFromPlaylist,
  onPlay,
  onSelect,
  queueSource,
  currentOverride,
  playlistAliases,
}) => {
  const {
    navigate,
    addTracksToLibrary,
    saveLikedSong,
    isFavorite,
    toggleFavorite,
    isDownloaded,
    isDownloading,
    playlists,
    playlistTrackIds,
    setPlaylistPickerTrack,
    addTrackToPlaylist,
    isOnline,
  } = useApp();

  const { currentTrack, isPlaying, isLoading, playTrack, togglePlay, addToQueue } = usePlayer({ progress: false, subscribeQueue: false });

  const [showMenu, setShowMenu] = useState(false);
  const [savingPlaylist, setSavingPlaylist] = useState(false);
  const [playHighlight, setPlayHighlight] = useState<'requested' | 'visible' | null>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const swipeActionsRef = useRef<HTMLDivElement>(null);
  const swipeFrame = useRef<number | null>(null);
  useEffect(() => () => { if (swipeFrame.current !== null) cancelAnimationFrame(swipeFrame.current); }, []);
  const [notice, setNoticeState] = useState<{ text: string; exiting: boolean } | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const actionsResetTimer = useRef<number | null>(null);

  const setNotice = (text: string) => {
    if (noticeTimerRef.current !== null) {
      clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    if (!text) {
      setNoticeState(null);
      return;
    }
    setNoticeState({ text, exiting: false });
  };

  useEffect(() => {
    if (!notice) return;
    if (notice.exiting) {
      noticeTimerRef.current = window.setTimeout(() => {
        setNoticeState(null);
        noticeTimerRef.current = null;
      }, 300);
      return () => {
        if (noticeTimerRef.current !== null) {
          clearTimeout(noticeTimerRef.current);
          noticeTimerRef.current = null;
        }
      };
    }
    noticeTimerRef.current = window.setTimeout(() => {
      setNoticeState(prev => (prev ? { ...prev, exiting: true } : null));
      noticeTimerRef.current = null;
    }, 1700);
    return () => {
      if (noticeTimerRef.current !== null) {
        clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = null;
      }
    };
  }, [notice?.text, notice?.exiting]);

  const resetActions = () => {
    if (actionsResetTimer.current !== null) {
      clearTimeout(actionsResetTimer.current);
      actionsResetTimer.current = null;
    }
    const actions = swipeActionsRef.current;
    if (actions) {
      delete actions.dataset.direction;
      actions.style.transition = 'none';
      actions.style.clipPath = 'inset(0 100% 0 0)';
    }
  };

  useEffect(() => {
    return () => {
      if (actionsResetTimer.current !== null) clearTimeout(actionsResetTimer.current);
      if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current);
    };
  }, []);

  const playlistSaveInProgress = useRef(false);
  const spotify = useAppearance().style === 'spotify';
  const savedToPlaylist = playlistTrackIds.has(track.id) || !!playlistAliases?.some(id => playlistTrackIds.has(id))
    || spotify && (isFavorite(track.id) || !!playlistAliases?.some(isFavorite));
  const playlistActionLabel = savedToPlaylist ? 'Manage playlists for ' + track.title : spotify ? 'Add to Library' : 'Add ' + track.title + ' to playlist';

  const addToLastPlaylist = async () => {
    if (playlistSaveInProgress.current) return;
    const destination = playlists.find(playlist => !playlist.savedFrom && playlist.id === getSwipePlaylist());
    if (!destination) {
      rememberSwipePlaylist(null);
      setPlaylistPickerTrack(track, playlistAliases);
      return;
    }
    if (destination.trackIds.includes(track.id) || playlistAliases?.some(id => destination.trackIds.includes(id))) {
      setNotice('Already in ' + destination.title);
      return;
    }

    playlistSaveInProgress.current = true;
    setSavingPlaylist(true);
    try {
      await addTracksToLibrary([track]);
      if (await addTrackToPlaylist(destination.id, track.id)) {
        setNotice('Added to ' + destination.title);
      } else {
        if (getSwipePlaylist() === destination.id) rememberSwipePlaylist(null);
        setPlaylistPickerTrack(track, playlistAliases);
      }
    } catch {
      notify('Couldn’t add this song. Try again.', true);
    } finally {
      playlistSaveInProgress.current = false;
      setSavingPlaylist(false);
    }
  };
  const songGestures = useSwipeGesture({
    lockHorizontal: true,
    maxDrag: 10000,
    onDrag: offset => {
      const row = rowRef.current;
      if (!row) return;
      if (swipeFrame.current !== null) cancelAnimationFrame(swipeFrame.current);
      // Theme row fills can be translucent: only expose actions in the strip
      // uncovered by an intentional horizontal drag, never through the row itself.
      const actions = swipeActionsRef.current;
      if (offset === 0) {
        swipeFrame.current = null;
        if (!actions?.dataset.direction) return;
        row.style.transition = 'transform .32s cubic-bezier(.22, 1, .36, 1)';
        row.style.transform = 'translate3d(0,0,0)';
        if (actions) {
          if (actions.dataset.direction) {
            actions.style.transition = 'clip-path .32s cubic-bezier(.22, 1, .36, 1)';
            actions.style.clipPath = actions.dataset.direction === 'left' ? 'inset(0 0 0 100%)' : 'inset(0 100% 0 0)';
            if (actionsResetTimer.current !== null) clearTimeout(actionsResetTimer.current);
            actionsResetTimer.current = window.setTimeout(resetActions, 340);
          } else {
            resetActions();
          }
        }
      } else {
        if (actionsResetTimer.current !== null) {
          clearTimeout(actionsResetTimer.current);
          actionsResetTimer.current = null;
        }
        if (actions) {
          actions.style.transition = 'none';
          actions.dataset.direction = offset > 0 ? 'right' : 'left';
          const covered = 'max(0px, calc(100% - ' + Math.abs(offset) + 'px))';
          actions.style.clipPath = offset > 0 ? 'inset(0 ' + covered + ' 0 0)' : 'inset(0 0 0 ' + covered + ')';
        }
        row.style.transition = 'none';
        row.style.willChange = 'transform';
        swipeFrame.current = requestAnimationFrame(() => {
          if (rowRef.current) rowRef.current.style.transform = `translate3d(${offset}px,0,0)`;
          swipeFrame.current = null;
        });
      }
    },
    exclude: 'button, a, [data-sonora-overlay]',
    onRight: () => {
      if (!isOnline && !isDownloaded(track.id)) {
        setNotice('Download this song to queue it offline');
        return;
      }
      const added = addToQueue(track, queueSource);
      setNotice(added ? 'Added to queue' : 'Already in queue');
      if (added && spotify) {
        const row = rowRef.current;
        if (row) {
          row.getAnimations().filter(animation => animation.id === 'song-queue-highlight').forEach(animation => animation.cancel());
          row.animate([{ backgroundColor: 'var(--playlist-reveal-fill)' }, { backgroundColor: 'transparent' }], {
            id: 'song-queue-highlight', duration: matchMedia('(prefers-reduced-motion: reduce)').matches ? 100 : 640, easing: 'ease-out',
          });
        }
      }
    },
    onLeft: () => {
      void addToLastPlaylist();
    }
  });

  const isCurrent = currentOverride ?? currentTrack?.id === track.id;
  const isCurrentlyPlaying = isCurrent && isPlaying;
  const playbackAccepted = isCurrent && (isPlaying || isLoading);
  useEffect(() => {
    if (playHighlight === 'requested' && playbackAccepted) setPlayHighlight('visible');
    else if (playHighlight === 'visible' && !isCurrent) setPlayHighlight(null);
  }, [playHighlight, playbackAccepted, isCurrent]);
  useEffect(() => {
    if (!playHighlight) return;
    const timeout = window.setTimeout(() => setPlayHighlight(null), playHighlight === 'visible' ? 400 : 1000);
    return () => window.clearTimeout(timeout);
  }, [playHighlight]);
  const downloaded = isDownloaded(track.id);
  const downloading = isDownloading(track.id);
  const downloadState = offlineManager.getDownloadState(track.id);
  const favorite = isFavorite(track.id);
  const unavailable=!isOnline&&!downloaded;

  const activateTrack = () => {
    if (rowRef.current) cancelPlaylistTrackReveal(rowRef.current);
    setPlayHighlight(playbackAccepted ? null : 'requested');
    onSelect?.();
    if (onPlay) onPlay();
    else if (isCurrent) togglePlay();
    else playTrack(track, tracksContext);
  };

  const handlePlayClick = (e: React.MouseEvent) => {
    if (unavailable || (e.target as HTMLElement).closest('[data-sonora-overlay]')) return;
    e.stopPropagation();
    playUiSound('tap');
    activateTrack();
  };

  const formatBytes = (bytes: number) => bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

  const formatDuration = (seconds: number) => {
    if (!seconds || !Number.isFinite(seconds)) return '--:--';
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
  };

  return (
    <div className="song-row-shell relative overflow-hidden">
    <div ref={swipeActionsRef} aria-hidden="true" className="song-swipe-underlay absolute inset-0 flex items-center justify-between px-5"><span className="song-swipe-action"><ListPlus size={23}/>Queue</span><span className="song-swipe-action"><Plus size={23}/>Playlist</span></div>
    <div
      ref={rowRef}
      style={{touchAction:'pan-y'}}
      data-current={isCurrent}
      data-play-selection={playHighlight === 'visible' && isCurrent ? '' : undefined}
      data-offline-unavailable={unavailable}
      title={unavailable?'Download this song to play it offline':undefined}
      onTransitionEnd={event => {
        if (event.target === event.currentTarget && event.propertyName === 'transform') {
          event.currentTarget.style.willChange = '';
          resetActions();
        }
      }}
      {...songGestures}
      data-song-swipe
      role="group" tabIndex={unavailable?-1:0} aria-label={track.title + " by " + track.artist}
      onKeyDown={e => { if (!unavailable && e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); activateTrack(); } }}
      id={`track-row-${track.id}`}
      onClick={handlePlayClick}
      onPointerDown={event => { if (!unavailable && event.isPrimary && event.button === 0) { hintResolveTrack(track); audioCache.hintTrack(track); } }}
      className={`track-row group relative flex items-center gap-3 px-4 py-3 transition cursor-pointer select-none ${
        isCurrent
          ? 'bg-white/[0.07] text-white shadow-xs'
          : 'text-zinc-300'
      }`}
    >
      {/* Index or Play indicator */}
      <div className="w-8 shrink-0 flex items-center justify-center text-xs font-mono text-zinc-500">
        <button
          onClick={handlePlayClick}
          disabled={unavailable}
          aria-label={(isCurrentlyPlaying ? "Pause " : "Play ") + track.title}
          className="w-7 h-7 rounded-full flex items-center justify-center transition group-hover:bg-blue-600 group-hover:text-white"
        >
          {isCurrentlyPlaying ? (
            <div className="flex items-end justify-center gap-0.5 h-3.5 w-3.5">
              <span className="w-0.5 bg-blue-400 animate-pulse h-full"></span>
              <span className="w-0.5 bg-blue-400 animate-pulse h-2/3"></span>
              <span className="w-0.5 bg-blue-400 animate-pulse h-4/5"></span>
            </div>
          ) : isCurrent ? (
            <Play className="w-3.5 h-3.5 fill-blue-400 text-blue-400" />
          ) : (
            <>
              <span className="group-hover:hidden">{index + 1}</span>
              <Play className="w-3.5 h-3.5 fill-white text-white hidden group-hover:block ml-0.5" />
            </>
          )}
        </button>
      </div>

      {/* Artwork thumbnail */}
      <div className="relative w-12 h-12 rounded-lg overflow-hidden shrink-0 bg-zinc-900 border border-white/10">
        <Artwork
          track={track}
          alt={track.album}
          className="w-full h-full object-cover"
          thumbnail="row"
        />
      </div>

      {/* Track Title & Artist */}
      <div className="song-row-copy flex-1 min-w-0">
        <div>
          <p
            className={`text-sm font-medium truncate ${
              isCurrent ? 'text-blue-400 font-semibold' : 'text-zinc-100 group-hover:text-white'
            }`}
          >
            {track.title}
          </p>
        </div>
        <p className="text-xs text-zinc-400 truncate mt-0.5">
          {labelType && <span>{labelType} · </span>}
          <button className="artist-link" onClick={e=>{e.stopPropagation();onSelect?.();navigate(artistRoute(track));}}>{track.artist}</button>
          {showAlbum && track.album && (
            <span className="text-zinc-600 hidden md:inline"> • {track.album}</span>
          )}
        </p>
        {reason && <p className="text-[11px] text-zinc-500 truncate mt-0.5">{reason}</p>}
        {downloadState?.status === 'failed' && (
          <p role="alert" className="text-xs text-rose-300 mt-1 break-words">
            {downloadState.error || 'Download failed. Please try again.'}
          </p>
        )}

      </div>

      {/* Album name column (desktop) */}
      {showAlbum && (
        <div className="hidden lg:block w-48 truncate text-xs text-zinc-400">
          {track.album}
        </div>
      )}

      <div className="song-row-actions flex items-center gap-2 shrink-0">
        {/* Favorite Heart */}
        <button
          onClick={(e) => {
            e.stopPropagation();
            playUiSound(favorite ? 'toggle' : 'success');
            void addTracksToLibrary([track]).then(() => toggleFavorite(track.id)).then(() => notify(favorite ? 'Removed from liked songs' : 'Saved to liked songs')).catch(() => notify('Couldn’t save this song. Try again.', true));
          }}
          className={`p-1.5 transition ${
            favorite
              ? 'text-rose-500 hover:text-rose-400'
              : 'text-zinc-500 hover:text-white opacity-0 group-hover:opacity-100'
          }`}
          title={favorite ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
        >
          <Heart className={`w-4 h-4 ${favorite ? 'fill-rose-500' : ''}`} />
        </button>

        {/* Duration */}
        {track.duration > 0 && Number.isFinite(track.duration) && <span className={`text-xs font-mono text-zinc-500 w-10 text-right ${downloading ? 'hidden sm:inline' : ''}`}>
          {formatDuration(track.duration)}
        </span>}

        <button
          className="song-row-playlist-action"
          data-saved={savedToPlaylist}
          title={playlistActionLabel}
          aria-label={playlistActionLabel}
          disabled={savingPlaylist}
          onClick={event => {
            event.stopPropagation();
            if (savedToPlaylist) setPlaylistPickerTrack(track, playlistAliases);
            else if (spotify) void saveLikedSong(track).then(() => notify('Added to Liked Songs')).catch(() => notify('Couldn’t save this song.', true));
            else void addToLastPlaylist();
          }}
        >
          {savingPlaylist ? <Loader2 size={18} className="animate-spin" aria-hidden="true" />
            : savedToPlaylist ? <span className="spotify-save-check" aria-hidden="true"><Check size={20} strokeWidth={2.5}/></span>
            : <Plus size={20} aria-hidden="true" />}
        </button>

        {/* Context Menu Button */}
        <div className="relative">
          <button
            onClick={(e) => {
              e.stopPropagation();
              setShowMenu(!showMenu);
            }}
            className="p-1.5 text-zinc-500 hover:text-white rounded-lg opacity-0 group-hover:opacity-100 transition"
            title="More options"
          >
            <MoreHorizontal className="w-4 h-4" />
          </button>


          {showMenu && <SongOptions track={track} playlistAliases={playlistAliases} onClose={() => setShowMenu(false)} onSelect={onSelect}
            queueSource={queueSource} onRemoveFromPlaylist={onRemoveFromPlaylist}/>}
        </div>
      </div>
      {downloading && <span className="row-download-meter" role="progressbar" aria-label={"Download progress for " + track.title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={downloadState?.progress || 0}><span style={{width: Math.max(2,downloadState?.progress || 0) + "%"}}/></span>}
      {notice && (
        <span
          role="status"
          className={`song-notice${notice.exiting ? ' song-notice-leaving' : ' song-notice-entering'}`}
        >
          <span className="song-notice-content">{notice.text}</span>
        </span>
      )}
    </div>
    </div>
  );
};
