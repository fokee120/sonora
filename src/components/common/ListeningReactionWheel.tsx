import React, {useLayoutEffect, useRef} from 'react';
import {listeningReactions, type ListeningReaction} from '../../lib/listeningFeed.js';

export function ListeningReactionWheel({selected,onReact,busy,offset}:{
  selected: ReadonlySet<ListeningReaction>;
  onReact: (reaction: ListeningReaction, origin: HTMLElement) => void;
  busy: boolean;
  offset: {current: number};
}) {
  const wheel = useRef<HTMLDivElement>(null);
  const cycle = useRef(0);
  const frame = useRef(0);
  const quiet = useRef<ReturnType<typeof setTimeout>>();
  const count = listeningReactions.length;

  function paint(strip: HTMLDivElement) {
    const center = strip.scrollLeft + strip.clientWidth/2;
    for (const button of strip.querySelectorAll<HTMLButtonElement>('button')) {
      const distance = Math.min(1, Math.abs(button.offsetLeft + button.offsetWidth/2 - center) / (strip.clientWidth/2));
      button.style.setProperty('--wheel-scale', String(1 - .22 * distance));
      button.style.setProperty('--wheel-drop', (10 * distance**2) + 'px');
    }
  }

  useLayoutEffect(() => {
    const strip = wheel.current;
    if (!strip) return;
    const measure = () => {
      const buttons = strip.querySelectorAll('button');
      const first = buttons[0], middle = buttons[count];
      if (!first || !middle) return;
      cycle.current = middle.offsetLeft - first.offsetLeft;
      strip.scrollLeft = cycle.current + offset.current;
      paint(strip);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(strip);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame.current);
      clearTimeout(quiet.current);
    };
  }, [offset, count]);

  function onScroll(event: React.UIEvent<HTMLDivElement>) {
    const strip = event.currentTarget;
    if (cycle.current) offset.current = ((strip.scrollLeft % cycle.current) + cycle.current) % cycle.current;
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => paint(strip));
    clearTimeout(quiet.current);
    quiet.current = setTimeout(() => {
      if (!cycle.current || (strip.scrollLeft >= cycle.current && strip.scrollLeft < cycle.current * 2)) return;
      // Move to the identical slot in the middle copy after momentum ends.
      strip.scrollLeft = cycle.current + offset.current;
      paint(strip);
    }, 130);
  }

  return <div className="listening-reactions" ref={wheel} role="group" aria-label="Reactions" onScroll={onScroll}>
    {[0,1,2].flatMap(copy => listeningReactions.map(({id,label,symbol}) => <button
      type="button" key={copy + id} aria-hidden={copy !== 1 || undefined} tabIndex={copy === 1 ? 0 : -1}
      aria-label={'React with ' + label} title={label} aria-pressed={selected.has(id)} aria-disabled={busy}
      onMouseDown={copy === 1 ? undefined : event => event.preventDefault()}
      onClick={event => { if (!busy) onReact(id,event.currentTarget); }}>
      <span className="listening-reaction-disc" aria-hidden="true">{symbol}</span>
    </button>))}
  </div>;
}
