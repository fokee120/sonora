import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { LOCAL_ONLY } from './localOnly.js';

/**
 * Native audio plugin contract (PORTABILITY.md §7) + HTMLAudioElement facade.
 *
 * Stage 3 builds the Swift side (dual AVPlayer, Now Playing / remote
 * commands, interruptions, crossfade ramps, EQ tap, URLSession downloads)
 * as a Capacitor plugin named "SonoraAudio" implementing SonoraAudioPlugin
 * below. Until that plugin is present in the app binary,
 * isNativePlayerAvailable() is false and playback falls back to the
 * WKWebView <audio> element with resolved googlevideo URLs — playable,
 * but without native background/lock-screen behavior.
 *
 * The facade presents the subset of HTMLAudioElement semantics
 * PlayerEngine actually uses, so queue/crossfade/EQ state logic in TS is
 * untouched. Plugin events are translated to media-element events
 * (play/playing/pause/waiting/timeupdate/seeking/seeked/loadedmetadata/
 * canplay/ended/error/progress).
 */

export interface NativeLoadOptions {
  /** Remote URL (googlevideo / podcast enclosure). */
  url?: string;
  /** Absolute filesystem path in the app sandbox (downloaded .m4a). */
  path?: string;
  autoplay?: boolean;
  startAt?: number;
}

export interface NativeNowPlaying {
  title: string;
  artist: string;
  album?: string;
  artworkUrl?: string;
  artworkPath?: string;
  duration?: number;
}

export interface NativeTimeUpdate {
  currentTime: number;
  duration: number;
  /** Seconds buffered ahead of currentTime (end of buffered range). */
  buffered: number;
}

export interface NativeStateChange {
  state: 'playing' | 'paused' | 'buffering' | 'ended' | 'error';
  currentTime?: number;
  duration?: number;
  buffered?: number;
  /** HTTP status when the stream failed (403/410 => re-resolve policy). */
  httpStatus?: number;
  message?: string;
}

export interface NativeRemoteCommand {
  command: 'play' | 'pause' | 'next' | 'previous' | 'seek';
  position?: number;
}

export interface NativeDownloadProgress {
  id: string;
  bytesDownloaded: number;
  totalBytes: number;
  progress: number;
}

export interface SonoraAudioPlugin {
  load(options: NativeLoadOptions): Promise<void>;
  preloadNext(options: NativeLoadOptions): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  seekTo(options: { seconds: number }): Promise<void>;
  setVolume(options: { volume: number }): Promise<void>;
  setRate(options: { rate: number }): Promise<void>;
  crossfadeTo(options: NativeLoadOptions & { seconds: number }): Promise<void>;
  setEq(options: { enabled: boolean; gains: number[]; preamp: number }): Promise<void>;
  setNowPlaying(options: NativeNowPlaying): Promise<void>;
  /** URLSession download to a sandbox path; progress via downloadProgress. */
  download(options: { url: string; path: string; id: string }): Promise<{ path: string; bytes: number }>;
  cancelDownload(options: { id: string }): Promise<void>;
  probe(options: { path: string }): Promise<{ duration: number }>;
  addListener(event: 'timeUpdate', listener: (event: NativeTimeUpdate) => void): Promise<PluginListenerHandle>;
  addListener(event: 'stateChange', listener: (event: NativeStateChange) => void): Promise<PluginListenerHandle>;
  addListener(event: 'remoteCommand', listener: (event: NativeRemoteCommand) => void): Promise<PluginListenerHandle>;
  addListener(event: 'interruption', listener: (event: { began: boolean; shouldResume?: boolean }) => void): Promise<PluginListenerHandle>;
  addListener(event: 'routeChange', listener: (event: { reason: string }) => void): Promise<PluginListenerHandle>;
  addListener(event: 'downloadProgress', listener: (event: NativeDownloadProgress) => void): Promise<PluginListenerHandle>;
}

export const SonoraAudio = registerPlugin<SonoraAudioPlugin>('SonoraAudio');

/** True only in the local-only native app with the Stage 3 plugin linked. */
export function isNativePlayerAvailable(): boolean {
  return LOCAL_ONLY && Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('SonoraAudio');
}

type RemoteCommandHandler = (command: NativeRemoteCommand) => void;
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
    try {
      await SonoraAudio.load(isFile
        ? { path: url.replace(/^capacitor:\/\/localhost\/_capacitor_file_/, '').replace(/^file:\/\//, ''), autoplay: false }
        : { url, autoplay: false });
      if (generation !== this.loadGeneration) return;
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
          this.readyState = Math.min(this.readyState, 2);
          this.dispatchEvent(new Event('waiting'));
          break;
        case 'ended':
          this.ended = true;
          this.paused = true;
          if (Number.isFinite(this.duration)) this.positionBase = this.duration;
          this.dispatchEvent(new Event('ended'));
          break;
        case 'error':
          this.fail(new Error(event.message || 'Native playback failed'), event.httpStatus);
          break;
      }
    }).catch(() => {});
    void SonoraAudio.addListener('interruption', (event) => {
      if (!mine() || !event.began) return;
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
    return new Proxy(facade, {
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
