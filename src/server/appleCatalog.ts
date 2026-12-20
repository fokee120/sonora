import express from 'express';
import { TransferSlots } from './ytmusic/transferSlots.js';
import { transferPodcastAudio } from './podcastAudio.js';
import type { Track } from '../types/index.js';

const router = express.Router();
const genreSlots = new TransferSlots(2, 30);
const podcastSlots = new TransferSlots(3, 20);
const genreCache = new Map<string, { value: string | null; expires: number }>();
const genrePending = new Map<string, Promise<string | null>>();
const clean = (value: unknown, max = 180) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const https = (value: unknown) => typeof value === 'string' && /^https:\/\//i.test(value) ? value : undefined;
const numericId = (value: unknown) => /^\d{1,16}$/.test(String(value ?? '')) ? String(value) : '';
const normalize = (value: unknown) => clean(value).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

async function catalog(endpoint: 'search' | 'lookup', params: Record<string, string>, signal = AbortSignal.timeout(8000)) {
  const response = await fetch('https://itunes.apple.com/' + endpoint + '?' + new URLSearchParams(params),
    { signal, redirect: 'error', headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error('Apple catalog returned ' + response.status);
  const data = await response.json();
  if (!Array.isArray(data.results)) throw new Error('Apple catalog returned an invalid response');
  return data.results;
}

async function findGenre(title: string, artist: string) {
  const key = normalize(title) + '|' + normalize(artist);
  const cached = genreCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;
  const pending = genrePending.get(key);
  if (pending) return pending;
  const request = (async () => {
    const signal = AbortSignal.timeout(12_000);
    const release = await genreSlots.acquire(signal);
    try {
      const rows = await catalog('search', { term: title + ' ' + artist, media: 'music', entity: 'song', limit: '15' }, signal);
      const match = rows.find(row => row.kind === 'song' && normalize(row.trackName) === normalize(title)
        && normalize(row.artistName) === normalize(artist) && clean(row.primaryGenreName));
      const value = clean(match?.primaryGenreName, 70) || null;
      genreCache.set(key, { value, expires: Date.now() + (value ? 30 : 1) * 86_400_000 });
      if (genreCache.size > 1500) genreCache.delete(genreCache.keys().next().value!);
      return value;
    } finally { release(); }
  })().finally(() => genrePending.delete(key));
  genrePending.set(key, request);
  return request;
}

router.post('/api/catalog/genres', async (req, res) => {
  const requested: unknown = req.body?.songs;
  if (!Array.isArray(requested) || !requested.length || requested.length > 12
    || requested.some(song => !clean(song?.id, 256) || !clean(song?.title) || !clean(song?.artist))) return res.sendStatus(400);
  const genres = await Promise.all(requested.map(async song => {
    try { return { id: clean(song.id, 256), genre: await findGenre(clean(song.title), clean(song.artist)) }; }
    catch { return null; }
  }));
  res.setHeader('Cache-Control', 'private, no-store').json(genres.filter(Boolean));
});

function show(row: any) {
  const id = numericId(row.collectionId || row.trackId);
  const title = clean(row.collectionName || row.trackName);
  if (!id || !title) return;
  return { id, title, publisher: clean(row.artistName), artworkUrl: https(row.artworkUrl600 || row.artworkUrl100), url: https(row.collectionViewUrl || row.trackViewUrl) };
}

router.get('/api/podcasts/search', async (req, res) => {
  const term = clean(req.query.q, 100);
  if (term.length < 2) return res.sendStatus(400);
  try {
    const rows = await catalog('search', { term, media: 'podcast', entity: 'podcast', limit: '24' });
    res.json({ shows: rows.flatMap(row => show(row) ?? []) });
  } catch { res.status(502).json({ error: 'Podcast search is temporarily unavailable.' }); }
});

async function loadPodcast(id: string) {
  const rows = await catalog('lookup', { id, media: 'podcast', entity: 'podcastEpisode', limit: '50' });
  const details = show(rows.find(row => row.kind === 'podcast') ?? {});
  if (!details || details.id !== id) return null;
  const episodes: Track[] = rows.flatMap(row => {
    const episodeId = numericId(row.trackId);
    const mediaUrl = https(row.episodeUrl);
    const title = clean(row.trackName);
    if (row.kind !== 'podcast-episode' || !episodeId || !title || !mediaUrl
      || row.episodeContentType === 'video') return [];
    return [{
      id: 'podcast:' + episodeId, title, artist: details.title, album: details.title, duration: Math.max(0, Number(row.trackTimeMillis) || 0) / 1000,
      artworkUrl: https(row.artworkUrl160) || details.artworkUrl, source: 'podcast', mediaUrl,
      cloudKey: 'podcast:' + episodeId, podcastShowId: id,
      releasedAt: typeof row.releaseDate === 'string' ? row.releaseDate : undefined,
    }];
  });
  return { show: details, episodes };
}

const podcastCatalog = new Map<string, { expiresAt: number; request: ReturnType<typeof loadPodcast> }>();
function getPodcast(id: string) {
  const cached = podcastCatalog.get(id);
  if (cached && cached.expiresAt > Date.now()) return cached.request;
  const request = loadPodcast(id).catch(error => {
    if (podcastCatalog.get(id)?.request === request) podcastCatalog.delete(id);
    throw error;
  });
  podcastCatalog.set(id, { request, expiresAt: Date.now() + 5 * 60_000 });
  if (podcastCatalog.size > 128) podcastCatalog.delete(podcastCatalog.keys().next().value!);
  return request;
}

router.get('/api/podcasts/:id', async (req, res) => {
  const id = numericId(req.params.id);
  if (!id) return res.sendStatus(400);
  try {
    const podcast = await getPodcast(id);
    if (!podcast) return res.status(404).json({ error: 'Podcast unavailable.' });
    res.json(podcast);
  } catch { res.status(502).json({ error: 'Episodes could not be loaded.' }); }
});

router.get('/api/podcasts/:id/episodes/:episodeId/download', async (req, res) => {
  const id = numericId(req.params.id);
  const episodeId = numericId(req.params.episodeId);
  if (!id || !episodeId) return res.sendStatus(400);
  const disconnected = new AbortController();
  res.once('close', () => disconnected.abort());
  const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(15 * 60_000)]);
  let release: (() => void) | undefined;
  try {
    release = await podcastSlots.acquire(signal);
    const podcast = await getPodcast(id);
    const audioUrl = podcast?.episodes.find(episode => episode.id === 'podcast:' + episodeId)?.mediaUrl;
    if (!audioUrl) return res.status(404).json({ error: 'This episode is no longer in the podcast catalog.' });
    await transferPodcastAudio(audioUrl, res, signal);
  } catch (error) {
    if (!res.headersSent && !res.destroyed) {
      const full = (error as { status?: number }).status === 503;
      res.status(full ? 503 : 502).json({ error: full ? 'Podcast downloads are busy. Try again shortly.' : 'The publisher’s audio could not be downloaded.' });
    }
  } finally { release?.(); }
});

export default router;
