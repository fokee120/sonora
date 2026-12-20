import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Play, Shuffle, Download, CheckCircle2, Disc3, RefreshCw, WifiOff, Loader2, BookmarkCheck } from 'lucide-react';
import { useApp } from '../context/AppContext.js';
import { playTrack, usePlayer } from '../hooks/usePlayer.js';
import { foldMusicName, indexSavedRecordings, recordingVideoId } from '../lib/ytmusic/recordingIdentity.js';
import { revealPlaylistTrack } from '../components/navigation/revealPlaylistTrack.js';
import { TrackRow } from '../components/common/TrackRow.js';
import { Artwork } from '../components/common/Artwork.js';
import { SaveAlbumSheet } from '../components/playlist/SaveAlbumSheet.js';
import { notify } from '../components/common/ToastHost.js';
import { offlineManager } from '../lib/offline/OfflineManager.js';
import { getCatalogPage, getRecentAlbumPage, mergeCatalogPages, getAlbumForTrack, matchesAlbumRelease, pageAlbum, artistRoute, type CatalogPage } from '../lib/ytmusic/catalog.js';
import { catalogBackLabel, catalogBackRoute } from '../lib/navigation.js';
import type { Album, CatalogRoute } from '../types/index.js';
import { CirclePlus, Share } from 'lucide-react';
import { useAppearance } from '../lib/appearance.js';
import { formatCollectionDuration } from '../lib/collectionDuration.js';
import { SpotifyCollection, shareSonora } from '../components/spotify/SpotifyCollection.js';

export const AlbumDetailView: React.FC<{ route: Extract<CatalogRoute, { type: 'album' }>; active: boolean }> = ({ route, active }) => {
  const spotify = useAppearance().style === 'spotify';
  const root = useRef<HTMLDivElement>(null);
  const { currentTrack, shuffle, toggleShuffle } = usePlayer({progress:false,subscribeQueue:false});
  const albumId = route.id;
  const { displayAlbums, displayTracks, playlistTrackIds, favorites, navigate, isOnline, downloadAlbum, removeAlbumDownload, isDownloaded } = useApp();
  const [saveOpen, setSaveOpen] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [moreBusy, setMoreBusy] = useState(false);
  const [preparingDownload, setPreparingDownload] = useState(false);
  const fromLibrary = !!route.fromLibrary;
  useEffect(() => { if (!active) setSaveOpen(false); }, [active]);

  let hint = { title: '', artist: '' };
  if (albumId.startsWith('name:')) {
    try { hint = JSON.parse(decodeURIComponent(albumId.slice(5))); } catch {}
  }
  hint = { title: route.title || hint.title, artist: route.artist || hint.artist };
  const { title, artist } = hint;
  const sourceArtworkUrl = route.sourceArtworkUrl;
  const expectedRelease = { title, artworkUrl: sourceArtworkUrl };
  const stored = displayAlbums.find(item => item.id === albumId && matchesAlbumRelease(expectedRelease, item));
  const storedId = stored?.id;
  const recentAlbum = () => {
    // A name-only cache entry has no edition information when a cover is available.
    if (sourceArtworkUrl && !albumId.startsWith('catalog:')) return null;
    const result = getRecentAlbumPage(albumId, title, artist);
    return result && result.kind === 'album' && matchesAlbumRelease(expectedRelease, result) ? result : null;
  };
  const [page, setPage] = useState(recentAlbum);
  const [loading, setLoading] = useState(!storedId && !page);

  useEffect(() => {
    setError('');
    const recent = storedId ? null : recentAlbum();
    setPage(recent);
    if (storedId || recent) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    void (async () => {
      try {
        const result = await getAlbumForTrack(albumId, title, artist, sourceArtworkUrl, controller.signal, retry > 0);
        if (!controller.signal.aborted) setPage(result);
      } catch (error) {
        if (!controller.signal.aborted) setError(error instanceof Error ? error.message : 'Couldn’t load this album.');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [albumId, storedId, title, artist, sourceArtworkUrl, isOnline, retry]);

  const catalog = useMemo(() => page ? pageAlbum(page) : null, [page]);
  const saved = stored || (catalog && displayAlbums.find(item => item.id === catalog.id));
  const fallback = useMemo(() => !saved && !catalog
    ? displayTracks.filter(track => foldMusicName(track.album) === foldMusicName(title)
      && foldMusicName(track.albumArtist || track.artist) === foldMusicName(artist)
      && matchesAlbumRelease({ title, artworkUrl: sourceArtworkUrl }, { title: track.album, artworkUrl: track.artworkUrl })) : [],
  [saved, catalog, displayTracks, title, artist, sourceArtworkUrl]);
  const album: Album = saved || catalog || {
    id: albumId, title, artist, tracks: fallback, trackCount: fallback.length,
    artworkUrl: sourceArtworkUrl || fallback[0]?.artworkUrl,
    duration: fallback.reduce((total, track) => total + track.duration, 0),
  };
  const tracks = album.tracks || [];
  const savedRecordings = useMemo(() => indexSavedRecordings(displayTracks.filter(track =>
    playlistTrackIds.has(track.id) || (spotify && favorites.has(track.id)))), [displayTracks, playlistTrackIds, spotify, favorites]);
  const currentAlbumTrack = useMemo(() => {
    if (!currentTrack) return undefined;
    const currentVideo = recordingVideoId(currentTrack);
    const direct = tracks.find(track => track.id === currentTrack.id || (currentVideo && recordingVideoId(track) === currentVideo));
    if (direct) return direct;
    const title = foldMusicName(currentTrack.title);
    const artist = foldMusicName(currentTrack.artist);
    if (!title || !artist) return undefined;
    const matches = tracks.filter(track => foldMusicName(track.title) === title && foldMusicName(track.artist) === artist);
    return matches.length === 1 ? matches[0] : undefined;
  }, [tracks, currentTrack]);
  const revealTrackId = route.reveal && currentTrack?.id === route.reveal.trackId ? currentAlbumTrack?.id : undefined;
  useEffect(() => {
    if (!active || loading || !revealTrackId) return;
    const pane = root.current?.closest<HTMLElement>('.main-scroll');
    if (pane) return revealPlaylistTrack(pane, revealTrackId);
  }, [active, loading, revealTrackId, route.reveal]);
  const available = isOnline ? tracks : tracks.filter(track => isDownloaded(track.id));
  const artistId = album.artistId || route.artistId;
  const downloadStatus = offlineManager.getAlbumDownloadStatus(album);
  const downloading = downloadStatus === 'downloading';
  const downloaded = downloadStatus === 'downloaded' && (!!saved || !page?.continuation);
  const downloadLabel = downloading ? 'Cancel album downloads' : downloaded ? 'Remove album download' : 'Download album';

  const nextPage = async (current: CatalogPage) => {
    const next = await getCatalogPage(current.browseId, undefined, current.continuation);
    return mergeCatalogPages(current, next);
  };

  const loadAlbum = async () => {
    if (!saved && !catalog) throw new Error('Connect to load this album’s full track list.');
    if (saved || !page?.continuation) return album;
    let full = page;
    const seen = new Set<string>();
    while (full.continuation) {
      if (seen.has(full.continuation)) throw new Error('Couldn’t load the complete album. Try again.');
      seen.add(full.continuation);
      full = await nextPage(full);
    }
    setPage(full);
    return pageAlbum(full);
  };

  const back = catalogBackRoute(route);

  // Active only when the playing track belongs to this album and global
  // shuffle is on — an unrelated album must not claim the state.
  const shuffleActive = shuffle && !!currentAlbumTrack;
  const play = (shuffleMode = false) => {
    if (!available.length) return;
    const start = shuffleMode ? available[Math.floor(Math.random() * available.length)] : available[0];
    // Queue stays in album order; the engine shuffles upcoming tracks and
    // records the mode, so this pill (and every other shuffle control)
    // reflects reality and toggling off restores album order.
    void playTrack(start, available, shuffleMode);
  };
  // When a track from this album is already playing, the Shuffle control
  // only toggles shuffle — current song keeps playing, queue continues
  // from it in (un)shuffled order. Never restart the album.
  const toggleCollectionShuffle = () => {
    if (currentAlbumTrack) toggleShuffle();
    else play(!shuffleActive);
  };

  const updateDownload = async () => {
    try {
      if (downloading) {
        offlineManager.cancelAlbumDownloads(album);
        notify('Album downloads cancelled');
      } else if (downloaded) {
        await removeAlbumDownload(album);
        notify('Album download removed');
      } else {
        setPreparingDownload(true);
        await downloadAlbum(await loadAlbum());
        notify('Album added to downloads');
      }
    } catch {
      notify('Couldn’t update album downloads.', true);
    } finally {
      setPreparingDownload(false);
    }
  };

  const albumCover = album.artworkUrl
    ? <Artwork track={{ id: 'album:' + album.id, artworkUrl: album.artworkUrl }} alt={album.title}/>
    : <Disc3 size={52}/>;
  const canSave = !!saved || !!(catalog && tracks.length && !loading);
  const cannotDownload = !tracks.length || (preparingDownload && !downloading) || (!downloaded && !downloading && (!isOnline || (!saved && !catalog)));
  const goArtist = () => navigate(artistRoute({ artist: album.artist, artistId }));
  return <div ref={root} id={active ? 'album-detail-view' : undefined} className="page-stack">
    {spotify ? <SpotifyCollection title={album.title || 'Album'} cover={albumCover}
      tint={{ id: 'album:' + album.id, artworkUrl: album.artworkUrl }} back={() => navigate(back)} backLabel={catalogBackLabel(back)}
      meta={album.artist && <button onClick={goArtist}>{album.artist}</button>}
      details={loading && !saved ? <span className="album-metadata-skeleton" aria-label="Loading album details"/> : ['Album', album.year, formatCollectionDuration(album.duration)].filter(Boolean).join(' · ')}
      actions={<>
        <button className="player-icon" aria-label={saved ? 'In Library' : 'Save album'} disabled={!canSave} onClick={() => setSaveOpen(true)}>{saved ? <CheckCircle2 size={23}/> : <CirclePlus size={23}/>}</button>
        <button className="player-icon" title={downloadLabel} aria-label={downloadLabel} disabled={cannotDownload} onClick={() => void updateDownload()}>
          {downloading || preparingDownload ? <Loader2 className="animate-spin" size={22}/> : downloaded ? <CheckCircle2 size={22}/> : <Download size={22}/>}
        </button>
        <button className="player-icon" aria-label="Share album" onClick={() => void shareSonora([album.title, album.artist].filter(Boolean).join(' · '))}><Share size={21}/></button>
        <span className="spotify-action-spacer"/>
        <button className="player-icon" aria-label="Shuffle album" aria-pressed={shuffleActive} disabled={!available.length} onClick={toggleCollectionShuffle}><Shuffle size={23}/></button>
        <button className="spotify-play-circle" aria-label="Play" disabled={!available.length} onClick={() => play()}><Play size={23} fill="currentColor"/></button>
      </>}
    /> : <>
    <button className="text-button self-start album-back" onClick={() => navigate(back)}>
      <ArrowLeft size={17} />{catalogBackLabel(back)}
    </button>
    <header className="album-profile">
      <div className="album-profile-art">{album.artworkUrl
        ? <Artwork track={{ id: 'album:' + album.id, artworkUrl: album.artworkUrl }} alt={album.title} />
        : <Disc3 size={52} />}</div>
      <div>
        <p className="eyebrow">ALBUM{album.year ? ' / ' + album.year : ''}</p>
        <h1>{album.title || 'Album'}</h1>
        {album.artist && <button className="album-artist-link" onClick={() => navigate(artistRoute({ artist: album.artist, artistId }))}>{album.artist} ↗</button>}
        {loading && !saved ? <span className="album-metadata-skeleton" aria-label="Loading album details"/> : <p className="collection-count">{tracks.length} {tracks.length === 1 ? 'song' : 'songs'}{album.duration ? ' · ' + Math.round(album.duration / 60) + ' min' : ''}</p>}
        <div className="album-actions">
          <button className="action-button" disabled={!saved && (!catalog || !tracks.length || loading)} onClick={() => setSaveOpen(true)}>
            {saved && <BookmarkCheck size={17} />}{saved ? 'In Library' : 'Save album'}
          </button>
          <button className="primary-button" disabled={!available.length} onClick={() => play()}><Play size={17} fill="currentColor" />Play</button>
          <button className="action-button" disabled={!available.length} aria-pressed={shuffleActive} onClick={toggleCollectionShuffle}><Shuffle size={17} />Shuffle</button>
          <button className="player-icon outlined-icon" title={downloadLabel} aria-label={downloadLabel}
            disabled={!tracks.length || (preparingDownload && !downloading) || (!downloaded && !downloading && (!isOnline || (!saved && !catalog)))}
            onClick={() => void updateDownload()}>
            {downloading || preparingDownload ? <Loader2 className="animate-spin" size={19} />
              : downloaded ? <CheckCircle2 size={19} /> : <Download size={19} />}
          </button>
        </div>
      </div>
    </header></>}
    {!isOnline && <p className="inline-message"><WifiOff size={16} />{available.length
      ? 'Downloaded tracks are available offline.' : 'Download this album when you’re online to listen offline.'}</p>}
    {error && !saved && <div role="alert" className="error-card">
      <p>{error}</p><button className="action-button" onClick={() => setRetry(value => value + 1)}><RefreshCw size={16} />Try again</button>
    </div>}
    {loading && !saved && <div role="status" aria-label="Loading album" className="skeleton-rows"><i /><i /><i /></div>}
    {!!tracks.length && (!loading || !!saved) && <section className="section-stack">
      <h2>Tracks</h2>
      <div className="song-list">{tracks.map((track, index) => (
        <TrackRow key={track.id} track={track} index={index} tracksContext={available} showAlbum={false} currentOverride={currentAlbumTrack?.id === track.id} playlistAliases={savedRecordings(track)} />
      ))}</div>
    </section>}
    {!saved && page?.continuation && <button className="action-button self-start" disabled={moreBusy || !isOnline}
      onClick={async () => {
        setMoreBusy(true);
        try { setPage(await nextPage(page)); }
        catch { setError('Couldn’t load more songs. Try again.'); }
        finally { setMoreBusy(false); }
      }}>{moreBusy ? 'Loading…' : 'Load more songs'}</button>}
    {active && saveOpen && <SaveAlbumSheet album={album} saved={!!saved} loadAlbum={loadAlbum}
      onClose={() => setSaveOpen(false)} onRemoved={() => { if (fromLibrary) navigate({ type: 'library' }); }} />}
  </div>;
};
