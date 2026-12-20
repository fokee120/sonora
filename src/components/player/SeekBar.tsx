import React, { useEffect, useRef, useState } from 'react';
import { usePlayer } from '../../hooks/usePlayer.js';
export const formatTime = (seconds: number) => {
  const value = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
};
export function SeekBar({ compact = false }: { compact?: boolean }) {
  const { currentTrack, currentTime, duration, beginScrub, seek } = usePlayer({subscribeQueue:false});
  const [scrub, setScrub] = useState<number | null>(null);
  const drag = useRef<{ pointerId: number; cancelAudio?: () => void; commitFrame?: number } | null>(null);
  const cancelDrag = () => {
    const pending = drag.current;
    if (!pending) return;
    drag.current = null;
    if (pending.commitFrame !== undefined) cancelAnimationFrame(pending.commitFrame);
    pending.cancelAudio?.();
    setScrub(null);
  };
  useEffect(() => cancelDrag, [currentTrack?.id]);
  const value = scrub ?? Math.min(currentTime, duration || 0);
  return <div className={compact ? 'seek-bar seek-compact' : 'seek-bar'}>
    <input type="range" role="slider" aria-label="Seek" aria-valuetext={formatTime(value)}
      aria-valuenow={value} min={0} max={duration || 1} step={0.1} value={value} disabled={!duration}
      style={{ '--range-progress': `${duration ? value / duration * 100 : 0}%` } as React.CSSProperties}
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary || drag.current) return;
        event.stopPropagation();
        drag.current = { pointerId: event.pointerId, cancelAudio: beginScrub() };
        event.currentTarget.setPointerCapture(event.pointerId);
        setScrub(value);
      }}
      onChange={event => {
        const next = Number(event.currentTarget.value);
        if (drag.current) setScrub(next);
        else seek(next);
      }}
      onPointerUp={event => {
        const pending = drag.current;
        if (!pending || pending.pointerId !== event.pointerId) return;
        const input = event.currentTarget;
        // WebKit can deliver the range input’s final value after pointerup.
        pending.commitFrame = requestAnimationFrame(() => {
          if (drag.current !== pending) return;
          drag.current = null;
          if (input.isConnected) seek(Number(input.value));
          pending.cancelAudio?.();
          setScrub(null);
        });
      }}
      onPointerCancel={cancelDrag}
      onLostPointerCapture={() => { if (drag.current?.commitFrame === undefined) cancelDrag(); }}
      onBlur={() => { if (drag.current?.commitFrame === undefined) cancelDrag(); }}
      onKeyDown={event => {
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? duration
          : event.key === 'ArrowRight' || event.key === 'ArrowUp' ? value + 5
          : event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? value - 5 : null;
        if (next !== null) { event.preventDefault(); if (!drag.current) seek(Math.max(0, Math.min(duration, next))); }
      }} />
    {!compact && <div className="seek-times"><span>{formatTime(value)}</span><span>−{formatTime(duration - value)}</span></div>}
  </div>;
}
