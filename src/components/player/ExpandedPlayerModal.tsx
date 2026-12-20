import { GothamScene, GothamVolume } from '../common/Gotham.js';
import { LIKED_PLAYLIST_ID } from '../../lib/likedSongs.js';
import { AeroAtmosphere } from './AeroAtmosphere.js';
import { ComicStage } from '../common/ComicScene.js';
import {Maximize2} from 'lucide-react';
import React, { useState, useCallback, useContext, useMemo, useEffect } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ChevronDown, ChevronRight, FileText, ListMusic, ListPlus, Loader2 } from 'lucide-react';
import { Play, Pause, SkipBack, SkipForward, Shuffle, Repeat, Repeat1, Heart } from '../common/ThemeIcons.js';
import { albumRoute, artistRoute } from '../../lib/ytmusic/catalog.js';
import { usePlayer } from '../../hooks/usePlayer.js';
import { useApp } from '../../context/AppContext.js';
import { Overlay } from '../common/Overlay.js';
import { SeekBar } from './SeekBar.js';
import {useSongLyrics} from '../../lib/lyrics.js';
import {LyricsPanel} from './LyricsPanel.js';
import {RetroArcade} from './RetroArcade.js';
import {ScrollingTitle} from './ScrollingTitle.js';
import { TrackFade, TrackSlide } from './TrackSlide.js';
import { PlayerMotionContext } from './PlayerMotionContext.js';
import {AddToPlaylistSheet} from '../playlist/AddToPlaylistSheet.js';
import type {Track} from '../../types/index.js';
import { notify } from '../common/ToastHost.js';
import { useAppearance } from '../../lib/appearance.js';
import { Check, CirclePlus, MoreHorizontal, Share } from 'lucide-react';
import { DevicePicker } from './DevicePicker.js';
import { useSpotifyTone } from '../spotify/SpotifyArtwork.js';
import { shareSong } from '../../lib/shareSong.js';
import { isYoutubeTrack } from '../../lib/ytmusic/youtubeMusic.js';
import { spotifyCoverClass } from '../spotify/SpotifyCollection.js';

interface Props { isOpen: boolean; onClose: () => void; onOpenQueue: () => void; onOpenImmersive?:()=>void; }
export const ExpandedPlayerModal: React.FC<Props> = ({ isOpen, onClose, onOpenQueue,onOpenImmersive }) => {
  const { playlistId,playlistProfileId,currentTrack, isPlaying, isLoading, error, togglePlay, shuffle, toggleShuffle, repeatMode, cycleRepeatMode, playbackSource } = usePlayer({progress:false,subscribeQueue:false});
  const { navigate, isFavorite, toggleFavorite, addTracksToLibrary, saveLikedSong, displayPlaylists, playlistTrackIds } = useApp();
  const {style: themeStyle, comicHeroId} = useAppearance();
  const [lyrics, setLyrics] = useState(false);
  const spotify = themeStyle === 'spotify';
  const [options, setOptions] = useState(false);
  useEffect(() => { if (!isOpen) setOptions(false); }, [isOpen]);
  const [playlistTrack,setPlaylistTrack]=useState<Track|null>(null);
  useEffect(()=>{if(!isOpen)setPlaylistTrack(null);},[isOpen]);
  const songLyrics = useSongLyrics(currentTrack, isOpen);
  const previewLines = songLyrics?.plain.split('\n').map(line => line.trim()).filter(Boolean).slice(0, 2) ?? [];
  useEffect(()=>setLyrics(false),[currentTrack?.id,isOpen]);
  const gesture = useContext(PlayerMotionContext);
  const visibleArtwork = gesture?.slide?.from.id ?? currentTrack?.id;
  const spotifyTone = useSpotifyTone(gesture?.slide?.from ?? currentTrack, spotify && isOpen);
  const artworkTilt = useMemo(() => (Math.random() < .5 ? -1 : 1) * (1 + Math.random() * 3), [visibleArtwork]);
  const [palettes, setPalettes] = useState<{ id: string; gradient: string }[]>([]);
  const ambience = palettes.find(palette => palette.id === visibleArtwork);
  const artworkLoaded = useCallback((image: HTMLImageElement, track: Track) => {
    if (themeStyle !== 'classic' && themeStyle !== 'aero') return;
    const id = track.id;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 2;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) return;
      context.drawImage(image, 0, 0, 2, 2);
      const pixels = context.getImageData(0, 0, 2, 2).data;
      const color = (offset: number) => 'rgb(' + [...pixels.subarray(offset, offset + 3)].join(' ') + ')';
      const gradient = 'radial-gradient(ellipse at 12% 12%, ' + color(0) + ', transparent 68%), radial-gradient(ellipse at 88% 16%, ' + color(4) + ', ' + color(12) + ')';
      setPalettes(previous => previous.some(item => item.id === id && item.gradient === gradient)
        ? previous : [{ id, gradient }, ...previous.filter(item => item.id !== id)].slice(0, 4));
    } catch { /* Cross-origin covers may only be sampled after their cached copy loads. */ }
  }, [themeStyle]);
  if (!currentTrack) return null;
  const favorite = isFavorite(currentTrack.id);
  const comics = themeStyle === 'comics';
  const playlistTitle = (spotify || themeStyle === 'gotham') && playlistId
    ? playlistId === LIKED_PLAYLIST_ID ? 'Liked Songs' : displayPlaylists.find(playlist => playlist.id === playlistId)?.title
    : undefined;
  const sourceTitle = playlistTitle || (playbackSource === 'local' ? 'Playing from this device' : 'Now playing');
  const saved = spotify && (favorite || playlistTrackIds.has(currentTrack.id));
  const hasAlbum = currentTrack.albumId || (currentTrack.album?.trim() && !['YouTube Music', 'YouTube Video'].includes(currentTrack.album));
  const coverAction = hasAlbum && <button type="button" className="player-cover-link" data-player-cover-link
    aria-label={currentTrack.album ? 'Open album ' + currentTrack.album : 'Open album'}
    onClick={() => { onClose(); navigate({ ...albumRoute(currentTrack), reveal: { trackId: currentTrack.id } }); }} />;
  const cover = <div className="player-artwork" style={{'--artwork-tilt': artworkTilt + 'deg'} as React.CSSProperties}>
    <TrackSlide track={currentTrack} expanded onArtworkLoad={artworkLoaded}/>
    {coverAction}
  </div>;
  const title = (track: Track) => comics
    ? <span className="comic-song-title" title={track.title}>{track.title}</span>
    : <ScrollingTitle text={track.title}/>;
  return <Overlay isOpen={isOpen} onClose={onClose} label="Now playing" id="expanded-player-modal" variant="player">
    {themeStyle === 'aero' && <AeroAtmosphere mode="expanded"/>}
    {spotify && <div className="spotify-player-background" style={spotifyCoverClass(spotifyTone)} aria-hidden="true"/>}
    {!spotify && (themeStyle === 'gotham' || themeStyle === 'comics' ? null : <div className="player-ambience" aria-hidden="true"><AnimatePresence initial={false}>{ambience&&<motion.div key={ambience.id} className="player-ambience-color" style={{background:ambience.gradient}} initial={{opacity:0}} animate={{opacity:1}} exit={{opacity:0}} transition={{duration:.25}}/>}</AnimatePresence></div>)}
    <div className="now-playing-content player-with-preview" style={spotify ? spotifyCoverClass(spotifyTone) : undefined}><div className="player-primary-panel">
      <header className="now-playing-header">
        <button className="player-icon" title="Minimize player" onClick={onClose}><ChevronDown size={26} /></button>
        {spotify ? <div className="spotify-player-source"><span>{sourceTitle}</span></div> : <div><p>NOW PLAYING</p><span>{themeStyle === 'gotham' ? playlistTitle || currentTrack.album : playbackSource === 'local' ? 'Playing from this device' : 'In your own world'}</span></div>}
        <div className="flex items-center">
          {onOpenImmersive && <button className="player-icon" aria-label="Open fullscreen listening" onClick={onOpenImmersive}><Maximize2 size={20}/></button>}
          {!spotify && isYoutubeTrack(currentTrack) && <button className="player-icon" aria-label="Share song" onClick={() => void shareSong(currentTrack)}><Share size={20}/></button>}
          {spotify && <button className="player-icon" aria-label="Now playing options" onClick={() => setOptions(true)}><MoreHorizontal size={23}/></button>}
        </div>
      </header>
      {themeStyle==='retro'&&<RetroArcade playing={isPlaying}/> }
      <div className="player-art-stage" data-spinning={themeStyle === 'gotham' ? isPlaying : undefined}>
        {themeStyle === 'gotham' && <>
          <div className="gotham-player-scene"><GothamScene venue="vinyl" rain eager/></div>
          <span className="noir-disc" aria-hidden="true"/>
        </>}
        {comics ? <ComicStage heroId={comicHeroId}>{cover}</ComicStage> : cover}
      </div>
      <div className="player-song-heading">
        <TrackFade track={gesture?.slide?.committed ? gesture.slide.to : currentTrack} viewport="player-track-label" frame="player-heading-frame">
          {(track: Track) => <>
            {playlistId?<h1><button className="expanded-title-link" aria-label={'Open source playlist for '+track.title} onClick={()=>{onClose();navigate({type:'playlist',id:playlistId,reveal:{trackId:track.id},...(playlistProfileId?{profileId:playlistProfileId}:{})});}}>{title(track)}</button></h1>:comics?<h1>{title(track)}</h1>:<ScrollingTitle as="h1" text={track.title}/>}
            <button className="expanded-artist-link" onClick={()=>{onClose();navigate(artistRoute(track));}}>{track.artist}</button>
          </>}
        </TrackFade>
        {spotify ? <button className="player-icon spotify-player-save" aria-label={saved ? 'Manage saved song' : 'Add to Library'} data-saved={saved}
          onClick={() => {
            if (saved) setPlaylistTrack(currentTrack);
            else void saveLikedSong(currentTrack).then(() => notify('Added to Liked Songs')).catch(() => notify('Couldn’t save this song.', true));
          }}>{saved ? <span className="spotify-save-check"><Check size={20}/></span> : <CirclePlus size={28}/>}</button>
          : <motion.button whileTap={{ scale: 0.8 }} className="player-icon" title={favorite ? 'Unlike song' : 'Like song'} aria-pressed={favorite} onClick={() => void addTracksToLibrary([currentTrack]).then(() => toggleFavorite(currentTrack.id)).then(() => notify(favorite ? "Removed from liked songs" : "Saved to liked songs")).catch(() => notify("Couldn’t save this song.", true))}>
          <Heart size={25} fill={favorite ? 'currentColor' : 'none'} />
        </motion.button>}
      </div>
      <div className="player-console contents"><div className="player-timeline"><SeekBar />
        <div className="player-status" aria-live="polite">
          {error && <p role="alert">{error}</p>}
        </div>
      </div>
      <div className="player-transport">
        <button className="player-icon" title={`Shuffle: ${shuffle ? 'On' : 'Off'}`} aria-pressed={shuffle} onClick={toggleShuffle}><Shuffle size={22} /></button>
        <button className="player-icon" title="Previous track" onClick={() => gesture?.skip(-1)}><SkipBack size={30} fill="currentColor" /></button>
        <motion.button whileTap={{ scale: 0.9 }} className="player-main-play" onClick={togglePlay} aria-label={isLoading ? 'Cancel loading' : isPlaying ? 'Pause' : error ? 'Retry playback' : 'Play'}>
          {isLoading ? <Loader2 size={31} className="animate-spin" /> : isPlaying ? <Pause size={31} fill="currentColor" /> : <Play size={31} fill="currentColor" />}
        </motion.button>
        <button className="player-icon" title="Next track" onClick={() => gesture?.skip(1)}><SkipForward size={30} fill="currentColor" /></button>
        <button className="player-icon" title={`Repeat: ${repeatMode}`} aria-pressed={repeatMode !== 'off'} onClick={cycleRepeatMode}>{repeatMode === 'one' ? <Repeat1 size={22} /> : <Repeat size={22} />}</button>
      </div>
      <footer className="player-footer">
        {spotify && <DevicePicker/>}
        {themeStyle === 'gotham' && <GothamVolume/>}
        <button className="player-icon" title="Add to playlist" onClick={()=>setPlaylistTrack(currentTrack)}><ListPlus size={21}/><span>Add to playlist</span></button>
        <button className="player-icon" title="Queue" onClick={() => { onClose(); onOpenQueue(); }}><ListMusic size={21}/><span>Up next</span></button>
      </footer></div></div>
      <div className="lyrics-preview-slot">
        {previewLines.length > 0 && <button className="lyrics-preview" aria-label="Lyrics" onClick={() => setLyrics(true)}>
          <span className="lyrics-preview-lines">
            {previewLines.map((line, index) => <span key={index} dir="auto">{line}</span>)}
          </span>
          <ChevronRight size={18} aria-hidden="true"/>
        </button>}
      </div>
    </div>
    {spotify && <Overlay isOpen={options} onClose={() => setOptions(false)} label="Now playing options" variant="picker">
      <div className="spotify-menu">
        <strong>{currentTrack.title}</strong>
        <button onClick={() => { setOptions(false); setPlaylistTrack(currentTrack); }}><ListPlus size={21}/>Add to playlist</button>
        <button onClick={() => {
          setOptions(false);
          void addTracksToLibrary([currentTrack]).then(() => toggleFavorite(currentTrack.id))
            .then(() => notify(favorite ? 'Removed from liked songs' : 'Saved to liked songs'))
            .catch(() => notify('Couldn’t save this song.', true));
        }}><Heart size={21}/>{favorite ? 'Remove from Liked Songs' : 'Save to Liked Songs'}</button>
        {isYoutubeTrack(currentTrack) && <button onClick={() => { setOptions(false); void shareSong(currentTrack); }}><Share size={21}/>Share song</button>}
        <button onClick={() => { setOptions(false); onClose(); onOpenQueue(); }}><ListMusic size={21}/>Queue</button>
        {songLyrics && <button onClick={() => { setOptions(false); setLyrics(true); }}><FileText size={21}/>Lyrics</button>}
      </div>
    </Overlay>}
    {playlistTrack&&<AddToPlaylistSheet track={playlistTrack} isOpen onClose={()=>setPlaylistTrack(null)}/>}
    <Overlay isOpen={lyrics&&!!songLyrics} onClose={()=>setLyrics(false)} label="Lyrics" variant="lyrics">{songLyrics&&<LyricsPanel key={currentTrack.id} lyrics={songLyrics} title={currentTrack.title} artist={currentTrack.artist} artworkUrl={currentTrack.artworkUrl} trackId={currentTrack.id} onClose={()=>setLyrics(false)}/>}</Overlay>
  </Overlay>;
};
