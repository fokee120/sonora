import React, { useEffect, useMemo, useState } from 'react';
import { RefreshCw, Sparkles } from 'lucide-react';
import { useApp } from '../../context/AppContext.js';
import { TrackRow } from '../common/TrackRow.js';
import { findPlaylistSuggestions, playlistArtistSeeds } from '../../lib/playlistRecommendations.js';
import { playerEngine } from '../../lib/audio/PlayerEngine.js';
import { audioCache } from '../../lib/offline/AudioCache.js';
import type { Playlist, Track } from '../../types/index.js';
export function PlaylistSuggestions({ playlist }: {
    playlist: Playlist;
}) {
    const { tracks, isOnline } = useApp();
    const [suggested, setSuggested] = useState<Track[]>([]);
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(false);
    const [refresh, setRefresh] = useState(0);
    const key = playlist.trackIds.join('|');
    const artistsKey = useMemo(() => JSON.stringify(playlistArtistSeeds(playlist, tracks)), [tracks, key]);
    useEffect(() => {
      const controller = new AbortController();
      setLoading(true);
      setError('');
      void findPlaylistSuggestions(playlist, tracks, {
        artists: JSON.parse(artistsKey), online: isOnline, refresh, signal: controller.signal,
      }).then(({ items, partial }) => {
        if (controller.signal.aborted) return;
        setSuggested(items);
        if (partial) setError('Some suggestions could not be loaded.');
      }).catch(() => {}).finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
      return () => controller.abort();
    }, [playlist.id, key, isOnline, artistsKey, refresh]);
    useEffect(() => {
      audioCache.enqueue(suggested, audioCache.playlistPriority(playlist.id));
      playerEngine.setPlaylistRecommendations(playlist.id, playlist.trackIds, suggested);
    }, [suggested, key, playlist.id]);
    const visible = suggested.filter(track => !playlist.trackIds.includes(track.id));
    return <section className="space-y-3"><div className="flex items-center justify-between gap-3"><h2 className="text-lg font-semibold flex gap-2 items-center"><Sparkles size={18}/>Recommended next</h2><button className="player-icon text-blue-400" aria-label="Refresh playlist recommendations" title="Refresh playlist recommendations" disabled={loading} onClick={() => setRefresh(value => value + 1)}><RefreshCw size={18} className={loading ? 'animate-spin' : ''}/></button></div><p className="text-xs text-zinc-400">Continues after this playlist when repeat is off.</p>{error && <p className="text-sm text-zinc-400">{error}</p>}{!loading && visible.length === 0 && <p className="text-sm text-zinc-500">Add songs to find recommendations for this playlist.</p>}{visible.length > 0 && <div className="song-list">{visible.map((track, index) => <TrackRow key={track.id} track={track} index={index} tracksContext={visible}/>)}</div>}</section>;
}
