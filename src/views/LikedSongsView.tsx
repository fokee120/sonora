import React from 'react';
import { Heart, Play, Shuffle, Download, CheckCircle2, ArrowLeft } from 'lucide-react';
import { useApp } from '../context/AppContext.js';
import { usePlayer } from '../hooks/usePlayer.js';
import { TrackRow } from '../components/common/TrackRow.js';
import { offlineManager } from '../lib/offline/OfflineManager.js';

import type { Track } from '../types/index.js';
import { LIKED_PLAYLIST_ID as collectionId } from '../lib/likedSongs.js';

export const LikedSongsView: React.FC = () => {
  const { navigate, displayTracks: tracks, favorites, isOnline, downloadTrack } = useApp();

  const player = usePlayer({ progress: false, subscribeQueue: false });
  const byId = new Map<string, Track>(tracks.map(track => [track.id, track]));
  const likedTracks = [...favorites].reverse().flatMap(id => {
    const track = byId.get(id);
    return track ? [track] : [];
  });
  const playable = likedTracks.filter(track => isOnline || offlineManager.isTrackDownloaded(track.id));
  const playing = player.playlistId === collectionId && (player.isPlaying || player.isLoading);
  const allDownloaded =
    likedTracks.length > 0 &&
    likedTracks.every((t) => offlineManager.isTrackDownloaded(t.id));

  const handlePlayAll = (shuffle = false, startTrack?: (typeof likedTracks)[number]) => {
    if (!playable.length) return;
    if (!shuffle && !startTrack && playing) player.togglePlay();
    else void player.playPlaylist(collectionId, playable, shuffle, startTrack);
  };

  const handleDownloadAll = async () => {
    for (const track of likedTracks) {
      if (!offlineManager.isTrackDownloaded(track.id)) {
        await downloadTrack(track);
      }
    }
  };

  return (
    <div id="liked-songs-view" className="space-y-6 pb-12">
      <button className="text-button" onClick={() => navigate({type:"library"})}><ArrowLeft size={17}/>Back to Library</button>
      {/* Hero */}
      <div className="collection-hero flex flex-col sm:flex-row items-center sm:items-end gap-6 p-6 rounded-3xl bg-gradient-to-b from-rose-950/40 via-zinc-900 to-zinc-950 border border-zinc-800/80 shadow-xl">
        <div className="w-40 h-40 rounded-2xl bg-[#684c4b] flex items-center justify-center text-white shadow-2xl shrink-0">
          <Heart className="w-16 h-16 fill-white" />
        </div>

        <div className="flex-1 min-w-0 text-center sm:text-left space-y-2">
          <span className="text-[11px] font-semibold uppercase tracking-widest text-rose-400">
            Collection
          </span>
          <h1 className="text-3xl sm:text-5xl font-bold tracking-tight text-white truncate">
            Liked Songs
          </h1>
          <p className="text-xs text-zinc-400">
            {likedTracks.length} song{likedTracks.length === 1 ? '' : 's'} marked as favorite
          </p>

          <div className="flex flex-wrap items-center justify-center sm:justify-start gap-3 pt-3">
            <button
              onClick={() => handlePlayAll(false)}
              disabled={!playable.length}
              className="px-5 py-2.5 rounded-xl bg-white text-zinc-950 hover:bg-zinc-200 font-semibold text-xs flex items-center gap-2 transition shadow-lg disabled:opacity-40"
            >
              <Play className="w-4 h-4 fill-current ml-0.5" />
              <span>Play All</span>
            </button>

            <button
              onClick={() => handlePlayAll(true)}
              disabled={!playable.length}
              className="px-4 py-2.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 font-medium text-xs flex items-center gap-2 border border-zinc-700 transition disabled:opacity-40"
            >
              <Shuffle className="w-4 h-4" />
              <span>Shuffle</span>
            </button>

            {likedTracks.length > 0 && isOnline && !allDownloaded && (
              <button
                onClick={handleDownloadAll}
                className="px-4 py-2.5 rounded-xl bg-zinc-900 border border-zinc-800 text-zinc-300 hover:text-white hover:bg-zinc-800 font-medium text-xs flex items-center gap-2 transition"
              >
                <Download className="w-4 h-4" />
                <span>Download All Offline</span>
              </button>
            )}

            {allDownloaded && likedTracks.length > 0 && (
              <div className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-950/40 border border-emerald-800/40 text-xs text-emerald-400">
                <CheckCircle2 className="w-4 h-4" />
                <span>All Liked Songs Offline</span>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Tracks List */}
      <div className="song-list">
        {likedTracks.length === 0 ? (
          <div className="py-20 text-center text-zinc-500 text-xs">
            <p>You haven&apos;t liked any songs yet.</p>
            <p className="text-zinc-600 mt-1">
              Tap the heart icon on any track to add it to your favorites.
            </p>
          </div>
        ) : (
          likedTracks.map((track, idx) => (
            <TrackRow
              key={`liked-${track.id}`}
              track={track}
              index={idx}
              tracksContext={likedTracks}
              onPlay={() => player.currentTrack?.id === track.id ? player.togglePlay() : handlePlayAll(false, track)}
            />
          ))
        )}
      </div>
    </div>
  );
};
