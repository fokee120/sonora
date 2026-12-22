import { Capacitor } from '@capacitor/core';
import { SonoraAudio, type RemoteCommandEvent } from 'sonora-audio';
import { LOCAL_ONLY } from './localOnly.js';

/**
 * HTMLAudioElement facade over the SonoraAudio native plugin
 * (plugins/sonora-audio — its src/definitions.ts is the API source of
 * truth; this file only adapts it to the media-element semantics
 * PlayerEngine uses). Queue/shuffle/repeat and stream-URL resolution stay
 * in TS; the plugin owns the dual AVPlayers, crossfade ramps, EQ tap,
 * audio session, Now Playing / remote commands, interruptions and
 * URLSession downloads.
 *
 * Contract notes reconciled at integration (Stage 3 definitions win):
 * - load/play/pause/seekTo resolve with PlayerState (ignored here;
 *   stateChange/timeUpdate events drive the facade).
 * - Playback failure arrives as a dedicated `error` event (httpStatus /
 *   needsReresolve / currentTime), `ended`/`buffering` likewise; the
 *   matching stateChange states are not re-dispatched, to avoid firing
 *   PlayerEngine's error/ended handlers twice for one failure.
 * - Remote play/pause/seek/skip are already acted on natively
 *   (`handled: true`); PlayerEngine syncs its state from the event
 *   instead of re-executing. Next/previous arrive `handled: false`
 *   (no native queue is set) and JS resolves + loads the adjacent track.
 * - Downloads resolve when the task starts; completion/failure are
 *   `downloadComplete`/`downloadError` events (see tryNativeDownload).
 */

export { SonoraAudio };
export type { RemoteCommandEvent };
/** Back-compat alias for the plugin's remote-command event. */
export type NativeRemoteCommand = RemoteCommandEvent;

/**
 * Metadata for the next native load, keyed by stream URL. PlayerEngine
 * assigns `audio.src = url` like a media element, which has no channel
 * for the track id / contentLength / mimeType the plugin wants; it
 * primes them here first and `beginLoad` consumes them. Entries are
 * single-use and capped so a skipped prime cannot leak.
 */
export interface NativeSourceMeta {
  id?: string;
  title?: string;
  artist?: string;
  album?: string;
  duration?: number;
  contentLength?: number;
  mimeType?: string;
}

const primedSourceMeta = new Map<string, NativeSourceMeta>();

export function primeNativeSource(url: string, meta: NativeSourceMeta): void {
  primedSourceMeta.set(url, meta);
  while (primedSourceMeta.size > 8) {
    primedSourceMeta.delete(primedSourceMeta.keys().next().value!);
  }
}

/** True only in the local-only native app with the Stage 3 plugin linked. */
export function isNativePlayerAvailable(): boolean {
  return LOCAL_ONLY && Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('SonoraAudio');
}

type RemoteCommandHandler = (command: RemoteCommandEvent) => void;
let remoteCommandHandler: RemoteCommandHandler | null = null;
let remoteListenerStarted = false;

/** PlayerEngine registers queue-level handling for lock-screen commands. */
export function setNativeRemoteCommandHandler(handler: RemoteCommandHandler): void {
  remoteCommandHandler = handler;
  if (remoteListenerStarted || !isNativePlayerAvailable()) return;
  remoteListenerStarted = true;
  void SonoraAudio.addListener('remoteCommand', (event) => remoteCommandHandler?.(event)).catch(() => {
    remoteListenerStarted = false;
  });
}

function fakeTimeRanges(end: number): TimeRanges {
  const length = end > 0 ? 1 : 0;
  return {
    length,
    start: (index: number) => { if (index !== 0 || !length) throw new DOMException('IndexSizeError'); return 0; },
    end: (index: number) => { if (index !== 0 || !length) throw new DOMException('IndexSizeError'); return end; },
  } as TimeRanges;
}

/**
 * HTMLAudioElement-shaped facade over the native plugin. Cast to
 * HTMLAudioElement at the PlayerEngine seam; only the members
 * PlayerEngine/equalizer touch are implemented.
 */
export class NativeAudioFacade extends EventTarget {
  private static active: NativeAudioFacade | null = null;
  private listenersStarted = false;
  private metadataFired = false;
  private positionBase = 0;
  private positionAt = 0;
  private bufferedEnd = 0;
  private loadGeneration = 0;

  src = '';
  currentSrc = '';
  preload = 'auto';
  volume = 1;
  muted = false;
  playbackRate = 1;
  paused = true;
  ended = false;
  seeking = false;
  readyState = 0;
  networkState = 0;
  duration = NaN;
  error: { code: number; message: string; httpStatus?: number } | null = null;
  dataset: Record<string, string> = {};
  hidden = false;
  isConnected = false;

  constructor() {
    super();
    NativeAudioFacade.active = this;
    this.startListeners();
  }

  get buffered(): TimeRanges { return fakeTimeRanges(this.bufferedEnd); }
  get seekable(): TimeRanges { return fakeTimeRanges(Number.isFinite(this.duration) ? this.duration : 0); }

  get currentTime(): number {
    if (this.paused || this.ended) return this.positionBase;
    return this.positionBase + ((performance.now() - this.positionAt) / 1000) * (this.playbackRate || 1);
  }

  set currentTime(seconds: number) {
    const target = Math.max(0, seconds || 0);
    this.seeking = true;
    this.positionBase = target;
    this.positionAt = performance.now();
    this.dispatchEvent(new Event('seeking'));
    void SonoraAudio.seekTo({ seconds: target })
      .then(() => {
        this.seeking = false;
        this.dispatchEvent(new Event('seeked'));
      })
      .catch(() => { this.seeking = false; });
  }

  setAttribute(_name: string, _value: string): void { /* playsinline etc. are native no-ops */ }
  removeAttribute(name: string): void {
    if (name === 'src') {
      this.src = '';
      this.currentSrc = '';
      this.loadGeneration++;
      void SonoraAudio.pause().catch(() => {});
    }
  }
  remove(): void { /* not in the DOM */ }

  load(): void {
    // PlayerEngine calls load() after clearing src to reset the element.
    if (!this.src) {
      this.readyState = 0;
      this.ended = false;
      this.error = null;
      this.duration = NaN;
      this.positionBase = 0;
      this.bufferedEnd = 0;
      this.metadataFired = false;
      return;
    }
    void this.beginLoad(this.src);
  }

  /** Assigning src starts the native load (mirrors media element behavior). */
  setSource(url: string): void {
    this.src = url;
    this.currentSrc = url;
    void this.beginLoad(url);
  }

  private async beginLoad(url: string): Promise<void> {
    const generation = ++this.loadGeneration;
    NativeAudioFacade.active = this;
    this.paused = true;
    this.ended = false;
    this.error = null;
    this.readyState = 0;
    this.networkState = 2;
    this.duration = NaN;
    this.positionBase = 0;
    this.positionAt = performance.now();
    this.bufferedEnd = 0;
    this.metadataFired = false;
    this.dispatchEvent(new Event('loadstart'));
    // Sandbox files arrive as capacitor:// file URLs or plain paths;
    // hand the plugin a path for those, a URL for remote streams.
    const isFile = url.startsWith('capacitor://') || url.startsWith('file://') || url.startsWith('/');
    const meta = primedSourceMeta.get(url);
    primedSourceMeta.delete(url);
    try {
      const state = await SonoraAudio.load(isFile
        ? { path: url.replace(/^capacitor:\/\/localhost\/_capacitor_file_/, '').replace(/^file:\/\//, ''), autoplay: false }
        : { url, autoplay: false, ...meta });
      if (generation !== this.loadGeneration) return;
      this.applyTime(state.currentTime, state.duration, state.buffered);
      this.networkState = 1;
    } catch (error) {
      if (generation !== this.loadGeneration) return;
      this.fail(error);
    }
  }

  async play(): Promise<void> {
    NativeAudioFacade.active = this;
    this.ended = false;
    await SonoraAudio.play();
    if (this.paused) {
      this.paused = false;
      this.positionAt = performance.now();
      this.dispatchEvent(new Event('play'));
      this.dispatchEvent(new Event('playing'));
    }
  }

  pause(): void {
    if (!this.paused) {
      this.positionBase = this.currentTime;
      this.paused = true;
    }
    void SonoraAudio.pause().catch(() => {});
    this.dispatchEvent(new Event('pause'));
  }

  private fail(error: unknown, httpStatus?: number): void {
    this.error = {
      code: httpStatus === 403 || httpStatus === 410 ? 2 : 4,
      message: error instanceof Error ? error.message : String(error ?? 'Native playback failed'),
      httpStatus,
    };
    this.paused = true;
    this.networkState = 3;
    this.dispatchEvent(new Event('error'));
  }

  private applyTime(currentTime?: number, duration?: number, buffered?: number): void {
    if (typeof currentTime === 'number' && Number.isFinite(currentTime)) {
      this.positionBase = currentTime;
      this.positionAt = performance.now();
    }
    if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
      const changed = this.duration !== duration;
      this.duration = duration;
      if (changed) this.dispatchEvent(new Event('durationchange'));
      if (!this.metadataFired) {
        this.metadataFired = true;
        this.readyState = Math.max(this.readyState, 1);
        this.dispatchEvent(new Event('loadedmetadata'));
        this.readyState = Math.max(this.readyState, 3);
        this.dispatchEvent(new Event('canplay'));
      }
    }
    if (typeof buffered === 'number' && Number.isFinite(buffered)) {
      this.bufferedEnd = buffered;
      this.dispatchEvent(new Event('progress'));
    }
  }

  private startListeners(): void {
    if (this.listenersStarted || !isNativePlayerAvailable()) return;
    this.listenersStarted = true;
    const mine = () => NativeAudioFacade.active === this;
    void SonoraAudio.addListener('timeUpdate', (event) => {
      if (!mine()) return;
      this.applyTime(event.currentTime, event.duration, event.buffered);
      this.dispatchEvent(new Event('timeupdate'));
    }).catch(() => {});
    void SonoraAudio.addListener('stateChange', (event) => {
      if (!mine()) return;
      this.applyTime(event.currentTime, event.duration, event.buffered);
      switch (event.state) {
        case 'playing':
          if (this.paused) {
            this.paused = false;
            this.positionAt = performance.now();
            this.dispatchEvent(new Event('play'));
          }
          this.readyState = 4;
          this.dispatchEvent(new Event('playing'));
          break;
        case 'paused':
          if (!this.paused) {
            this.positionBase = this.currentTime;
            this.paused = true;
          }
          this.dispatchEvent(new Event('pause'));
          break;
        case 'buffering':
        case 'loading':
          this.readyState = Math.min(this.readyState, 2);
          this.dispatchEvent(new Event('waiting'));
          break;
        case 'idle':
        case 'ended':
        case 'error':
          // Dedicated `ended`/`error` listeners below dispatch these;
          // stateChange repeats them and must not double-fire.
          break;
      }
    }).catch(() => {});
    void SonoraAudio.addListener('ended', () => {
      if (!mine() || this.ended) return;
      this.ended = true;
      this.paused = true;
      if (Number.isFinite(this.duration)) this.positionBase = this.duration;
      this.dispatchEvent(new Event('ended'));
    }).catch(() => {});
    void SonoraAudio.addListener('error', (event) => {
      if (!mine()) return;
      this.fail(new Error(event.message || 'Native playback failed'), event.httpStatus);
    }).catch(() => {});
    void SonoraAudio.addListener('routeChange', (event) => {
      if (!mine() || !event.paused) return;
      // Headphones unplugged: plugin already paused; mirror it.
      if (!this.paused) {
        this.positionBase = this.currentTime;
        this.paused = true;
        this.dispatchEvent(new Event('pause'));
      }
    }).catch(() => {});
    void SonoraAudio.addListener('interruption', (event) => {
      if (!mine() || event.phase !== 'began') return;
      // The plugin pauses for interruptions; surface it like a native pause.
      if (!this.paused) {
        this.positionBase = this.currentTime;
        this.paused = true;
        this.dispatchEvent(new Event('pause'));
      }
    }).catch(() => {});
  }
}

/**
 * Create the playback element for PlayerEngine: native facade when the
 * Stage 3 plugin is present, otherwise a real <audio> element (web and
 * plugin-less native builds play resolved URLs directly).
 */
export function createAudioElement(): HTMLAudioElement {
  if (isNativePlayerAvailable()) {
    const facade = new NativeAudioFacade();
    // src assignment must trigger the native load like a media element.
    // The get trap is load-bearing: without it, methods retrieved through
    // the proxy run with `this` = proxy, and WebKit's EventTarget brand
    // check throws "Can only call EventTarget.addEventListener on
    // instances of EventTarget" (v1.0.1 boot crash in PlayerEngine's
    // setupAudioListeners). Bind every function to the facade and
    // evaluate getters against it; cache binds for stable identity.
    const bound = new Map<string | symbol, Function>();
    return new Proxy(facade, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== 'function') return value;
        let fn = bound.get(property);
        if (!fn) {
          fn = value.bind(target);
          bound.set(property, fn);
        }
        return fn;
      },
      set(target, property, value) {
        if (property === 'src' && typeof value === 'string') {
          if (value) target.setSource(value);
          else target.removeAttribute('src');
          return true;
        }
        if (property === 'volume' && typeof value === 'number') {
          target.volume = value;
          void SonoraAudio.setVolume({ volume: target.muted ? 0 : value }).catch(() => {});
          return true;
        }
        if (property === 'muted' && typeof value === 'boolean') {
          target.muted = value;
          void SonoraAudio.setVolume({ volume: value ? 0 : target.volume }).catch(() => {});
          return true;
        }
        if (property === 'playbackRate' && typeof value === 'number') {
          target.playbackRate = value;
          void SonoraAudio.setRate({ rate: value }).catch(() => {});
          return true;
        }
        return Reflect.set(target, property, value);
      },
    }) as unknown as HTMLAudioElement;
  }
  return new Audio();
}
