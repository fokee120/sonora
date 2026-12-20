import React, { useContext } from 'react';
import { AnimatePresence, motion, useIsPresent, useMotionValue, useReducedMotion, useTransform, type MotionValue } from 'motion/react';
import { PlayerMotionContext } from './PlayerMotionContext.js';
import type { Track } from '../../types/index.js';
import { ScrollingTitle } from './ScrollingTitle.js';
import { Artwork } from '../common/Artwork.js';
import './track-slide.css';

export function TrackDeck({ track, frame, viewport, children }: {
  track: Track; frame: string; viewport: string; children: (track: Track) => React.ReactNode;
}) {
  const gesture = useContext(PlayerMotionContext);
  const zero = useMotionValue(0);
  const progress: MotionValue<number> = gesture?.progress ?? zero;
  const slide = gesture?.slide;
  const x = useTransform(progress, (value: number) => value * 100 + '%');
  const reveal = useTransform(progress, (value: number) => {
    const hidden = (1 - Math.min(1, Math.abs(value))) * 100;
    return value < 0 ? 'inset(0 0 0 ' + hidden + '%)' : 'inset(0 ' + hidden + '% 0 0)';
  });
  const front = slide?.from ?? track;
  const beneath = slide?.to.id !== front.id ? slide?.to : undefined;
  // Keep the neighboring images mounted so starting a drag reveals an image
  // that normally has already decoded. Keys also preserve it when it becomes active.
  const pages = new Map<string, Track>((gesture?.neighbors ?? []).map((page: Track) => [page.id, page] as const));
  if (beneath) pages.set(beneath.id, beneath);
  pages.set(front.id, front);
  return <div className={'track-deck ' + viewport}>
    {[...pages.values()].map(page => {
      const position = page.id === front.id ? 'front' : page.id === beneath?.id ? 'under' : 'standby';
      const inactive = position === 'standby' || page.id !== track.id;
      return <motion.div key={page.id} className={'track-deck-layer ' + frame}
        data-page={position} data-track-id={page.id}
        aria-hidden={inactive || undefined} inert={inactive || undefined}
        style={{
          x: position === 'front' && beneath ? x : 0,
          clipPath: position === 'under' ? reveal : 'none',
          zIndex: position === 'front' ? 1 : 0,
        }}>
        {children(page)}
      </motion.div>;
    })}
  </div>;
}

function TrackFadeLayer({ frame, children }: { frame: string; children: React.ReactNode }) {
  const present = useIsPresent();
  const reducedMotion = useReducedMotion();
  return <motion.div className={frame} aria-hidden={!present || undefined} inert={!present || undefined}
    initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
    transition={{ duration: reducedMotion ? 0 : .22, ease: 'easeInOut' }}>
    {children}
  </motion.div>;
}

export function TrackFade({ track, frame, viewport, children }: {
  track: Track; frame: string; viewport: string; children: (track: Track) => React.ReactNode;
}) {
  return <div className={'track-fade ' + viewport}>
    <AnimatePresence initial={false}>
      {React.createElement(TrackFadeLayer, { key: track.id, frame, children: children(track) })}
    </AnimatePresence>
  </div>;
}

export const TrackSlide = React.memo(function TrackSlide({ track, expanded = false, onArtworkLoad }: {
  track: Track; expanded?: boolean; onArtworkLoad?: (image: HTMLImageElement, track: Track) => void;
}) {
  const gesture = useContext(PlayerMotionContext);
  // During a committed slide the deck already shows the destination cover;
  // bind the copy to that same track so title/artwork cannot desync while
  // a slow handoff catches up.
  const copyTrack = gesture?.slide?.committed ? gesture.slide.to : track;
  if (expanded) return <TrackDeck track={track} viewport="expanded-track-slide" frame="expanded-track-frame">
    {(page: Track) => <div className="shared-player-cover">
      <Artwork track={page} className="player-cover-image" alt={page.album} eager fadeIn={false}
        onLoad={event => onArtworkLoad?.(event.currentTarget, page)}/>
    </div>}
  </TrackDeck>;

  return <div className="mini-track-slide">
    <TrackDeck track={track} viewport="mini-deck-art" frame="mini-deck-art-frame">
      {(page: Track) => <div className="mini-artwork"><Artwork track={page} className="mini-cover-image" eager fadeIn={false} thumbnail/></div>}
    </TrackDeck>
    <TrackFade track={copyTrack} viewport="mini-deck-copy" frame="mini-track-frame">
      {(page: Track) => <span className="mini-track-copy"><ScrollingTitle text={page.title}/><span>{page.artist}</span></span>}
    </TrackFade>
  </div>;
});
