import { GothamVolume } from '../common/Gotham.js';
import {ImmersivePlayer} from './ImmersivePlayer.js';
import {Maximize2} from 'lucide-react';
import {ListenTogetherButton} from './ListenTogether.js';
import {DevicePicker} from './DevicePicker.js';
import React, { useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ListMusic, X } from 'lucide-react';
import { Play, Pause, SkipBack, SkipForward, Shuffle, Repeat, Repeat1 } from '../common/ThemeIcons.js';
import { usePlayer } from '../../hooks/usePlayer.js';
import { ExpandedPlayerModal } from './ExpandedPlayerModal.js';
import { QueueDrawer } from './QueueDrawer.js';
import { SeekBar } from './SeekBar.js';
import { useSwipeGesture } from '../../hooks/useSwipeGesture.js';
import { PlayerMotionContext, usePlayerSlide } from './PlayerMotionContext.js';
import { TrackSlide } from './TrackSlide.js';
import { Check, CirclePlus } from 'lucide-react';
import { useApp } from '../../context/AppContext.js';
import { useAppearance } from '../../lib/appearance.js';
import { useSpotifyTone } from '../spotify/SpotifyArtwork.js';
import { spotifyCoverClass } from '../spotify/SpotifyCollection.js';
import type { Track } from '../../types/index.js';

import { notify } from '../common/ToastHost.js';

function SpotifyMiniSave({ track }: { track: Track }) {
  const { playlistTrackIds, isFavorite, setPlaylistPickerTrack, saveLikedSong } = useApp();
  const saved = isFavorite(track.id) || playlistTrackIds.has(track.id);
  return <button className="player-icon spotify-mini-save" aria-label={saved ? 'Manage saved song' : 'Add to Library'}
    data-saved={saved} onClick={() => {
      if (saved) setPlaylistPickerTrack(track);
      else void saveLikedSong(track).then(() => notify('Added to Liked Songs')).catch(() => notify('Couldn’t save this song.', true));
    }}>
    {saved ? <span className="spotify-save-check"><Check size={16}/></span> : <CirclePlus size={23}/>}
  </button>;
}

export const BottomPlayer: React.FC = () => {
  const player = usePlayer({progress:false,subscribeQueue:false});
  const { currentTrack, isPlaying, isLoading, error, togglePlay, shuffle, toggleShuffle, repeatMode, cycleRepeatMode, playbackSource } = player;
  const [immersive,setImmersive]=useState(false);
  const [expanded, setExpanded] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const gesture = usePlayerSlide(player);
  const style = useAppearance().style;
  const spotify = style === 'spotify';
  const tone = useSpotifyTone(gesture.slide?.from ?? currentTrack, spotify);
  const gestures = useSwipeGesture({ exclude: ".mini-transport,.mini-utilities,[data-title-scroll]",
    maxDrag: Infinity, onDrag: gesture.drag, onHorizontalStart: gesture.begin, onHorizontalRelease: gesture.release, onUp: () => setExpanded(true) });
  return <PlayerMotionContext.Provider value={gesture}>
    <AnimatePresence initial={false}>
      {currentTrack && <motion.div id="bottom-player-bar" className="bottom-player-bar" key="mini-player" style={spotify ? spotifyCoverClass(tone) : undefined}
        initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 16 }} transition={{ duration: 0.24 }}>
        <div className="mini-player-content" {...gestures}>
          <button className="mini-track" onClick={event => { event.currentTarget.focus({ preventScroll: true }); setExpanded(true); }} aria-label={`Open player for ${currentTrack.title}`}>
            <TrackSlide track={currentTrack} />
            {playbackSource === 'local' && <span className="sr-only" title="Playing from local IndexedDB cache">Offline</span>}
          </button>
          <div className="mini-transport"><ListenTogetherButton activeOnly/><DevicePicker/>
            {spotify && <SpotifyMiniSave track={currentTrack}/>}
            <button className="player-icon desktop-control" title={`Shuffle: ${shuffle ? 'On' : 'Off'}`} aria-pressed={shuffle} onClick={toggleShuffle}><Shuffle size={17} /></button>
            <button className="player-icon desktop-control" title="Previous track" onClick={() => gesture.skip(-1)}><SkipBack size={21} fill="currentColor" /></button>
            <motion.button whileTap={{ scale: 0.9 }} className="mini-play" onClick={togglePlay}
              aria-label={isLoading ? 'Cancel loading' : isPlaying ? 'Pause' : error ? 'Retry playback' : 'Play'}>
              {isLoading ? <X size={20} /> : isPlaying ? <Pause size={21} fill="currentColor" /> : <Play size={21} fill="currentColor" />}
            </motion.button>
            <button className="player-icon" title="Next track" data-spotify-mini-next onClick={() => gesture.skip(1)}><SkipForward size={21} fill="currentColor" /></button>
            <button className="player-icon desktop-control" title={`Repeat: ${repeatMode}`} aria-pressed={repeatMode !== 'off'} onClick={cycleRepeatMode}>{repeatMode === 'one' ? <Repeat1 size={17} /> : <Repeat size={17} />}</button>
          </div>
          <div className="mini-utilities desktop-control">{style === 'gotham' && <GothamVolume/>}<button className="player-icon" aria-label="Open fullscreen listening" onClick={()=>setImmersive(true)}><Maximize2 size={18}/></button>
            <button className="player-icon" title="Queue" onClick={() => setQueueOpen(true)}><ListMusic size={19} /></button>
          </div>
        </div>
        <SeekBar compact />
      </motion.div>}
    </AnimatePresence>
    <ExpandedPlayerModal isOpen={expanded} onClose={() => setExpanded(false)} onOpenImmersive={()=>{setExpanded(false);setImmersive(true);}} onOpenQueue={() => setQueueOpen(true)} />
    <ImmersivePlayer isOpen={immersive} onClose={()=>setImmersive(false)}/>
    <QueueDrawer isOpen={queueOpen} onClose={() => setQueueOpen(false)} />
  </PlayerMotionContext.Provider>;
};
