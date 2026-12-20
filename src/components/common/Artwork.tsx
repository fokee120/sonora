import React, { useEffect, useRef, useState } from 'react';
import { useServerOnline } from '../../hooks/useNetworkState.js';
import { isServerOnline } from '../../lib/serverConnection.js';
import { cacheArtwork, highQualityArtwork, readArtwork, rowThumbnailArtwork } from '../../lib/artwork.js';
import type { Track } from '../../types/index.js';
export function Artwork({ track, className = '', alt, eager = false, thumbnail = false, fadeIn = true, preferSharp = false, onLoad }: { track: Pick<Track, 'id' | 'artworkUrl'>; className?: string; alt?: string; eager?: boolean; thumbnail?: boolean | 'row'; fadeIn?: boolean; preferSharp?: boolean; onLoad?: React.ReactEventHandler<HTMLImageElement> }) {
  const { id, artworkUrl } = track;
  const online = useServerOnline();
  const compactOnline = !!(thumbnail && online && artworkUrl);
  const fallback = artworkUrl || '/icon.svg';
  const preferred = thumbnail === 'row' ? rowThumbnailArtwork(fallback) : thumbnail ? fallback : highQualityArtwork(fallback);
  const [source, setSource] = useState(preferred);
  const localSource = useRef<string | null>(null);
  const loadLocal = useRef<(() => void) | null>(null);
  const failures = useRef(new Set<string>());
  useEffect(() => {
    let active = true;
    let objectUrl: string | null = null;
    let request = 0;
    localSource.current = null; failures.current.clear();
    setSource(thumbnail || isServerOnline() ? preferred : fallback);
    const show = async () => {
      const current = ++request;
      const blob = await readArtwork(id, preferSharp && online ? preferred : undefined);
      if (!active || !blob || current !== request) return;
      const next = URL.createObjectURL(blob);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = next; localSource.current = next; setSource(next);
    };
    if (!compactOnline) void show().catch(() => {});
    const updated = (event: Event) => { if ((event as CustomEvent).detail === id) void show().catch(() => {}); };
    loadLocal.current = () => void show().catch(() => {});
    if (!compactOnline) window.addEventListener('sonora:artwork-saved', updated);
    return () => {
      active = false;
      request++;
      loadLocal.current = null;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      window.removeEventListener('sonora:artwork-saved', updated);
    };
  }, [id, preferred, fallback, thumbnail, compactOnline, preferSharp, online]);

  useEffect(() => {
    if (!thumbnail && online && artworkUrl) void cacheArtwork({ id, artworkUrl }).catch(() => {});
  }, [id, artworkUrl, online, thumbnail]);

  return <img className={className} src={source} alt={alt || ''} draggable={false} decoding="async" loading={eager ? 'eager' : 'lazy'} onLoad={event => {
    if (eager && fadeIn && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      event.currentTarget.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' });
    }
    onLoad?.(event);
  }} onError={event => {
    // A delayed remote-image error must never replace a cover already read from
    // local storage. Stop after the original URL and icon instead of retrying forever.
    if (localSource.current) { setSource(localSource.current); return; }
    const failed = event.currentTarget.src;
    failures.current.add(failed);
    const original = new URL(fallback, location.href).href;
    const icon = new URL('/icon.svg', location.href).href;
    if (!failures.current.has(original) && failed !== original) setSource(fallback);
    else if (!failures.current.has(icon) && failed !== icon) {
      setSource('/icon.svg');
      if (thumbnail) loadLocal.current?.();
    }
  }}/>;
}
