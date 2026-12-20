import React from 'react';
import { Volume2, VolumeX } from 'lucide-react';
import { usePlayer } from '../../hooks/usePlayer.js';
import { useRemotePlayback } from '../../lib/sharedPlayback.js';
import { useAppearance } from '../../lib/appearance.js';

type Venue = 'reverie' | 'marquee' | 'shop' | 'vinyl' | 'penthouse' | 'club' | 'piano' | 'sax' | 'rooftop' | 'diner';

// Keep the picture in its own aperture. The portrait source changes the composition
// on phones without downloading both paintings or obscuring the controls.
export function GothamScene({venue, portrait, rain, eager}: {
  venue: Venue; portrait?: Venue; rain?: boolean; eager?: boolean;
}) {
  return <span className={'noir-scene noir-' + venue} aria-hidden="true"><picture>
    {portrait && <source media="(orientation:portrait)" srcSet={'/themes/gotham/' + portrait + '.webp'}/>}
    <img src={'/themes/gotham/' + venue + '.webp'} alt="" loading={eager ? 'eager' : 'lazy'} decoding="async"/></picture>
    {rain && <span className="gotham-rain"><i/><i/></span>}
  </span>;
}

export function GothamLineup() {
  return useAppearance().style === 'gotham' ? <GothamScene venue="club"/> : null;
}

// Stepped wings echo the brass sconces and the city skyline.
export function GothamMark() {
  return <svg aria-hidden="true" viewBox="0 0 64 42" className="noir-mark" fill="none" stroke="currentColor" strokeWidth="2">
    <path d="M32 2v38M26 9v25l6 6 6-6V9M20 15v16l8 8M44 15v16l-8 8M15 20H3l17 17M49 20h12L44 37M9 26h6l9 10M55 26h-6l-9 10"/>
    <path fill="currentColor" d="m32 2-3 6 3 10 3-10z"/>
  </svg>;
}

export function GothamVolume() {
  const {volume, isMuted, setVolume, toggleMute} = usePlayer({progress:false,subscribeQueue:false});
  const remote = useRemotePlayback(false);
  if (remote || /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return null;
  return <div className="noir-volume">
    <button className="player-icon" aria-label={isMuted ? 'Unmute' : 'Mute'} onClick={toggleMute}>
      {isMuted ? <VolumeX size={17}/> : <Volume2 size={17}/>}
    </button>
    <input type="range" min="0" max="1" step="0.01" value={isMuted ? 0 : volume || 1} aria-label="Volume"
      onChange={event=>setVolume(Number(event.target.value))}/>
  </div>;
}
