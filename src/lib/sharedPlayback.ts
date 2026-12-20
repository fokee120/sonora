import { useSyncExternalStore } from 'react';
import { accountSnapshot, hasAccountAccess, refreshCloudSession } from './cloudAccount.js';
import { isServerOnline, subscribeConnection } from './serverConnection.js';
import { notify } from '../components/common/ToastHost.js';
import type { PlayerEngine } from './audio/PlayerEngine.js';
import type { Track } from '../types/index.js';
import type { DeliveredCommand, PlaybackCommand, PlaybackDevice, PlaybackView, SharedSnapshot } from './audio/sharedPlaybackTypes.js';
import { activateRemoteMediaSession, closeRemoteMediaSession, updateRemoteMediaSession } from './audio/sharedPlaybackMedia.js';
import { LOCAL_ONLY } from './localOnly.js';

const deviceId = (() => {
  try {
    const id = sessionStorage.getItem('sonora:playback-tab') || crypto.randomUUID();
    sessionStorage.setItem('sonora:playback-tab', id);
    return id;
  } catch { return crypto.randomUUID(); }
})();
export const getPlaybackDeviceId = () => deviceId;
const deviceName = /iPhone/.test(navigator.userAgent) ? 'iPhone' : /iPad/.test(navigator.userAgent) ? 'iPad'
  : /Windows/.test(navigator.userAgent) ? 'Windows PC' : /Macintosh/.test(navigator.userAgent) ? 'Mac' : 'Browser';

type Status = { enabled: boolean; ready: boolean; owner: string | null; devices: PlaybackDevice[]; deviceId: string; error: string };
const initialStatus: Status = { enabled: false, ready: false, owner: null, devices: [], deviceId, error: '' };
let status = initialStatus;
let room: PlaybackView | null = null;
let engine: PlayerEngine | null = null;
let uid = '';
let generation = 0;
let leaseUntil = 0;
let handled = 0;
let queueVersion = 0;
let sentQueueVersion = -1;
let positionRevision = 0;
let starting = 0;
let startId = 0;
let lastSent = 0;
let lastSignature = '';
let pulse: ReturnType<typeof setTimeout> | undefined;
let urgentPulse = false;
let stateSequence = 0;
let inFlight: Promise<void> | null = null;
let pulseAgain = false;
let watch: AbortController | null = null;
let started = false;
let pending: {
  id: string; action: PlaybackCommand['action']; sequence?: number; epoch: number;
  timer: ReturnType<typeof setTimeout>; check: ReturnType<typeof setInterval>;
} | null = null;
let checkingStatus: Promise<void> | null = null;
type CommandReply = { enabled?: boolean; sequence?: number; view?: PlaybackView };
let receiptWait: { requestId: string; resolve: (reply: CommandReply) => void } | null = null;

const statusListeners = new Set<() => void>();
const remoteListeners = new Set<() => void>();
const progressListeners = new Set<() => void>();
const subscribe = (listeners: Set<() => void>) => (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const subscribeStatus = subscribe(statusListeners);
const subscribeRemote = subscribe(remoteListeners);
const subscribeProgress = subscribe(progressListeners);
function publishStatus(patch: Partial<Status>) {
  if (!(Object.keys(patch) as (keyof Status)[]).some(key => patch[key] !== status[key])) return;
  status = { ...status, ...patch };
  for (const listener of statusListeners) listener();
}
export const useSharedPlayback = () => useSyncExternalStore(subscribeStatus, () => status);

let remote: SharedSnapshot | null = null;
let timedRemote: SharedSnapshot | null = null;
let staticRemote: SharedSnapshot | null = null;
let clock: { position: number; time: number; rate: number } | null = null;
let clockTimer: ReturnType<typeof setInterval> | undefined;
const readClock = () => {
  if (!clock || !remote) return remote?.position ?? 0;
  const duration = remote.duration || remote.track?.duration || Infinity;
  return Math.min(duration, Math.max(0, clock.position + (performance.now() - clock.time) / 1000 * clock.rate));
};
function tick() {
  if (!remote) return;
  const position = readClock();
  if (timedRemote && Math.abs(position - timedRemote.position) < .04) return;
  timedRemote = { ...remote, position };
  for (const listener of progressListeners) listener();
}
export const useRemotePlayback = (progress = true) => useSyncExternalStore(
  progress ? subscribeProgress : subscribeRemote, () => progress ? timedRemote : staticRemote,
);

function clearPending() {
  if (pending) {
    clearTimeout(pending.timer);
    clearInterval(pending.check);
  }
  pending = null;
}
function publishRemote(next: SharedSnapshot | null, reanchor = false) {
  const previous = remote;
  remote = next;
  if (!remote) {
    clock = null;
    clearInterval(clockTimer);
    clockTimer = undefined;
    if (closeRemoteMediaSession()) engine?.restoreLocalMediaSession();
  } else if (!clockTimer && remote.playing && !remote.loading) {
    clockTimer = setInterval(tick, 200);
  } else if (clockTimer && (!remote.playing || remote.loading)) {
    clearInterval(clockTimer);
    clockTimer = undefined;
  }
  // The transport buttons and queue should only redraw for actual changes.
  const staticChanged = previous !== remote && (!previous || !remote || previous.track !== remote.track || previous.items !== remote.items ||
    previous.queue !== remote.queue || previous.playing !== remote.playing || previous.loading !== remote.loading ||
    previous.error !== remote.error || previous.shuffle !== remote.shuffle || previous.repeatMode !== remote.repeatMode ||
    previous.queueIndex !== remote.queueIndex || previous.duration !== remote.duration || previous.playlistId !== remote.playlistId ||
    previous.playlistProfileId !== remote.playlistProfileId);
  if (staticChanged || reanchor || !timedRemote) {
    timedRemote = remote ? { ...remote, position: readClock() } : null;
    for (const listener of progressListeners) listener();
  }
  if (staticChanged) {
    staticRemote = remote;
    for (const listener of remoteListeners) listener();
  }
  if (next) {
    if (navigator.maxTouchPoints > 0 && next.track && next.playing) enableRemoteLockScreen(false);
    else updateRemoteMediaSession(next, readClock());
  }
}

function updateRemote(view: PlaybackView) {
  if (!view.enabled || !view.owner || view.owner === deviceId) {
    clearPending();
    publishRemote(null);
    return;
  }
  if (pending && view.receipt && view.receipt.requestId === pending.id) pending.sequence = view.receipt.sequence;
  if (pending && (pending.epoch !== view.epoch || (pending.sequence && view.applied >= pending.sequence))) clearPending();
  const incoming = view.snapshot;
  if (!incoming) { publishRemote(null); return; }
  const holding = pending?.action;
  const loading = incoming.loading || holding === 'play' || holding === 'next' || holding === 'previous' ||
    holding === 'track' || holding === 'playlist';
  const playing = incoming.playing && !loading && holding !== 'pause';
  const previous = remote;
  const now = performance.now();
  const moving = playing && !loading;
  const predicted = readClock();
  const previousMoving = previous?.playing && !previous.loading;
  const sampleAge = Math.max(0, Math.min(2000, view.serverNow - (incoming.sampledAt ?? view.serverNow))) / 1000;
  const sample = incoming.position + (moving ? sampleAge : 0);
  const reset = !previous || previous.track?.id !== incoming.track?.id ||
    previous.positionRevision !== incoming.positionRevision || previousMoving !== moving;
  const error = sample - predicted;
  // Slew ordinary clock drift. A seek or a new track intentionally reanchors.
  const snap = reset;
  clock = { time: now, position: snap || !moving ? sample : predicted,
    rate: moving ? Math.max(.85, Math.min(1.15, 1 + error / 4)) : 0 };
  publishRemote({ ...incoming, playing, loading, error: holding ? null : incoming.error }, snap || !moving);
}

class RequestFailure extends Error {
  constructor(message: string, readonly retryable = false) { super(message); }
}
async function post<T>(body: object, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch('/api/playback', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 2, deviceId, name: deviceName, epoch: room?.epoch, instance: room?.instance,
        knownQueue: room?.queueRevision, ...body }), signal: signal || AbortSignal.timeout(7500) });
  } catch {
    throw new RequestFailure('Reconnecting to your playback devices…', true);
  }
  if (response.status === 401) {
    void refreshCloudSession();
    throw new RequestFailure('Sign in again to control playback.');
  }
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    throw new RequestFailure(detail?.error || 'Couldn’t connect to your playback devices.', response.status >= 500);
  }
  return response.json();
}

const canConnect = () => hasAccountAccess() && accountSnapshot().authenticated && isServerOnline();
const owner = () => status.enabled && status.owner === deviceId && !room?.revoked;
const outputSignature = () => {
  const value = engine?.getState();
  return JSON.stringify([value?.currentTrack?.id, value?.isPlaying, value?.isLoading, value?.error,
    value?.shuffle, value?.repeatMode, value?.duration, value?.playlistId, value?.playlistProfileId, engine?.getQueueIndex()]);
};
function leanTrack(track: Track) {
  if ((track.artworkUrl?.length ?? 0) <= 1024 && !track.lyrics) return track;
  const { lyrics, ...copy } = track;
  return { ...copy, artworkUrl: copy.artworkUrl && copy.artworkUrl.length <= 1024 ? copy.artworkUrl : undefined };
}
function takeSnapshot(includeQueue: boolean): SharedSnapshot | undefined {
  if (!engine) return;
  const value = engine.getState();
  const context = engine.getSharedQueueContext();
  const shrink = (items: NonNullable<SharedSnapshot['items']>) => items.slice(0, 5000).map(item => ({ ...item, track: leanTrack(item.track) }));
  return {
    track: value.currentTrack && leanTrack(value.currentTrack), queue: [], position: value.currentTime,
    playing: value.isPlaying && !value.isLoading, loading: value.isLoading || (!!starting && !value.isPlaying),
    duration: value.duration, error: starting ? null : value.error, playlistId: value.playlistId, shuffle: value.shuffle, repeatMode: value.repeatMode,
    queueIndex: engine.getQueueIndex(), positionRevision, playlistProfileId: context.playlistProfileId, listening: context.listening,
    ...(includeQueue ? { items: shrink(engine.getQueue()), manualBase: context.manualBase ? shrink(context.manualBase) : null } : {}),
  };
}

function schedulePulse(urgent = false) {
  urgentPulse ||= urgent;
  if (pulse !== undefined) return;
  pulse = setTimeout(() => {
    pulse = undefined;
    const immediate = urgentPulse;
    urgentPulse = false;
    void heartbeat(immediate);
  }, 0);
}
function runCommand(command: DeliveredCommand) {
  const player = engine;
  if (!player) return;
  const start = (task: () => void | Promise<void>) => {
    const token = ++startId;
    starting = token;
    void Promise.resolve(task()).catch(() => {}).finally(() => {
      if (starting === token) { starting = 0; schedulePulse(true); }
    });
  };
  switch (command.action) {
    case 'playlist': start(() => player.playPlaylist(command.id, command.tracks, command.shuffle, command.startTrack, command.profileId)); break;
    case 'playlistOrder': player.setPlaylistOrder(command.id, command.tracks); break;
    case 'setQueue': player.setQueue(command.tracks, command.activeTrack); break;
    case 'removeQueue': player.removeFromQueue(command.queueId); break;
    case 'clearQueue': player.clearQueue(); break;
    case 'repeatMode': player.setRepeatMode(command.mode); break;
    case 'track': start(() => player.playTrack(command.track, command.queue, command.shuffle)); break;
    case 'play': start(() => player.play()); break;
    case 'pause': starting = 0; player.pause(); break;
    case 'next': player.next(); break;
    case 'previous': player.previous(command.skipCurrent === true); break;
    case 'seek': positionRevision++; player.seek(command.position); break;
    case 'shuffle': player.toggleShuffle(); break;
    case 'repeat': player.cycleRepeatMode(); break;
    case 'queue': command.next ? player.playNext(command.track, command.source) : player.addToQueue(command.track, command.source); break;
  }
}

function applyView(view: PlaybackView, claimed = false) {
  if (typeof view?.enabled !== 'boolean' || typeof view.instance !== 'string' ||
      !Number.isSafeInteger(view.epoch) || !Number.isSafeInteger(view.revision) ||
      !Array.isArray(view.devices) || !Array.isArray(view.commands)) {
    throw new RequestFailure('The playback service did not return a device status.', true);
  }
  const previous = room;
  if (previous && view.instance === previous.instance && view.revision < previous.revision) return;
  const newEpoch = !previous || view.instance !== previous.instance || view.epoch !== previous.epoch;
  const queueChanged = !previous || view.instance !== previous.instance || view.queueRevision !== previous.queueRevision;
  if (view.snapshot && previous?.snapshot) {
    if (!queueChanged) view.snapshot = { ...view.snapshot, queue: previous.snapshot.queue,
      items: previous.snapshot.items, manualBase: previous.snapshot.manualBase };
    if (view.snapshot.track && JSON.stringify(view.snapshot.track) === JSON.stringify(previous.snapshot.track)) {
      view.snapshot.track = previous.snapshot.track;
    }
  }
  if (view.revoked && !previous?.revoked) revokedSnapshot = takeSnapshot(true);
  room = view;
  if (receiptWait && view.receipt?.requestId === receiptWait.requestId) {
    receiptWait.resolve({ sequence: view.receipt.sequence });
  }
  if (newEpoch) {
    handled = view.applied;
    sentQueueVersion = -1;
    leaseUntil = 0;
  }
  if (view.owner === deviceId) {
    stateSequence = Math.max(stateSequence, view.ownerStateSequence ?? 0);
    if (view.leaseMs > 0) leaseUntil = Date.now() + view.leaseMs;
  }
  const devices = JSON.stringify(status.devices) === JSON.stringify(view.devices) ? status.devices : view.devices;
  publishStatus({ enabled: view.enabled, owner: view.owner, devices, ready: true, error: '' });
  updateRemote(view);

  if (view.enabled && previous?.owner === deviceId && (view.owner !== deviceId || view.revoked)) {
    starting = 0;
    if (engine && (engine.getState().isPlaying || engine.getState().isLoading)) engine.pause({ hard: true });
  }
  if (view.revoked) { schedulePulse(); return; }
  if (!owner() || !engine) return;
  if (newEpoch && !claimed && previous?.owner && previous.owner !== deviceId && view.snapshot?.track) {
    const snapshot = view.snapshot;
    void engine.receiveSharedPlayback({ ...snapshot, track: view.snapshot.track, queue: snapshot.items?.map(item => item.track) ?? snapshot.queue,
      playing: snapshot.playing || !!snapshot.loading }).finally(schedulePulse);
  }
  for (const command of view.commands) {
    if (command.sequence <= handled) continue;
    handled = command.sequence;
    runCommand(command);
    schedulePulse(true);
  }
}

let revokedSnapshot: SharedSnapshot | undefined;
function heartbeat(urgent = false): Promise<void> {
  // Native Playing or Pause must get through even if an earlier request's
  // response is stalled. The server discards older owner state by sequence.
  if (inFlight && !(urgent && owner())) { pulseAgain = true; return inFlight; }
  if (!canConnect()) return Promise.resolve();
  const token = generation;
  const isOwner = status.enabled && status.owner === deviceId;
  const sentQueue = queueVersion;
  const includeQueue = sentQueue !== sentQueueVersion;
  const snapshot = isOwner ? revokedSnapshot ?? takeSnapshot(includeQueue) : undefined;
  const epoch = room?.epoch;
  lastSent = Date.now();
  const job = post<PlaybackView>({ action: 'heartbeat', snapshot, applied: handled, stateSequence: snapshot ? ++stateSequence : undefined, ack: !!room?.revoked,
    keepQueue: !includeQueue && !revokedSnapshot }).then(view => {
    if (token !== generation || (room && view.instance === room.instance && view.revision < room.revision)) return;
    if (snapshot && view.epoch === epoch) sentQueueVersion = Math.max(sentQueueVersion, sentQueue);
    if (!view.revoked) revokedSnapshot = undefined;
    applyView(view);
    ensureWatch();
  }).catch(error => {
    if (token === generation && inFlight === job && status.enabled) publishStatus({ error: error.message });
  }).finally(() => {
    if (inFlight !== job) return;
    inFlight = null;
    if (pulseAgain) { pulseAgain = false; schedulePulse(); }
  });
  inFlight = job;
  return job;
}

function ensureWatch() {
  if (watch || !status.enabled || !canConnect()) return;
  const controller = new AbortController();
  watch = controller;
  const token = generation;
  void (async () => {
    let failures = 0;
    while (!controller.signal.aborted && status.enabled && canConnect()) {
      try {
        const view = await post<PlaybackView>({ action: 'watch', revision: room?.revision },
          AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]));
        if (controller.signal.aborted || token !== generation) break;
        applyView(view);
        failures = 0;
      } catch (error) {
        if (controller.signal.aborted || token !== generation) break;
        if (++failures > 1) publishStatus({ error: 'Reconnecting to your playback devices…' });
        await new Promise(resolve => setTimeout(resolve, Math.min(4000, 300 * 2 ** failures)));
      }
    }
  })().finally(() => { if (watch === controller) watch = null; });
}

export async function authorizeSharedPlayback() {
  if (LOCAL_ONLY) return true; // single device, no playback rooms
  if (!hasAccountAccess()) return false;
  if (!isServerOnline()) return true;
  if (!status.ready && canConnect()) await heartbeat();
  if (!status.enabled) return true;
  if (owner() && Date.now() < leaseUntil) return true;
  const token = generation;
  try {
    const view = await post<PlaybackView & { granted: boolean }>({ action: 'claim' });
    if (token !== generation) return false;
    if (!view.enabled) return true;
    applyView(view, true);
    if (view.granted) return true;
    notify('Choose this device in the device menu to move playback here.');
  } catch { notify('Couldn’t verify the active playback device.', true); }
  return false;
}

export function initializeSharedPlayback(player: PlayerEngine) {
  if (LOCAL_ONLY) return;
  if (started) return;
  started = true;
  engine = player;
  let recentPosition = player.getState().currentTime;
  let lastTrack = player.getState().currentTrack?.id;
  let recentTime = performance.now();
  player.subscribe(value => {
    const now = performance.now();
    if (value.currentTrack?.id === lastTrack &&
      (value.currentTime < recentPosition - .5 || value.currentTime - recentPosition > (now - recentTime) / 1000 + .8)) {
      positionRevision++;
      if (owner()) schedulePulse();
    }
    lastTrack = value.currentTrack?.id;
    recentPosition = value.currentTime;
    recentTime = now;
    const signature = outputSignature();
    if (signature === lastSignature) return;
    lastSignature = signature;
    if (owner()) schedulePulse(true);
  });
  player.subscribeQueue(() => { queueVersion++; if (owner()) schedulePulse(); });
  const recheck = () => {
    const account = accountSnapshot();
    const next = hasAccountAccess() ? account.profile?.uid || '' : '';
    if (uid !== next) {
      uid = next;
      generation++;
      watch?.abort(); watch = null; inFlight = null; pulseAgain = false; checkingStatus = null;
      receiptWait?.resolve({});
      leaseUntil = 0; room = null; handled = 0; starting = 0; revokedSnapshot = undefined;
      if (!next) player.pause({ hard: true });
      clearPending();
      publishRemote(null);
      publishStatus(initialStatus);
    }
    if (canConnect()) { if (Date.now() - lastSent > 200) schedulePulse(); ensureWatch(); }
    else if (!isServerOnline()) { watch?.abort(); watch = null; publishRemote(null); }
  };
  let online = isServerOnline();
  subscribeConnection(() => { if (online !== isServerOnline()) { online = isServerOnline(); recheck(); } });
  window.addEventListener('sonora:account-access', recheck);
  window.addEventListener('focus', recheck);
  window.addEventListener('online', recheck);
  const activateOnInteraction = (event: Event) => {
    if (event.isTrusted && navigator.maxTouchPoints > 0 && remote?.playing) enableRemoteLockScreen(true);
  };
  document.addEventListener('touchend', activateOnInteraction, { capture: true, passive: true });
  document.addEventListener('click', activateOnInteraction, { capture: true });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    recheck();
    if (remote) void refreshRemoteStatus();
  });
  setInterval(() => {
    if (isServerOnline() && owner() && leaseUntil && Date.now() > leaseUntil) {
      leaseUntil = 0; player.pause({ hard: true });
    }
    if (Date.now() - lastSent >= (status.enabled ? 3500 : 12000)) void heartbeat();
  }, 1000);
  recheck();
}

export async function setSharedPlaybackEnabled(enabled: boolean) {
  if (LOCAL_ONLY) return;
  const token = generation;
  try {
    const view = await post<PlaybackView>({ action: 'preference', enabled });
    if (token !== generation) return;
    applyView(view);
    if (enabled && engine?.getState().isPlaying) await authorizeSharedPlayback();
    if (enabled) ensureWatch(); else { watch?.abort(); watch = null; }
  } catch (error) { notify((error as Error).message, true); }
}

function refreshRemoteStatus(): Promise<void> {
  if (checkingStatus) return checkingStatus;
  if (!status.enabled || !canConnect()) return Promise.resolve();
  const token = generation;
  const request = post<PlaybackView>({ action: 'watch' }, AbortSignal.timeout(1800)).then(view => {
    if (token === generation) applyView(view);
  }).catch(() => { /* Regular status updates continue if this fast request is interrupted. */ })
    .finally(() => { if (checkingStatus === request) checkingStatus = null; });
  checkingStatus = request;
  return request;
}

async function postCommand(body: object, requestId: string, timeout: number): Promise<CommandReply> {
  const receipt = new Promise<CommandReply>(resolve => { receiptWait = { requestId, resolve }; });
  try {
    return await Promise.race([post<CommandReply>(body, AbortSignal.timeout(timeout)), receipt]);
  } finally {
    if (receiptWait?.requestId === requestId) receiptWait = null;
  }
}

let commandChain = Promise.resolve();
function sendCommand(command: PlaybackCommand, requestId: string, token: number) {
  const send = async () => {
    if (token !== generation) return;
    const body = { action: 'command', command, requestId };
    let result: CommandReply;
    const received = () => room?.receipt?.requestId === requestId;
    try { result = await postCommand(body, requestId, 2500); }
    catch (error) {
      if (token !== generation || received()) return;
      if (!(error instanceof RequestFailure) || !error.retryable) throw error;
      try { result = await postCommand(body, requestId, 3500); }
      catch (retryError) {
        await refreshRemoteStatus();
        if (token !== generation || received()) return;
        if (retryError instanceof RequestFailure && retryError.retryable && pending?.id === requestId) {
          // A lost response is not a rejection. Keep reconciling in the
          // background until the actual output state or request deadline.
          return;
        }
        throw retryError;
      }
    }
    if (token !== generation) return;
    if (result.view) applyView(result.view);
    if (pending?.id === requestId) {
      pending.sequence = result.sequence;
      if (!result.sequence || (room && room.applied >= result.sequence)) clearPending();
      if (room) updateRemote(room);
    }
    if (result.enabled === false) void heartbeat();
  };
  const job = commandChain.then(send);
  commandChain = job.catch(() => {});
  return job;
}

export async function selectPlaybackDevice(target: string) {
  try {
    await sendCommand({ action: 'transfer', target }, crypto.randomUUID(), generation);
    void heartbeat();
  } catch (error) { notify((error as Error).message, true); }
}

export function enableRemoteLockScreen(userGesture = true) {
  if (!remote?.track || !isServerOnline()) return;
  activateRemoteMediaSession(remote, readClock(), command => { dispatchRemote(command, false); }, userGesture);
}

function dispatchRemote(command: PlaybackCommand, userGesture: boolean) {
  if (!status.enabled || !status.owner || status.owner === deviceId || !isServerOnline()) return false;
  if (userGesture && navigator.maxTouchPoints > 0 && ['play', 'pause', 'next', 'previous'].includes(command.action)) enableRemoteLockScreen();
  const requestId = crypto.randomUUID();
  if (room && ['play', 'pause', 'track', 'playlist', 'next', 'previous'].includes(command.action)) {
    clearPending();
    pending = {
      id: requestId, action: command.action, epoch: room.epoch,
      check: setInterval(() => void refreshRemoteStatus(), 600),
      timer: setTimeout(() => {
        if (pending?.id !== requestId) return;
        const accepted = pending.sequence !== undefined;
        clearPending();
        if (room) updateRemote(room);
        if (!accepted) notify('Couldn’t confirm that your playback device received the command.', true);
      }, 15000),
    };
    updateRemote(room);
  }
  void sendCommand(command, requestId, generation).catch(error => {
    if (pending?.id === requestId) { clearPending(); if (room) updateRemote(room); }
    notify(error.message || 'Couldn’t reach your playback device. Try again.', true);
  });
  return true;
}

export const remotePlaybackCommand = (command: PlaybackCommand) => dispatchRemote(command, true);
