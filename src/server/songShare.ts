import express, { type Request } from 'express';
import { lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { renderSongClip } from './songClip.js';

const videoId = /^[\w-]{11}$/;
const token = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/;
const maxSavedPreviews = 240;
const maxPendingPreviews = 8;
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
const field = (value: unknown) => typeof value === 'string' ? value.trim().slice(0, 150) : '';

function webOrigin(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin;
  } catch { /* A self-hosted origin may be absent. */ }
}

export function publicSongShareOrigin() {
  return webOrigin(process.env.SONORA_PUBLIC_ORIGIN || '');
}

function requestOrigin(req: Request) {
  const https = req.secure || req.get('x-forwarded-proto') === 'https';
  return publicSongShareOrigin() ?? webOrigin((https ? 'https://' : 'http://') + req.get('host'));
}

function artworkUrl(value: unknown, id: string) {
  if (typeof value === 'string' && value.length <= 512) {
    try {
      const url = new URL(value);
      if (url.protocol === 'https:' && !url.port && !url.username && !url.password
        && /^(?:lh\d+\.googleusercontent\.com|yt3\.ggpht\.com|yt3\.googleusercontent\.com)$/.test(url.hostname)) return url.href;
    } catch { /* Use the track's YouTube thumbnail. */ }
  }
  return 'https://i.ytimg.com/vi/' + id + '/hqdefault.jpg';
}

const cachedFile = (path: string) => lstat(path).then(file => file.isFile() ? file : undefined, () => undefined);

async function trimPreviews(directory: string) {
  const entries = (await readdir(directory, { withFileTypes: true })).filter(entry => {
    const [id, key, extension] = entry.name.split('.');
    return entry.isFile() && extension === 'mp4' && entry.name === id + '.' + key + '.mp4'
      && videoId.test(id) && token.test(key);
  });
  if (entries.length <= maxSavedPreviews) return;
  const recent = await Promise.all(entries.map(async entry => {
    const path = join(directory, entry.name);
    return { path, time: (await cachedFile(path))?.mtimeMs ?? 0 };
  }));
  recent.sort((a, b) => b.time - a.time);
  await Promise.allSettled(recent.slice(maxSavedPreviews).map(file => rm(file.path, { force: true })));
}

export function createSongShare({
  directory = resolve('.sonora/share-clips'),
  render = renderSongClip,
} = {}) {
  const links = express.Router();
  const prepare = express.Router();
  const pending = new Map<string, Promise<void>>();
  const clipPath = (id: string, key: string) => join(directory, id + '.' + key + '.mp4');

  async function savePreview(id: string, path: string) {
    if (await cachedFile(path)) return;
    const bytes = await render(id);
    await mkdir(directory, { recursive: true });
    const temporary = path + '.tmp';
    try {
      await writeFile(temporary, bytes);
      await rename(temporary, path);
    } finally { await rm(temporary, { force: true }).catch(() => {}); }
    await trimPreviews(directory).catch(() => {});
  }

  // Mounted behind Sonora's session check. Crawlers can only fetch a clip
  // prepared by a listener who explicitly shared that track.
  prepare.post('/api/share/song/:id/preview/:token', (req, res) => {
    const { id, token: key } = req.params;
    if (!videoId.test(id) || !token.test(key) || !req.is('application/json')) return res.sendStatus(400);
    const path = clipPath(id, key);
    if (!pending.has(path)) {
      if (pending.size >= maxPendingPreviews) return res.sendStatus(503);
      const task = savePreview(id, path).catch(error => {
        console.warn('[song-share] Preview could not be prepared:', (error as NodeJS.ErrnoException)?.code || 'media unavailable');
      }).finally(() => pending.delete(path));
      pending.set(path, task);
    }
    res.set('Cache-Control', 'no-store').sendStatus(202);
  });

  links.get('/share/song/:id/preview/:token.mp4', async (req, res) => {
    const { id, token: key } = req.params;
    if (!videoId.test(id) || !token.test(key)) return res.sendStatus(404);
    const path = clipPath(id, key);
    await pending.get(path);
    if (res.destroyed) return;
    if (!await cachedFile(path)) return res.set('Cache-Control', 'no-store').sendStatus(404);
    res.set('X-Content-Type-Options', 'nosniff').sendFile(path, { maxAge: '7d', immutable: true, dotfiles: 'allow' });
  });

  links.get('/share/song/:id', async (req, res) => {
    const id = req.params.id;
    if (!videoId.test(id)) return res.sendStatus(404);
    const title = escapeHtml(field(req.query.title) || 'Shared song');
    const artist = escapeHtml(field(req.query.artist));
    const artwork = escapeHtml(artworkUrl(req.query.art, id));
    const youtube = 'https://www.youtube.com/watch?v=' + id;
    const origin = requestOrigin(req);
    const canonical = origin ? escapeHtml(origin + req.originalUrl) : '';
    const key = typeof req.query.preview === 'string' && token.test(req.query.preview) ? req.query.preview : undefined;
    const file = key && clipPath(id, key);
    const media = origin && key && file && (pending.has(file) || await cachedFile(file))
      ? escapeHtml(origin + '/share/song/' + id + '/preview/' + key + '.mp4') : '';
    res.set({
      'Cache-Control': key && !media ? 'no-store' : 'public, max-age=300',
      'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
    }).type('html').send(`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${title} · Sonora</title>
<meta property="og:type" content="website">
<meta property="og:url" content="${canonical}">
<meta property="og:site_name" content="Sonora">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${artist || 'Listen on YouTube'}">
<meta property="og:image" content="${artwork}">
<meta property="og:image:alt" content="${title}">
<meta name="twitter:card" content="summary_large_image">
${media ? `<meta property="og:video" content="${media}">
<meta property="og:video:secure_url" content="${media}">
<meta property="og:video:type" content="video/mp4">
<meta property="og:video:width" content="384">
<meta property="og:video:height" content="384">` : ''}
<meta http-equiv="refresh" content="0; url=${youtube}">
</head><body><a href="${youtube}">Listen on YouTube</a></body></html>`);
  });

  return { links, prepare };
}
