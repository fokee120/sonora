import { useEffect, useState } from 'react';
import { useServerOnline } from '../../hooks/useNetworkState.js';
import { cacheArtwork, readArtwork } from '../../lib/artwork.js';
import type { Track } from '../../types/index.js';

const tones = new Map<string, string>();
const pending = new Map<string, Promise<string | undefined>>();
const fallback = '49 53 78';

type Cover = Pick<Track, 'id' | 'artworkUrl'> & { original?: boolean };

function loadTone(track: Cover, key: string, canFetch: boolean) {
  const requestKey = (canFetch ? 'online:' : 'local:') + key;
  const existing = pending.get(requestKey);
  if (existing) return existing;
  const job = (async () => {
    const blob = canFetch
      ? await cacheArtwork(track, track.original)
      : await readArtwork(track.id, track.original ? track.artworkUrl : undefined);
    if (!blob) return;
    const img = new Image();
    const url = URL.createObjectURL(blob);
    try {
      img.src = url;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 20;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;
      ctx.drawImage(img, 0, 0, 20, 20);
      const pixels = ctx.getImageData(0, 0, 20, 20).data;
      const bins = new Map<number, { score: number; r: number; g: number; b: number; weight: number }>();
      for (let i = 0; i < pixels.length; i += 4) {
        const [r, g, b, a] = pixels.subarray(i, i + 4);
        const hi = Math.max(r, g, b), lo = Math.min(r, g, b);
        if (a < 128 || hi < 24 || lo > 232) continue;
        const bucket = (r >> 5) * 64 + (g >> 5) * 8 + (b >> 5);
        const bin = bins.get(bucket) ?? { score: 0, r: 0, g: 0, b: 0, weight: 0 };
        bin.score += 1 + .75 * (hi - lo) / Math.max(hi, 1);
        bin.r += r; bin.g += g; bin.b += b; bin.weight++;
        bins.set(bucket, bin);
      }
      const best = [...bins.values()].sort((a, b) => b.score - a.score)[0];
      if (!best) return;
      const values = [best.r, best.g, best.b].map(channel => channel / best.weight);
      const peak = Math.max(...values);
      const tone = values.map(channel => Math.round(16 + (channel / peak) * Math.min(100, peak * .75))).join(' ');
      tones.set(key, tone);
      if (tones.size > 72) tones.delete(tones.keys().next().value!);
      return tone;
    } finally {
      URL.revokeObjectURL(url);
    }
  })().catch(() => undefined).finally(() => pending.delete(requestKey));
  pending.set(requestKey, job);
  return job;
}

export function useSpotifyTone(track: Cover | null | undefined, enabled = true) {
  const id = track?.id;
  const artworkUrl = track?.artworkUrl;
  const original = track?.original;
  const online = useServerOnline();
  const canFetch = online && !!artworkUrl;
  const key = id ? id + '\n' + (artworkUrl ?? '') : '';
  const [result, setResult] = useState<{ key: string; tone: string }>();
  useEffect(() => {
    if (!enabled || !id || !key || tones.has(key)) return;
    let current = true;
    void loadTone({ id, artworkUrl, original }, key, canFetch).then(tone => {
      if (current && tone) setResult({ key, tone });
    });
    return () => { current = false; };
  }, [enabled, id, artworkUrl, original, key, canFetch]);
  return tones.get(key) ?? (result?.key === key ? result.tone : fallback);
}
