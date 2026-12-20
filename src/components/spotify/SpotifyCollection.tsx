import React, { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft } from 'lucide-react';
import { useSpotifyTone } from './SpotifyArtwork.js';
import { notify } from '../common/ToastHost.js';
import type { Track } from '../../types/index.js';

export async function shareSonora(title: string, url?: string) {
  try {
    if (navigator.share) await navigator.share(url ? { title, url } : { title, text: title });
    else {
      await navigator.clipboard.writeText(url || title);
      notify(url ? 'Link copied' : 'Title copied');
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') return;
    notify('Couldn’t share this item.', true);
  }
}

export function spotifyCoverClass(tone: string): React.CSSProperties {
  return { '--spotify-artwork-tone': tone } as React.CSSProperties;
}

export function SpotifyCollection({ title, cover, tint, meta, description, details, actions, tools, back, backLabel = 'Back' }: {
  title: string; cover: ReactNode; tint?: Pick<Track, 'id' | 'artworkUrl'> & { original?: boolean };
  meta: ReactNode; description?: string; details?: ReactNode; actions: ReactNode; tools?: ReactNode;
  back: () => void; backLabel?: string;
}) {
  const marker = useRef<HTMLSpanElement>(null);
  const [collapsed, setCollapsed] = useState(false);
  const tone = useSpotifyTone(tint);
  useLayoutEffect(() => {
    const pane = marker.current?.closest<HTMLElement>('.page-pane');
    pane?.style.setProperty('--spotify-collection-tone', tone);
    return () => { pane?.style.removeProperty('--spotify-collection-tone'); };
  }, [tone]);
  useEffect(() => {
    const target = marker.current;
    const root = target?.closest('.main-scroll');
    if (!target || !root) return;
    const observer = new IntersectionObserver(([entry]) => {
      setCollapsed(!entry.isIntersecting && entry.boundingClientRect.top < (entry.rootBounds?.top ?? 0));
    }, { root, rootMargin: '-66px 0px 0px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, []);
  return <>
    <div className="spotify-collection-nav" data-collapsed={collapsed || undefined}>
      <button className="spotify-collection-back" aria-label={backLabel} onClick={back}><ChevronLeft size={25}/></button>
      <strong aria-hidden="true">{collapsed ? title : ''}</strong>
    </div>
    <header className="spotify-collection">
      <div className="spotify-collection-art">{cover}</div>
      <div className="spotify-collection-info">
        <span ref={marker} className="spotify-collection-marker" aria-hidden="true"/>
        <h1>{title}</h1>
        {description && <p className="spotify-collection-description">{description}</p>}
        {meta && <div className="spotify-collection-byline">{meta}</div>}
        {details && <p className="spotify-collection-details">{details}</p>}
      </div>
      <div className="spotify-collection-actions">{actions}</div>
      {tools && <div className="spotify-collection-tools">{tools}</div>}
    </header>
  </>;
}
