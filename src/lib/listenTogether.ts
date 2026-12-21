import {useSyncExternalStore} from 'react';
import {accountSnapshot, hasAccountAccess} from './cloudAccount.js';
import {getPlaybackDeviceId, authorizeSharedPlayback} from './sharedPlayback.js';
import {playerEngine} from './audio/PlayerEngine.js';
import {isThemeStudioPreview} from './appearance.js';
import {isServerOnline} from './serverConnection.js';
import {notify} from '../components/common/ToastHost.js';
import type {TogetherAction, TogetherView} from './audio/listenTogetherTypes.js';

let view: TogetherView | null = null;
let clockOffset = 0;
let lastContact = 0;
let transportVersion = 0;
let clockSamples: {rtt: number; offset: number}[] = [];
let uid = '';
let activeKey = '';
let stagedKey = '';
let replaceQueue = false;
let pendingTransport = 0;
let waitingSince = 0;
let recoveredKey = '';
let presenceEnabled = true;
let sending: Promise<unknown> = Promise.resolve();
let started = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach(listener => listener());
const serverTime = () => Date.now() + clockOffset;
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
export const useListenTogether = () => useSyncExternalStore(listener => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}, () => view);

function clear() {
  const hadView = view;
  if (view?.room) {
    playerEngine.pauseTogether();
    playerEngine.setTogether(null);
  }
  view = null;
  activeKey = stagedKey = recoveredKey = '';
  clockSamples = [];
  waitingSince = 0;
  transportVersion++;
  if (hadView) emit();
}

const hooks = {
  canControl: () => view?.room?.leader === view?.self,
  prepare(track: NonNullable<NonNullable<TogetherView['room']>['track']>, position: number) {
    const key = crypto.randomUUID();
    stagedKey = key;
    const {lyrics: _lyrics, artworkUrl, ...fields} = track;
    const lean = {...fields, source: 'ytmusic' as const, artworkUrl: artworkUrl?.startsWith('https:') ? artworkUrl.slice(0, 512) : undefined};
    publish({action: 'prepare', room: view!.room!.id, key, track: lean, position});
    return key;
  },
  pause(track: NonNullable<TogetherView['room']>['track'], position: number) {
    const key = crypto.randomUUID();
    publish({action: 'pause', room: view!.room!.id, key, track: track ? {
      id: track.id, title: track.title, artist: track.artist, album: track.album, source: track.source,
      duration: track.duration, cloudKey: track.cloudKey,
      artworkUrl: track.artworkUrl?.startsWith('https:') ? track.artworkUrl.slice(0, 512) : undefined,
    } : null, position});
  },
  async start(key: string, signal: AbortSignal) {
    while (true) {
      signal.throwIfAborted();
      const room = view?.room;
      if (!room || (room.key !== key && stagedKey !== key)) throw new DOMException('Playback changed', 'AbortError');
      if (room.key !== key) { await delay(80); continue; }
      try {
        await send({action: 'ready', room: room.id, key}, {valid: () => !signal.aborted});
        break;
      } catch (error) {
        if (signal.aborted || error instanceof TogetherRequestError && error.status < 500) throw error;
        await delay(450);
      }
    }
    while (true) {
      signal.throwIfAborted();
      const current = view?.room;
      if (!current || current.key !== key || current.phase === 'paused') throw new DOMException('Playback changed', 'AbortError');
      if (current.phase === 'playing') {
        const wait = current.startsAt - serverTime();
        if (wait <= 0) return;
        await delay(Math.min(100, wait));
      } else await delay(100);
    }
  },
};

function apply(next: TogetherView, action: TogetherAction) {
  const previous = view;
  const room = next.room;
  const entering = !!room && room.id !== previous?.room?.id;
  view = next;
  if (entering) {
    replaceQueue = room.leader !== next.self;
    playerEngine.setTogether(hooks);
  }
  if (!room && previous?.room) {
    playerEngine.pauseTogether();
    playerEngine.setTogether(null);
    if (action.action !== 'leave') notify('The listening session ended.');
    activeKey = stagedKey = '';
  }
  if (room && (!pendingTransport || action.action === 'prepare' || action.action === 'pause')) {
    const lead = room.leader === next.self;
    if (room.phase !== 'paused' && room.track && activeKey !== room.key) {
      activeKey = room.key;
      waitingSince = 0;
      if (stagedKey !== room.key) {
        const elapsed = room.phase === 'playing' ? Math.max(0, serverTime() - room.startsAt) / 1000 : 0;
        const limit = room.track.duration ? Math.max(0, room.track.duration - .2) : Infinity;
        playerEngine.prepareTogether(room.track, Math.min(limit, room.position + elapsed), room.key, replaceQueue && !lead);
      }
      replaceQueue = false;
    } else if (room.phase === 'paused' && activeKey !== room.key) {
      activeKey = room.key;
      if (!lead) playerEngine.pauseTogether(room.track ?? undefined, room.position);
    }
    if (lead && previous?.room?.leader !== next.self && room.track && room.handoff) {
      playerEngine.setQueue([room.track, ...room.handoff], room.track);
    }
  }
  if (!previous || next.invitations.length > previous.invitations.length) {
    if (next.invitations.length) notify(next.invitations[0].from.name + ' invited you to listen together.');
  }
  const {serverNow: _now, ...data} = next;
  if (!previous) emit();
  else {
    const {serverNow: _previousNow, ...old} = previous;
    if (JSON.stringify(data) !== JSON.stringify(old)) emit();
  }
}

class TogetherRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

function send(action: TogetherAction, options?: {valid?: () => boolean}): Promise<TogetherView> {
  const account = uid;
  const request = sending.catch(() => {}).then(async () => {
    if (!account || account !== uid || account !== accountSnapshot().profile?.uid) throw new Error('Sign in to listen together.');
    if (options?.valid && !options.valid()) throw new DOMException('Playback changed', 'AbortError');
    const start = Date.now();
    const response = await fetch('/api/listen-together', {method: 'POST', cache: 'no-store',
      headers: {'Content-Type': 'application/json'}, body: JSON.stringify({...action, device: getPlaybackDeviceId()}),
      priority: 'high', signal: AbortSignal.timeout(view?.room ? 3200 : 4500)});
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw new TogetherRequestError(payload?.error || 'Couldn’t connect to Listen Together.', response.status);
    }
    const next: TogetherView = await response.json();
    if (account !== uid || account !== accountSnapshot().profile?.uid || typeof next.self !== 'string') throw new Error('Listening session unavailable.');
    const now = Date.now();
    const rtt = now - start;
    clockSamples = [...clockSamples.slice(-11), {rtt, offset: next.serverNow - (start + now) / 2}];
    const best = [...clockSamples].sort((a,b) => a.rtt - b.rtt).slice(0, 3);
    clockOffset = best.reduce((sum, sample) => sum + sample.offset, 0) / best.length;
    lastContact = now;
    if (!options?.valid || options.valid()) apply(next, action);
    return next;
  });
  sending = request;
  return request;
}

function publish(action: TogetherAction) {
  const version = ++transportVersion;
  const valid = () => version === transportVersion;
  pendingTransport++;
  void (async () => {
    while (valid()) {
      try { await send(action, {valid}); return; }
      catch (error) {
        if (!valid()) return;
        if (error instanceof TogetherRequestError && error.status < 500 && error.status !== 429) {
          playerEngine.pauseTogether();
          stagedKey = activeKey = '';
          notify(error.message, true);
          return;
        }
        await delay(500);
      }
    }
  })().finally(() => { pendingTransport--; });
}

export async function listenTogetherAction(action: TogetherAction) {
  if (action.action === 'invite' || action.action === 'accept') {
    const state = playerEngine.getState();
    const wasMoving = state.isPlaying || state.isLoading;
    const hadRoom = !!view?.room;
    playerEngine.primeTogether();
    if (!hadRoom && !await authorizeSharedPlayback()) throw new Error('Move playback to this device first.');
    const next = await send(action);
    if (!hadRoom && action.action === 'invite' && next.room?.leader === next.self && state.currentTrack?.source === 'ytmusic') {
      if (wasMoving) {
        playerEngine.pauseTogether();
        void playerEngine.play();
      } else hooks.pause(state.currentTrack, state.currentTime);
    }
    return;
  }
  if (action.action === 'lead') {
    const queue = playerEngine.getQueue().slice(playerEngine.getQueueIndex() + 1, playerEngine.getQueueIndex() + 31)
      .map(({track}) => ({id:track.id, title:track.title, artist:track.artist, album:track.album, source:track.source,
        duration:track.duration, cloudKey:track.cloudKey}));
    await send({...action, queue});
  } else await send(action);
}

export function retryTogether() {
  const room = view?.room;
  if (!room?.track || room.phase !== 'buffering') return;
  playerEngine.primeTogether();
  playerEngine.prepareTogether(room.track, room.position, room.key);
}

function correctPlayback() {
  const room = view?.room;
  if (!room || room.phase !== 'playing' || !room.track || pendingTransport) { waitingSince = 0; return; }
  const now = serverTime();
  if (now < room.startsAt + 1400) return;
  const state = playerEngine.getState();
  const position = room.position + (now - room.startsAt) / 1000;
  if (!playerEngine.togetherNeedsBuffer()) {
    waitingSince = 0;
    playerEngine.correctTogetherPosition(position);
    return;
  }
  if (!waitingSince) waitingSince = now;
  if ((state.error || now - waitingSince > 1750) && recoveredKey !== room.key &&
      (!room.track.duration || position < room.track.duration - 1)) {
    recoveredKey = room.key;
    void send({action: 'stall', room: room.id, key: room.key, position: playerEngine.togetherPosition()}).catch(() => {
      recoveredKey = '';
    });
  }
}

export function initializeListenTogether() {
  // Track-id based protocol: audio resolves/plays on each device, so this
  // works against the PC server from the local-only app once connected.
  // Polling itself keys off the signed-in account, so starting early is safe.
  if (started || isThemeStudioPreview) return;
  started = true;
  window.addEventListener('pagehide', () => { presenceEnabled = false; });
  window.addEventListener('pageshow', () => { presenceEnabled = true; });
  async function poll() {
    const account = accountSnapshot();
    const nextUid = account.authenticated && hasAccountAccess() ? account.profile?.uid || '' : '';
    if (nextUid !== uid) { clear(); uid = nextUid; }
    if (uid && presenceEnabled && (view?.room || isServerOnline())) {
      try {
        await send({action: 'poll'});
        correctPlayback();
      } catch (error) {
        if (error instanceof TogetherRequestError && [401, 403].includes(error.status)) clear();
        else if (view?.room && Date.now() - lastContact > 6000) {
          // Keep membership during a network interruption. Rejoin the same playback clock on recovery.
          if (activeKey) {
            playerEngine.pauseTogether();
            activeKey = stagedKey = '';
          }
        }
      }
    }
    setTimeout(poll, view?.room ? 540 : uid ? (document.hidden ? 12500 : 4500) : 1600);
  }
  void poll();
}
