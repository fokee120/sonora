import { cacheArtwork, highQualityArtwork } from '../artwork.js';
import type { Track } from '../../types/index.js';
import type { PlaybackCommand, SharedSnapshot } from './sharedPlaybackTypes.js';
import { remoteSilence } from './remoteSilence.js';

const media = () => 'mediaSession' in navigator ? navigator.mediaSession : null;
let audio: HTMLAudioElement | null = null;
let url: string | null = null;
let sourceDuration = 0;
let artworkKey = '';
let automaticAttempted = false;
let starting = false;
let latest: { snapshot: SharedSnapshot; position: number; receivedAt: number } | undefined;

export function remoteMediaSessionActive() { return !!audio; }

function projectedPosition() {
  if (!latest) return 0;
  const { snapshot, position, receivedAt } = latest;
  return position + (snapshot.playing && !snapshot.loading ? (performance.now() - receivedAt) / 1000 : 0);
}

function alignNativeClock(element: HTMLAudioElement, force = false) {
  if (audio !== element || !latest || (!force && element.seeking)) return;
  const duration = latest.snapshot.duration || latest.snapshot.track?.duration;
  const limit = Math.min(sourceDuration - .05, duration && duration > 0 ? duration : Infinity);
  const position = Math.min(Math.max(0, projectedPosition()), Math.max(0, limit));
  // WebKit can expose the media element's own clock in Now Playing, so the
  // element and Media Session both need to describe the same time.
  if (force || Math.abs(element.currentTime - position) > 1.0) {
    try { element.currentTime = position; } catch { /* Align again on loadedmetadata. */ }
  }
}

function startAudio(element: HTMLAudioElement, sourceChanged = false) {
  if ((!element.paused && !sourceChanged) || starting) return;
  const audioSession = (navigator as Navigator & { audioSession?: { state: string } }).audioSession;
  if (audioSession?.state === 'interrupted') return;
  const source = element.src;
  starting = true;
  automaticAttempted = true;
  void element.play().catch(() => { /* A trusted tap can retry if iOS blocks autoplay. */ }).finally(() => {
    if (audio === element && element.src === source) starting = false;
  });
}

function publishPosition(session: MediaSession) {
  if (!latest?.snapshot.track) return;
  const { snapshot } = latest;
  try {
    const state = snapshot.playing ? 'playing' : 'paused';
    if (session.playbackState !== state) session.playbackState = state;
    const duration = snapshot.duration || snapshot.track?.duration;
    if (duration && Number.isFinite(duration)) {
      session.setPositionState({ duration, position: Math.min(duration, Math.max(0, projectedPosition())), playbackRate: 1 });
    }
  } catch { /* OS metadata is optional and never blocks a remote command. */ }
}

function publishArtwork(session: MediaSession, track: Track) {
  const key = JSON.stringify([track.id, track.artworkUrl, track.title, track.artist]);
  if (artworkKey === key) return;
  artworkKey = key;
  const element = audio;
  const apply = (artwork: MediaImage) => {
    if (audio !== element || artworkKey !== key) return;
    try { session.metadata = new MediaMetadata({ title: track.title, artist: track.artist, album: track.album, artwork: [artwork] }); }
    catch { /* The in-app player still owns the song information. */ }
  };
  try {
    const src = new URL(track.artworkUrl ? highQualityArtwork(track.artworkUrl) : '/pwa-512x512.png', location.href).href;
    apply({ src, sizes: 'any' });
  } catch {
    apply({ src: new URL('/pwa-512x512.png', location.href).href, sizes: '512x512', type: 'image/png' });
  }
  void (async () => {
    const blob = await cacheArtwork(track);
    if (!blob || audio !== element || artworkKey !== key) return;
    const source = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    if (audio !== element || artworkKey !== key) return;
    const image = new Image();
    image.src = source;
    await image.decode();
    apply({ src: source, sizes: image.naturalWidth + 'x' + image.naturalHeight, type: blob.type });
  })().catch(() => { /* Retain the original high-resolution URL if embedding fails. */ });
}

export function activateRemoteMediaSession(
  snapshot: SharedSnapshot, position: number, send: (command: PlaybackCommand) => void, userGesture: boolean,
) {
  const session = media();
  if (!session || !snapshot.track) return;
  if (!audio) {
    const element = new Audio();
    audio = element;
    element.loop = true;
    element.addEventListener('loadedmetadata', () => alignNativeClock(element, true));
    element.addEventListener('playing', () => {
      if (audio !== element) return;
      alignNativeClock(element);
      publishPosition(session);
    });
    const actions: [MediaSessionAction, MediaSessionActionHandler | null][] = [
      ['play', () => send({ action: 'play' })], ['pause', () => send({ action: 'pause' })],
      ['nexttrack', () => send({ action: 'next' })], ['previoustrack', () => send({ action: 'previous' })],
      ['seekto', details => { if (details.seekTime !== undefined) send({ action: 'seek', position: details.seekTime }); }],
      ['seekbackward', null], ['seekforward', null],
    ];
    for (const [name, handler] of actions) {
      try { session.setActionHandler(name, handler); } catch { /* Optional transport action. */ }
    }
  }
  updateRemoteMediaSession(snapshot, position);
  if (userGesture || !automaticAttempted) startAudio(audio);
}

export function updateRemoteMediaSession(snapshot: SharedSnapshot, position: number) {
  const session = media();
  if (!audio || !session || !snapshot.track) return;
  const previous = latest?.snapshot;
  latest = { snapshot, position, receivedAt: performance.now() };
  const duration = snapshot.duration || snapshot.track.duration;
  // Leave a small tail for a late end-of-track update from the output device.
  const nativeDuration = Number.isFinite(duration) && duration > 0
    ? Math.ceil(duration) + 1
    : sourceDuration > position + 60 ? sourceDuration : Math.ceil(position + 600);
  const changedSource = nativeDuration !== sourceDuration;
  const wasRunning = !audio.paused;
  if (changedSource) {
    const oldUrl = url;
    url = URL.createObjectURL(remoteSilence(nativeDuration));
    sourceDuration = nativeDuration;
    starting = false;
    audio.src = url;
    if (oldUrl) URL.revokeObjectURL(oldUrl);
  }
  alignNativeClock(audio, changedSource || previous?.track?.id !== snapshot.track.id ||
    previous?.positionRevision !== snapshot.positionRevision);
  publishArtwork(session, snapshot.track);
  publishPosition(session);
  if (changedSource && wasRunning) startAudio(audio, true);
}

export function closeRemoteMediaSession() {
  if (!audio) return false;
  const element = audio;
  audio = null;
  element.pause();
  element.removeAttribute('src');
  element.load();
  if (url) URL.revokeObjectURL(url);
  url = null;
  sourceDuration = 0;
  artworkKey = '';
  latest = undefined;
  starting = false;
  automaticAttempted = false;
  try {
    const session = media();
    if (session) {
      session.metadata = null;
      session.playbackState = 'none';
      session.setPositionState();
    }
  } catch { /* The next local track can still take over. */ }
  return true;
}
