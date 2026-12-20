import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowUpRight, ChevronRight, Headphones, RotateCw, UserRound } from 'lucide-react';
import { useApp } from '../context/AppContext.js';
import { Artwork } from '../components/common/Artwork.js';
import { ArtistFollowButton } from '../components/common/ArtistFollowButton.js';
import { AlbumCards } from '../components/common/CatalogCards.js';
import { TrackRow } from '../components/common/TrackRow.js';
import { useCloudAccount } from '../lib/cloudAccount.js';
import { dbService } from '../lib/db.js';
import {
  buildArtistMix, discoveryDay, findFollowingArtist, followingArtists, followingSignature,
  readArtistMix, saveArtistMix, type ArtistMix,
} from '../lib/artistDiscovery.js';
import { recapArtistPhoto } from '../lib/recapArtistPhoto.js';
import { foldMusicName } from '../lib/ytmusic/recordingIdentity.js';
import type { AccountPreferences } from '../lib/accounts.js';
import type { Artist, CatalogBackRoute, Track } from '../types/index.js';
import './library-artists.css';

const artistsTab = { type: 'library', tab: 'artists' } as const;

const suggestedAlbumsRoute = { type: 'suggested-artist-albums' } as const;
const albumPreviewCount = 5;
const songPreviewCount = 6;

const ArtistPortrait: React.FC<{ artist: Artist; returnTo: CatalogBackRoute; resolvePhoto?: boolean }> = ({
  artist, returnTo, resolvePhoto,
}) => {
  const { navigate, isOnline } = useApp();
  const [resolvedPhoto, setResolvedPhoto] = useState<{ id: string; url: string } | null>(null);
  const { artworkUrl, id, name } = artist;

  useEffect(() => {
    if (!resolvePhoto || artworkUrl) return;
    const controller = new AbortController();
    const artistId = id.startsWith('catalog:') ? id.slice('catalog:'.length) : undefined;
    void recapArtistPhoto({ artistId, artist: name }, controller.signal).then(photo => {
      if (!controller.signal.aborted) setResolvedPhoto(photo);
    }).catch(() => {});
    return () => controller.abort();
  }, [artworkUrl, id, name, resolvePhoto, isOnline]);

  const photo = artworkUrl ? { id, url: artworkUrl } : resolvedPhoto;
  return <button className="artist-portrait" onClick={() => navigate({
    type: 'artist', id: artist.id, name: artist.name, returnTo,
  })}>
    <span className="artist-portrait-image">
      {photo ? <Artwork track={{ id: 'artist:' + photo.id, artworkUrl: photo.url }}/>
        : <UserRound size={29} aria-hidden="true"/>}
    </span>
    <strong>{artist.name}</strong>
  </button>;
};

function useArtistDiscovery(active: boolean) {
  const { artists, history, displayTracks, displayAlbums, favorites, isOnline, isLoadingLibrary } = useApp();
  const account = useCloudAccount();
  const uid = account.profile?.uid;
  const followed = useMemo(() => followingArtists(artists), [artists]);
  const signature = followingSignature(followed);
  const [day, setDay] = useState(discoveryDay);
  const [snapshot, setSnapshot] = useState<{ uid: string; mix: ArtistMix }>();
  const [state, setState] = useState<'loading' | 'ready' | 'unavailable'>('loading');
  const [retry, setRetry] = useState(0);
  const latest = useRef({ following: followed, tracks: displayTracks, albums: displayAlbums, history, favorites });
  latest.current = { following: followed, tracks: displayTracks, albums: displayAlbums, history, favorites };

  useEffect(() => {
    if (!active) return;
    const update = () => setDay(discoveryDay());
    update();
    document.addEventListener('visibilitychange', update);
    const timer = window.setInterval(update, 30_000);
    return () => {
      document.removeEventListener('visibilitychange', update);
      window.clearInterval(timer);
    };
  }, [active]);

  useEffect(() => {
    if (!active || !uid || !latest.current.following.length || isLoadingLibrary) return;
    const controller = new AbortController();
    const { signal } = controller;
    setState('loading');
    void (async () => {
      const stored = await readArtistMix(uid);
      signal.throwIfAborted();
      if (stored) setSnapshot({ uid, mix: stored });
      if (stored?.day === day && stored.following === signature || !isOnline && stored) {
        setState('ready');
        return;
      }
      const preferences = await dbService.getSetting<AccountPreferences | null>('sonora:account:preferences', null);
      signal.throwIfAborted();
      const input = { ...latest.current, day, preferences };
      try {
        const mix = await buildArtistMix(input, signal, isOnline);
        if (isOnline) await saveArtistMix(uid, mix);
        signal.throwIfAborted();
        setSnapshot({ uid, mix });
        setState('ready');
      } catch (error) {
        signal.throwIfAborted();
        if (!stored) setSnapshot({ uid, mix: await buildArtistMix(input, signal, false) });
        signal.throwIfAborted();
        setState('unavailable');
      }
    })().catch(() => { if (!signal.aborted) setState('unavailable'); });
    return () => controller.abort();
  }, [active, uid, signature, day, isOnline, isLoadingLibrary, retry]);

  const mix = snapshot?.uid === uid ? snapshot?.mix : undefined;
  const { albums, songs } = useMemo(() => {
    const followedIds = new Set(followed.map(artist => artist.id));
    return {
      albums: mix?.albums.filter(pick => followedIds.has(pick.artistId)).map(pick => pick.item) ?? [],
      songs: mix?.songs.filter(pick => followedIds.has(pick.artistId)).map(pick => pick.item) ?? [],
    };
  }, [followed, mix]);
  return { followed, uid, mix, albums, songs, state, retry: () => setRetry(value => value + 1) };
}

const SuggestedSongs: React.FC<{ songs: Track[]; uid: string; mixKey: string }> = ({ songs, uid, mixKey }) => {
  const { isOnline, isDownloaded } = useApp();
  const storageKey = 'sonora:artist-song-rotation:' + uid;
  const [rotation, setRotation] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
      if (saved?.mixKey === mixKey && Number.isSafeInteger(saved.rotation) && saved.rotation >= 0) return saved.rotation as number;
    } catch {}
    return 0;
  });
  const step = songs.length > songPreviewCount ? songPreviewCount : 1;
  const rotations = Math.ceil(songs.length / step);
  const offset = (rotation % rotations) * step;
  const visible = [...songs.slice(offset), ...songs.slice(0, offset)].slice(0, songPreviewCount);
  const playable = isOnline ? visible : visible.filter(track => isDownloaded(track.id));
  const rotate = () => {
    const next = (rotation + 1) % rotations;
    setRotation(next);
    try { localStorage.setItem(storageKey, JSON.stringify({ mixKey, rotation: next })); } catch {}
  };

  return <section className="section-stack" aria-labelledby="artist-song-heading">
    <div className="section-heading">
      <h2 id="artist-song-heading">Suggested songs</h2>
      {rotations > 1 && <button className="text-button artist-view-all" aria-label="Rotate suggested songs" onClick={rotate}>
        <RotateCw size={16}/> Rotate
      </button>}
    </div>
    <div className="song-list">{visible.map((track, index) => <TrackRow key={track.id} track={track} index={index} tracksContext={playable}/>)}</div>
  </section>;
};

export function LibraryArtists({ active }: { active: boolean }) {
  const { history, displayTracks, favorites, isOnline, navigate } = useApp();
  const { followed, uid, mix, albums, songs, state, retry } = useArtistDiscovery(active);
  const followingRail = useRef<HTMLDivElement>(null);
  const [followingOverflows, setFollowingOverflows] = useState(false);

  useLayoutEffect(() => {
    const rail = followingRail.current;
    if (!active || !rail) return;
    const measure = () => setFollowingOverflows(rail.scrollWidth > rail.clientWidth + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(rail);
    return () => observer.disconnect();
  }, [active, followed.length]);

  const familiarArtists = useMemo(() => {
    const tracks = new Map(displayTracks.map(track => [track.id, track]));
    const candidates = new Map<string, { artist: Artist; score: number }>();
    const add = (trackId: string, weight: number, fallback?: typeof displayTracks[number]) => {
      const track = tracks.get(trackId) ?? fallback;
      if (!track || track.source === 'podcast' || !track.artist || track.artist === 'Unknown Artist') return;
      const id = track.artistId ? 'catalog:' + track.artistId : 'name:' + encodeURIComponent(track.artist);
      if (findFollowingArtist(followed, id, track.artist)) return;
      const key = foldMusicName(track.artist);
      const previous = candidates.get(key);
      candidates.set(key, {
        artist: { id: track.artistId ? id : previous?.artist.id ?? id, name: track.artist, trackCount: 0, albumCount: 0 },
        score: (previous?.score ?? 0) + weight,
      });
    };
    for (const play of history.slice(0, 200)) add(play.trackId, 1, play.track);
    for (const id of favorites) add(id, 3);
    return [...candidates.values()].sort((a, b) => b.score - a.score).slice(0, 5).map(item => item.artist);
  }, [displayTracks, favorites, followed, history]);

  return <div className="artist-discovery">
    <section className="section-stack" aria-labelledby="artist-following-heading">
      <div className="section-heading">
        <h2 id="artist-following-heading">Following</h2>
        {followed.length > 0 && followingOverflows && <button className="text-button artist-view-all" onClick={() => navigate({type:'following-artists'})}>
          See all <ChevronRight size={16}/>
        </button>}
      </div>
      {followed.length ? <div className="artist-rail" ref={followingRail} data-native-swipe>
        {followed.map(artist => <ArtistPortrait key={artist.id} artist={artist} returnTo={artistsTab}/>)}
      </div> : <div className="artist-discovery-empty">
        <span className="artist-discovery-icon"><Headphones size={25}/></span>
        <div><h3>Keep up with your favorite artists</h3><p>Follow an artist to get a daily mix of their albums and songs.</p></div>
        <button className="action-button" onClick={() => navigate({ type: 'search', category: 'artists' })}>Find artists <ArrowUpRight size={16}/></button>
      </div>}
    </section>
    {followed.length > 0 && <>
      {state === 'loading' && !albums.length && !songs.length && <div className="skeleton-rows" role="status" aria-label="Finding recommendations"><i/><i/></div>}
      {!isOnline && <p className="artist-discovery-note">{mix ? 'Showing saved suggestions. Downloaded songs can play offline.' : 'Connect to get new artist suggestions.'}</p>}
      {state === 'unavailable' && isOnline && <p className="artist-discovery-note">New suggestions are temporarily unavailable. <button className="text-button" onClick={retry}>Try again</button></p>}
      {!!albums.length && <section className="section-stack artist-album-shelf" aria-labelledby="artist-album-heading">
        <div className="section-heading">
          <h2 id="artist-album-heading">Suggested albums</h2>
          {albums.length > albumPreviewCount && <button className="text-button artist-view-all" onClick={() => navigate(suggestedAlbumsRoute)}>
            See all <ChevronRight size={16}/>
          </button>}
        </div>
        <div className="artist-rail" data-native-swipe><AlbumCards albums={albums.slice(0, albumPreviewCount)} returnTo={artistsTab}/></div>
      </section>}
      {uid && mix && songs.length > 0 && <SuggestedSongs key={uid + ':' + mix.day + ':' + mix.following}
        uid={uid} mixKey={mix.day + ':' + mix.following} songs={songs}/>}
      {state === 'ready' && isOnline && !albums.length && !songs.length && <p className="artist-discovery-note">No suggestions for your followed artists today.</p>}
    </>}
    {!!familiarArtists.length && <section className="section-stack" aria-labelledby="familiar-artists-heading">
      <div className="section-heading"><h2 id="familiar-artists-heading">From your listening</h2></div>
      <div className="artist-rail" data-native-swipe>
        {familiarArtists.map(artist => <ArtistPortrait key={artist.id} artist={artist} returnTo={artistsTab} resolvePhoto={active}/>)}
      </div>
    </section>}
  </div>;
}

export function SuggestedArtistAlbumsView({ active }: { active: boolean }) {
  const { navigate } = useApp();
  const { albums, state, followed, retry } = useArtistDiscovery(active);
  return <div className="page-stack">
    <button className="text-button self-start" onClick={() => navigate(artistsTab)}><ArrowLeft size={17}/>Back to Library</button>
    <header className="page-heading"><h1>Suggested albums</h1></header>
    {albums.length > 0 ? <AlbumCards albums={albums} returnTo={suggestedAlbumsRoute}/>
      : state === 'loading' && followed.length > 0
        ? <div className="skeleton-rows" role="status" aria-label="Finding recommendations"><i/><i/></div>
        : state === 'unavailable'
          ? <p className="artist-discovery-note">Suggestions are temporarily unavailable. <button className="text-button" onClick={retry}>Try again</button></p>
          : <p className="artist-discovery-note">No album suggestions to show.</p>}
  </div>;
}

export function FollowingArtistsView({ active }: { active: boolean }) {
  const { artists, navigate } = useApp();
  const [query, setQuery] = useState('');
  const followed = followingArtists(artists);
  const visible = followed.filter(artist => artist.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  return <div id={active ? 'following-artists-view' : undefined} className="page-stack">
    <button className="text-button self-start" onClick={() => navigate(artistsTab)}><ArrowLeft size={17}/>Back to Library</button>
    <header className="page-heading"><div><h1>Following</h1><p className="collection-count">{followed.length} {followed.length === 1 ? 'artist' : 'artists'}</p></div></header>
    {!!followed.length && <input type="search" className="search-field artist-following-search" aria-label="Find followed artists"
      placeholder="Find followed artists…" value={query} onChange={event => setQuery(event.target.value)}/>}
    {!followed.length ? <div className="empty-state"><h2>No followed artists yet</h2><button className="action-button" onClick={() => navigate({ type: 'search', category: 'artists' })}>Find artists</button></div>
      : !visible.length ? <p className="artist-discovery-note">No artists match your search.</p>
      : <div className="artist-following-grid">{visible.map(artist => <div className="artist-following-entry" key={artist.id}>
        <ArtistPortrait artist={artist} returnTo={{ type: 'following-artists' }}/>
        <ArtistFollowButton artist={artist}/>
      </div>)}</div>}
  </div>;
}

