import express from 'express';
import { playbackRooms } from './PlaybackRooms.js';
import { authenticatedAccount, sharedPlaybackEnabled, setSharedPlayback } from './googleLibrary.js';
import { readListeningCheckpoint } from '../../lib/audio/recapListening.js';
import type { SharedSnapshot } from '../../lib/audio/sharedPlaybackTypes.js';

export const playbackRouter = express.Router();
playbackRouter.use((req, res, next) => {
  const origin = req.headers.origin;
  const allowed = [process.env.SONORA_PUBLIC_ORIGIN || 'https://enzo-pc.tail1214fa.ts.net:8443',
    'http://localhost:3000', 'http://localhost:4173', 'http://127.0.0.1:4173', 'http://127.0.0.1:4175'];
  if (req.method === 'POST' && (!origin || !allowed.includes(origin))) return res.sendStatus(403);
  res.set('Cache-Control', 'private, no-store');
  next();
});
playbackRouter.use(express.json({ limit: '5mb' }));

function parseSnapshot(raw: SharedSnapshot | undefined): SharedSnapshot | undefined {
  if (!raw || !Number.isFinite(raw.position) || raw.position < 0 || typeof raw.playing !== 'boolean' ||
      !Array.isArray(raw.queue) || raw.queue.length > 5000 || (raw.track && typeof raw.track.id !== 'string')) return;
  return {
    track: raw.track, queue: raw.queue, position: raw.position, playing: raw.playing,
    listening: readListeningCheckpoint(raw.listening,raw.track?.id),
    duration: Number.isFinite(raw.duration) && raw.duration! > 0 ? raw.duration : undefined,
    loading: raw.loading === true, error: typeof raw.error === 'string' ? raw.error.slice(0, 240) : null,
    positionRevision: Number.isSafeInteger(raw.positionRevision) ? raw.positionRevision : 0,
    playlistId: raw.playlistId || null, playlistProfileId: raw.playlistProfileId || null,
    shuffle: raw.shuffle === true, repeatMode: raw.repeatMode === 'one' || raw.repeatMode === 'all' ? raw.repeatMode : 'off',
    items: Array.isArray(raw.items) && raw.items.length <= 5000 ? raw.items : undefined,
    manualBase: Array.isArray(raw.manualBase) && raw.manualBase.length <= 5000 ? raw.manualBase : null,
    queueIndex: Number.isInteger(raw.queueIndex) ? raw.queueIndex : 0,
  };
}

playbackRouter.post('/', async (req, res) => {
  const account = res.locals.account;
  if (!account) return res.sendStatus(401);
  const { uid } = account;
  const body = req.body || {};
  const id = body.deviceId;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9-]{8,80}$/.test(id)) return res.sendStatus(400);

  try {
    const modern = body.version === 2;
    const knownQueue = modern && body.instance === playbackRooms.instance ? body.knownQueue : undefined;
    if (body.action === 'preference') {
      if (typeof body.enabled !== 'boolean') return res.sendStatus(400);
      setSharedPlayback(uid, body.enabled);
      playbackRooms.release(uid);
    }
    const enabled = sharedPlaybackEnabled(uid);
    if (body.action === 'heartbeat' || body.action === 'preference') {
      const update = modern ? {
        knownQueue, keepQueue: body.keepQueue === true && knownQueue !== undefined,
        applied: Number.isSafeInteger(body.applied) ? body.applied : undefined,
        stateSequence: Number.isSafeInteger(body.stateSequence) && body.stateSequence > 0 ? body.stateSequence : undefined,
      } : undefined;
      const view = playbackRooms.heartbeat(uid, id, String(body.name || 'Sonora device').slice(0, 60),
        enabled ? parseSnapshot(body.snapshot) : undefined, body.ack === true, body.epoch, update);
      return res.json({ ...view, enabled });
    }
    if (body.action === 'watch' && modern) {
      const controller = new AbortController();
      const close = () => controller.abort();
      res.once('close', close);
      try {
        if (enabled && body.instance === playbackRooms.instance) await playbackRooms.watch(uid, id, body.revision, controller.signal);
        if (controller.signal.aborted) return;
        if (account.expires !== undefined) {
          const current = authenticatedAccount(req);
          if (!current || current.uid !== uid || current.access !== 'approved') return res.sendStatus(401);
        }
        return res.json({ ...playbackRooms.watchView(uid, id, knownQueue), enabled: sharedPlaybackEnabled(uid) });
      } finally { res.off('close', close); }
    }
    if (!enabled) return res.json({ enabled: false });
    if (body.action === 'claim') {
      const granted = playbackRooms.claim(uid, id);
      return res.json({ granted, ...playbackRooms.watchView(uid, id, knownQueue), enabled });
    }

    const command = body.command;
    if (body.action !== 'command' || !command || !['transfer', 'play', 'pause', 'next', 'previous', 'seek', 'track',
      'shuffle', 'repeat', 'queue', 'playlist', 'playlistOrder', 'setQueue', 'removeQueue', 'clearQueue', 'repeatMode'].includes(command.action)) return res.sendStatus(400);
    if (command.action === 'seek' && (!Number.isFinite(command.position) || command.position < 0)) return res.sendStatus(400);
    if (command.action === 'track' && (typeof command.track?.id !== 'string' ||
      !Array.isArray(command.queue) || command.queue.length > 5000)) return res.sendStatus(400);
    if (command.action === 'queue' && typeof command.track?.id !== 'string') return res.sendStatus(400);
    if (['playlist', 'playlistOrder', 'setQueue'].includes(command.action) &&
      (!Array.isArray(command.tracks) || command.tracks.length > 5000)) return res.sendStatus(400);
    if (command.action === 'repeatMode' && !['off', 'all', 'one'].includes(command.mode)) return res.sendStatus(400);
    const requestId = typeof body.requestId === 'string' && /^[\w-]{8,80}$/.test(body.requestId) ? body.requestId : undefined;
    const sequence = playbackRooms.command(uid, id, command, requestId);
    return res.json({ ok: true, sequence, ...(modern && { view: { ...playbackRooms.watchView(uid, id, knownQueue), enabled } }) });
  } catch (error) {
    if (!res.headersSent) res.status(409).json({ error: error instanceof Error ? error.message : 'Playback unavailable' });
  }
});
