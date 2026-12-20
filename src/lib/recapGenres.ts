import { useEffect, useMemo, useState } from 'react';
import { dbService } from './db.js';
import { LOCAL_ONLY } from './localOnly.js';
import type { Track } from '../types/index.js';
import type { PlayEntry } from './recap.js';

type Genre = { genre: string | null; expires: number };
const key = (id: string) => 'recap:genre:' + id;
const pending = new Map<string, Promise<void>>();

async function fetchGenres(tracks: Track[]) {
  const fresh = tracks.filter(track => !pending.has(track.id));
  if (fresh.length) {
    const request = (async () => {
      if (LOCAL_ONLY) {
        const { findGenreDirect } = await import('./innertube/providers.js');
        const data = await Promise.all(fresh.map(async track => {
          try { return { id: track.id, genre: await findGenreDirect(track.title, track.artist) }; }
          catch { return null; }
        }));
        await Promise.all(fresh.map(track => {
          const result = data.find(item => item?.id === track.id);
          if (!result) return;
          return dbService.setSetting(key(track.id), { genre: result.genre, expires: Date.now() + (result.genre ? 30 : 1) * 86_400_000 });
        }));
        return;
      }
      const response = await fetch('/api/catalog/genres', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20_000),
        body: JSON.stringify({ songs: fresh.map(({id, title, artist}) => ({id, title, artist})) }),
      });
      if (!response.ok) return;
      const data: { id: string; genre: string | null }[] = await response.json();
      await Promise.all(fresh.map(track => {
        const result = data.find(item => item.id === track.id);
        if (!result) return;
        return dbService.setSetting(key(track.id), { genre: result.genre, expires: Date.now() + (result.genre ? 30 : 1) * 86_400_000 });
      }));
    })().finally(() => fresh.forEach(track => pending.delete(track.id)));
    fresh.forEach(track => pending.set(track.id, request));
  }
  await Promise.all(tracks.map(track => pending.get(track.id)));
}

export function useRecapGenres(entries: PlayEntry[], tracks: Track[], online: boolean) {
  const [genres, setGenres] = useState<Record<string, string>>({});
  const missing = useMemo(() => {
    const songs = new Map(tracks.map(track => [track.id, track]));
    const counts = new Map<Track, number>();
    for (const entry of entries) {
      const track = songs.get(entry.trackId) ?? entry.track;
      if (!track?.title || !track.artist || track.genre || track.source === 'podcast') continue;
      songs.set(track.id, track);
      counts.set(track, (counts.get(track) ?? 0) + 1);
    }
    return [...counts].sort((a, b) => b[1] - a[1]).map(([track]) => track);
  }, [entries, tracks]);
  const lookupKey = JSON.stringify(missing.map(({id, title, artist}) => [id, title, artist]));
  useEffect(() => {
    let active = true;
    void (async () => {
      const read = async () => Promise.all(missing.map(async track => [track, await dbService.getSetting<Genre | null>(key(track.id), null)] as const));
      const publish = (records: Awaited<ReturnType<typeof read>>) => {
        if (active) setGenres(Object.fromEntries(records.flatMap(([track, value]) => value?.genre ? [[track.id, value.genre]] : [])));
      };
      const cached = await read();
      publish(cached);
      const needsLookup = cached.filter(([, value]) => !value || value.expires < Date.now()).slice(0, 12).map(([track]) => track);
      if (!active || !online || !needsLookup.length) return;
      await fetchGenres(needsLookup);
      if (active) publish(await read());
    })().catch(() => {});
    return () => { active = false; };
  }, [lookupKey, online]);
  return genres;
}
