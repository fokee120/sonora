import { createContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { animate, useMotionValue, useReducedMotion, type MotionValue } from 'motion/react';
import type { Track } from '../../types/index.js';
import { playerEngine } from '../../lib/audio/PlayerEngine.js';

type Direction = -1 | 1;
type Slide = { from: Track; to: Track; direction: Direction; committed: boolean };
type PendingSkip = { run: () => void; frame: number | null };
type Transport = {
  currentTrack: Track | null;
  currentQueueIndex: number;
  peekSkip: (direction: Direction, restart: boolean) => Track | undefined;
  next: () => void;
  previous: () => void;
  previousSong: () => void;
};

export const PlayerMotionContext = createContext<{
  progress: MotionValue<number>;
  slide: Slide | null;
  neighbors: Track[];
  begin: (target: HTMLElement) => void;
  drag: (offset: number) => void;
  release: (direction: Direction, velocity: number) => void;
  skip: (direction: Direction) => void;
} | null>(null);

export function usePlayerSlide(player: Transport) {
  const progress = useMotionValue(0);
  const reducedMotion = useReducedMotion();
  const [slide, setSlide] = useState<Slide | null>(null);
  const active = useRef<Slide | null>(null);
  const generation = useRef(0);
  const pendingSkip = useRef<PendingSkip | null>(null);
  const holdTimer = useRef<number | null>(null);
  const [neighbors, setNeighbors] = useState<Track[]>([]);
  const latest = useRef(player);
  const lastTrack = useRef(player.currentTrack);
  const lastIndex = useRef(player.currentQueueIndex);
  const gesture = useRef({ width: 1, origin: 0, dragging: false });
  latest.current = player;

  function show(page: Slide | null) {
    active.current = page;
    setSlide(page);
  }

  function stopMotion() {
    progress.stop();
    return ++generation.current;
  }

  function clear() {
    if (holdTimer.current !== null) { window.clearTimeout(holdTimer.current); holdTimer.current = null; }
    stopMotion();
    progress.set(0);
    show(null);
  }

  function returnToRest() {
    const token = stopMotion();
    if (Math.abs(progress.get()) < .002) { clear(); return; }
    void animate(progress, 0, {
      type: 'spring', stiffness: 390, damping: 38,
      onComplete: () => { if (token === generation.current) clear(); },
    });
  }

  function takePendingSkip() {
    const pending = pendingSkip.current;
    pendingSkip.current = null;
    if (pending?.frame != null) cancelAnimationFrame(pending.frame);
    return pending;
  }

  function flushPendingSkip() {
    takePendingSkip()?.run();
  }

  function finish(direction: Direction, velocity = 0, pending?: PendingSkip) {
    const token = stopMotion();
    const start = progress.get();
    const remaining = Math.min(1, Math.abs(-direction - start));
    const speed = Math.abs(velocity) * 1000 / gesture.current.width;
    const duration = Math.max(.14, Math.min(.34, remaining / Math.max(2.9, speed)));
    void animate(progress, -direction, {
      duration, ease: [.2, .7, .26, 1],
      onUpdate(value) {
        if (!pending || pendingSkip.current !== pending || pending.frame !== null || value === start) return;
        // Motion writes the new cover position in this frame. Start playback
        // on the next frame so audio setup cannot block that first paint.
        pending.frame = requestAnimationFrame(flushPendingSkip);
      },
      onComplete() {
        if (token !== generation.current) return;
        if (pending && pendingSkip.current === pending) flushPendingSkip();
        if (latest.current.currentTrack?.id !== active.current?.from.id) clear();
        else if (active.current?.committed) {
          // Slow handoff (remote server/tunnel): the slide finished before
          // currentTrack changed. Hold the destination cover instead of
          // springing back and re-sliding when the handoff lands. The
          // track-change effect clears this as soon as it arrives; the
          // timeout only covers a handoff that never happens.
          if (holdTimer.current !== null) window.clearTimeout(holdTimer.current);
          holdTimer.current = window.setTimeout(() => {
            holdTimer.current = null;
            if (token === generation.current && latest.current.currentTrack?.id === active.current?.from.id) returnToRest();
          }, 8000);
        }
        else returnToRest();
      },
    });
  }

  useLayoutEffect(() => {
    const current = player.currentTrack;
    const previous = lastTrack.current;
    const previousIndex = lastIndex.current;
    lastTrack.current = current;
    lastIndex.current = player.currentQueueIndex;
    if (previous?.id === current?.id) return;
    takePendingSkip();
    gesture.current.dragging = false;
    if (!previous || !current || reducedMotion) { clear(); return; }
    const page = active.current;
    if (page?.committed) {
      if (page.from.id === current.id) clear();
      else if (page.to.id !== current.id) show({ ...page, to: current });
      return;
    }
    const direction = player.currentQueueIndex < previousIndex ? -1 : 1;
    clear();
    show({ from: previous, to: current, committed: true, direction });
    finish(direction);
  }, [player.currentTrack?.id, player.currentQueueIndex, reducedMotion]);

  function warmNeighbors() {
    const transport = latest.current;
    const current = transport.currentTrack?.id;
    const tracks = current ? [transport.peekSkip(1, false), transport.peekSkip(-1, false)]
      .filter((track): track is Track => !!track && track.id !== current) : [];
    setNeighbors(previous => previous.length === tracks.length && previous.every((track, index) =>
      track.id === tracks[index].id && track.artworkUrl === tracks[index].artworkUrl) ? previous : tracks);
    // Decode neighbor covers ahead of the swipe: standby layers are mounted
    // but decoding="async" may not rasterize them until revealed, which over
    // a slow connection shows a late/blank cover mid-slide.
    for (const track of tracks) {
      if (!track.artworkUrl) continue;
      const image = new Image();
      image.src = track.artworkUrl;
      void image.decode().catch(() => {});
    }
  }

  useEffect(warmNeighbors, [player.currentTrack?.id, player.currentQueueIndex]);
  useEffect(() => playerEngine.subscribeQueue(warmNeighbors), []);
  useEffect(() => {
    const flushWhenHidden = () => { if (document.hidden) flushPendingSkip(); };
    document.addEventListener('visibilitychange', flushWhenHidden);
    return () => {
      document.removeEventListener('visibilitychange', flushWhenHidden);
      takePendingSkip();
      if (holdTimer.current !== null) window.clearTimeout(holdTimer.current);
      progress.stop();
    };
  }, [progress]);

  function commit(direction: Direction, velocity: number, restart: boolean) {
    flushPendingSkip();
    const transport = latest.current;
    const current = transport.currentTrack;
    const destination = transport.peekSkip(direction, restart);
    const run = direction === 1 ? transport.next : restart ? transport.previous : transport.previousSong;
    gesture.current.dragging = false;
    if (active.current?.committed || reducedMotion) clear();
    if (!reducedMotion && current && destination && destination.id !== current.id) {
      const displayed = active.current;
      const committed = { from: current, to: destination, committed: true, direction };
      if (displayed?.from.id === current.id && displayed.to.id === destination.id && displayed.direction === direction) {
        // The drag already mounted these covers. Preserve that render on release.
        active.current = committed;
      } else {
        show(committed);
      }
      const stillMoving = Math.abs(-direction - progress.get()) > .002;
      const pending = !restart && stillMoving && !document.hidden ? { run, frame: null } : undefined;
      pendingSkip.current = pending ?? null;
      finish(direction, velocity, pending);
      if (pending) return;
    } else {
      returnToRest();
    }
    run();
  }

  return {
    progress, slide, neighbors,
    begin(target: HTMLElement) {
      flushPendingSkip();
      if (active.current?.committed) clear();
      else stopMotion();
      const miniCover = target.querySelector<HTMLElement>('.mini-deck-art');
      const width = miniCover ? miniCover.clientWidth * 1.65
        : target.querySelector<HTMLElement>('.expanded-track-slide')?.clientWidth || target.clientWidth;
      gesture.current = { width: Math.max(width, 1), origin: progress.get(), dragging: true };
    },
    drag(offset: number) {
      if (!gesture.current.dragging) return;
      if (!offset) {
        gesture.current.dragging = false;
        returnToRest();
        return;
      }
      if (reducedMotion) return;
      const value = gesture.current.origin + offset / gesture.current.width;
      const direction = value < 0 ? 1 : -1;
      const current = latest.current.currentTrack;
      if (active.current?.direction !== direction || !active.current) {
        const candidate = latest.current.peekSkip(direction, false);
        if (current && candidate && candidate.id !== current.id) show({ from: current, to: candidate, direction, committed: false });
        else if (active.current) show(null);
      }
      // At the end of the queue, provide resistance without exposing an empty page.
      progress.set(active.current ? Math.max(-1, Math.min(1, value)) : value * .14 / (1 + Math.abs(value)));
    },
    release(direction: Direction, velocity: number) {
      commit(direction, velocity, false);
    },
    skip(direction: Direction) {
      if (!active.current) progress.set(0);
      commit(direction, 0, true);
    },
  };
}
