import React, { useEffect, useState, type ReactNode } from 'react';
import { useServerOnline } from '../../hooks/useNetworkState.js';
import { cacheArtwork, forgetArtwork, readArtwork } from '../../lib/artwork.js';

type Props = {
  cacheId: string;
  src?: string;
  className?: string;
  fallback?: ReactNode;
};

export function CachedImage({ cacheId, src, className, fallback = null }: Props) {
  const online = useServerOnline();
  const [image, setImage] = useState<{ id: string; source?: string; url: string }>();
  const [failed, setFailed] = useState<string>();
  const inline = src?.startsWith('data:image/') ? src : undefined;
  const url = image?.id === cacheId && image?.source === src ? image?.url : inline;

  useEffect(() => {
    if (src === '') {
      void forgetArtwork(cacheId).catch(() => {});
      return;
    }
    let active = true;

    const load = async () => {
      // Inline data: covers (synced profile/playlist images) already carry
      // their bytes; never fetch/cache them. Fetching one through
      // CapacitorHttp aborted the app (plain URLResponse vs Capacitor's
      // forced HTTPURLResponse cast) on every connected cold start.
      if (inline) return;
      const local = await readArtwork(cacheId, src).catch(() => null);
      if (!active) return;
      const blob = local ?? (src && online
        ? await cacheArtwork({ id: cacheId, artworkUrl: src }, true).catch(() => null)
        : null);
      if (!active || inline) return;
      const objectUrl = blob ? URL.createObjectURL(blob) : undefined;
      const url = objectUrl || src;
      if (url) setImage({ id: cacheId, source: src, url });
    };
    void load();
    return () => { active = false; };
  }, [cacheId, src, inline, online]);

  useEffect(() => () => {
    if (image?.url.startsWith('blob:')) URL.revokeObjectURL(image.url);
  }, [image]);

  return url && failed !== url
    ? <img className={className} src={url} alt="" draggable={false} decoding="async" onError={() => setFailed(url)}/>
    : fallback;
}
