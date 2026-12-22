import type { PluginListenerHandle } from '@capacitor/core';

/**
 * SonoraAudio — native AVPlayer plugin (Capacitor 8.7, iOS 16+).
 *
 * Ownership split (per audit PORTABILITY.md §7): the queue, shuffle/repeat,
 * recommendations and stream-URL resolution (`resolveUrl`) stay in JS/TS.
 * This plugin owns only playback mechanics: two AVPlayers (main + crossfade
 * incoming), the EQ processing tap, the audio session, Now Playing / remote
 * commands, and URLSession downloads. Track URLs are supplied by JS on every
 * load — the plugin never resolves, caches or persists a stream URL.
 *
 * An optional native queue (`setQueue`) exists for lock-screen next/previous
 * and native auto-crossfade when JS may be suspended in the background, but
 * it only ever plays sources JS already resolved; with expiring googlevideo
 * URLs the recommended mode is single-track `load`/`crossfadeTo` driven by
 * JS, where `next()`/`previous()` simply emit a `remoteCommand` event.
 */

/** A playable source. Exactly one of `url` / `path` must be set. */
export interface AudioSource {
  /** Remote URL (e.g. resolved googlevideo itag-140 fMP4) or `file://` URL. */
  url?: string;
  /**
   * Local file path: absolute sandbox path, or a path relative to the app
   * Documents directory (e.g. `downloads/ytm_abc.m4a`). This is the raw
   * filesystem path, NOT a `Capacitor.convertFileSrc()` URL.
   */
  path?: string;
  /** Opaque JS-side track id, echoed back in every event for this item. */
  id?: string;
  /** Optional Now Playing metadata; same fields as `setNowPlaying`. */
  title?: string;
  artist?: string;
  album?: string;
  artworkUrl?: string;
  artworkPath?: string;
  /** Known duration in seconds (hint until AVPlayer reports the real one). */
  duration?: number;
  /**
   * Exact total size in bytes of the remote stream, when known (the
   * resolver's contentLength for googlevideo itag 140). Lets the native
   * bounded-range resource loader answer AVPlayer's content-information
   * request immediately instead of learning the length from the first
   * upstream response. Omit for local files / unknown-length streams.
   */
  contentLength?: number;
  /**
   * Container MIME type of the remote stream (e.g. `audio/mp4`), used as
   * the resource loader's content type. Defaults to `audio/mp4`.
   */
  mimeType?: string;
}

export interface LoadOptions extends AudioSource {
  autoplay?: boolean;
  /** Start position in seconds (seek applied once the item is ready). */
  startAt?: number;
}

export interface CrossfadeOptions extends AudioSource {
  /**
   * Ramp duration in seconds. Omit to use the configured crossfade duration;
   * `0` (or crossfade disabled in `configure`) means a hard switch.
   * Clamped to 0–12, matching Sonora's preference range (1–12, default 5).
   */
  seconds?: number;
  startAt?: number;
}

export interface ConfigureOptions {
  /** Master switch for crossfade ramps. Default false (Sonora default). */
  crossfadeEnabled?: boolean;
  /** Default crossfade duration, seconds, clamped 1–12. Default 5. */
  crossfadeSeconds?: number;
  /** `timeUpdate` throttle in ms, clamped 250–5000. Default 500. */
  timeUpdateIntervalMs?: number;
  /**
   * Serve remote streams through the bounded-range resource loader:
   * AVPlayer's open-ended range requests are answered by fetching
   * googlevideo in bounded chunks, which it serves at full speed
   * instead of pacing open-ended requests to ~2x realtime. Default
   * true. Set false to hand AVPlayer the raw URL (escape hatch). A
   * loader failure before the item is ready automatically retries once
   * with the raw URL, so this never makes a playable track unplayable.
   */
  boundedRangeStreaming?: boolean;
}

export interface EqSettings {
  enabled: boolean;
  /**
   * Per-band gain in dB, exactly 7 values, clamped −12…+12.
   * Bands (Sonora `equalizer.ts`, unchanged): 60 Hz lowshelf, 150 Hz,
   * 400 Hz, 1 kHz, 2.5 kHz, 6 kHz peaking (Q 1.1), 12 kHz highshelf.
   * Presets: Flat [0,0,0,0,0,0,0], Bass boost [6,4,1,0,0,0,0],
   * Vocals [−2,−2,0,3,4,1,0], Bright [−2,−1,0,0,1,3,5].
   */
  gains: number[];
  /** Preamp in dB, clamped −12…0. Applied as `preamp − max(0, maxGain)`. */
  preamp: number;
}

export interface NowPlayingOptions {
  title?: string;
  artist?: string;
  album?: string;
  artworkUrl?: string;
  artworkPath?: string;
  duration?: number;
}

export interface DownloadOptions {
  /** Caller-chosen id; echoed in progress/complete/error events. */
  id: string;
  /** Resolved remote URL (JS resolves; googlevideo URLs expire ~6 h). */
  url: string;
  /**
   * Destination: absolute sandbox path or Documents-relative path,
   * e.g. `downloads/ytm_abc.m4a`. Parent directories are created.
   */
  path: string;
  /** Extra request headers (e.g. User-Agent), if the resolver needs them. */
  headers?: Record<string, string>;
  /**
   * Use a background URLSession (survives app suspension; requires the
   * AppDelegate forwarding in README). Default true. Ignored when
   * `contentLength` enables the segmented path.
   */
  background?: boolean;
  /**
   * Exact total size in bytes, when known (e.g. the resolver's
   * contentLength for googlevideo itag 140). Enables the segmented
   * parallel ranged download: googlevideo paces a single connection, so
   * parallel chunks are several times faster. Segmented downloads run on
   * a foreground session with a background-task assertion (~30 s grace
   * after backgrounding; uninterrupted while audio plays) and are not
   * resumable — omit this for unknown-length URLs (podcasts) to keep the
   * single background-session task with resume data.
   */
  contentLength?: number;
}

export type PlaybackState =
  | 'idle'
  | 'loading'
  | 'buffering'
  | 'playing'
  | 'paused'
  | 'ended'
  | 'error';

export interface PlayerState {
  state: PlaybackState;
  /** Current item's JS id, if one was supplied. */
  id?: string;
  currentTime: number;
  /** Seconds; 0 until known. */
  duration: number;
  /** End of the buffered range containing/after currentTime, seconds. */
  buffered: number;
  playing: boolean;
  buffering: boolean;
  rate: number;
  volume: number;
  /** Native-queue cursor, −1 when no native queue is set. */
  queueIndex: number;
  queueLength: number;
}

export interface TimeUpdateEvent {
  id?: string;
  currentTime: number;
  duration: number;
  buffered: number;
  playing: boolean;
}

export interface StateChangeEvent extends PlayerState {}

export interface EndedEvent {
  id?: string;
}

export interface BufferingEvent {
  id?: string;
  buffering: boolean;
  /** AVPlayer waiting reason, when known (e.g. `toMinimizeStalls`). */
  reason?: string;
}

export interface ErrorEvent {
  id?: string;
  message: string;
  /** NSError domain, e.g. `AVFoundationErrorDomain`, `NSURLErrorDomain`. */
  domain?: string;
  code?: number;
  /**
   * HTTP status from the item error log (or a range probe) when detectable.
   * 403/410 on a googlevideo URL means the resolved URL expired or the IP
   * changed — JS should re-resolve and reload at the last known position.
   */
  httpStatus?: number;
  /** True when httpStatus is 403/410: re-resolve, don't just retry. */
  needsReresolve: boolean;
  /** Last known playback position, for resume after re-resolve. */
  currentTime: number;
}

export interface RemoteCommandEvent {
  command:
    | 'play'
    | 'pause'
    | 'togglePlayPause'
    | 'next'
    | 'previous'
    | 'seek'
    | 'skipForward'
    | 'skipBackward';
  /** Target position for `seek`; interval for skip commands. Seconds. */
  position?: number;
  /**
   * True when the plugin already acted natively (play/pause/seek/skip, and
   * next/previous when a native queue is set). JS should sync its state but
   * not repeat the action. False for next/previous without a native queue:
   * JS must resolve + load/crossfade the adjacent track itself.
   */
  handled: boolean;
}

export interface InterruptionEvent {
  phase: 'began' | 'ended';
  /** On `ended`: system says playback may resume. Plugin auto-resumes only
   * if it was playing when the interruption began. */
  shouldResume: boolean;
  wasPlaying: boolean;
}

export interface RouteChangeEvent {
  /** AVAudioSession route-change reason raw value. */
  reason: number;
  reasonName: string;
  /** True for oldDeviceUnavailable (headphones unplugged): plugin paused. */
  paused: boolean;
}

/** Fired once per item when remaining time ≤ configured crossfade window,
 * so JS can resolve the next track and call `crossfadeTo` in time.
 * Only in single-track mode with crossfade enabled. */
export interface CrossfadeDueEvent {
  id?: string;
  remaining: number;
}

export interface DownloadProgressEvent {
  id: string;
  bytesWritten: number;
  totalBytes: number;
  /** 0–1, or −1 when total size is unknown. */
  progress: number;
}

export interface DownloadCompleteEvent {
  id: string;
  /** Absolute sandbox path of the finished file. */
  path: string;
  bytes: number;
}

export interface DownloadErrorEvent {
  id: string;
  message: string;
  httpStatus?: number;
  needsReresolve: boolean;
  /** True when resume data was saved and `resumeDownload` can continue. */
  resumable: boolean;
}

export interface SonoraAudioPlugin {
  /** Configure crossfade + time-update throttle. Safe to call anytime. */
  configure(options: ConfigureOptions): Promise<void>;

  /** Load a track into the active player (hard switch, cancels crossfade). */
  load(options: LoadOptions): Promise<PlayerState>;
  /**
   * Prepare the inactive player with the next source (buffering + EQ tap)
   * so advancing to it starts instantly: a later `load` or `crossfadeTo`
   * with the same url/id promotes the prepared item instead of opening
   * the stream cold. Re-preloading the same source is a no-op.
   */
  preloadNext(options: AudioSource): Promise<void>;
  /**
   * Crossfade from the active player to `options` source (or to the
   * preloaded source when url/path match it). Resolves when the ramp
   * finishes and the incoming player is the active one. With crossfade
   * disabled or `seconds: 0` this is a hard switch that resolves at once.
   */
  crossfadeTo(options: CrossfadeOptions): Promise<PlayerState>;
  /** Cancel an in-progress ramp, keeping the outgoing (original) player. */
  cancelCrossfade(): Promise<void>;

  play(): Promise<PlayerState>;
  pause(): Promise<PlayerState>;
  /** Stop playback, clear the item and Now Playing info. */
  stop(): Promise<void>;
  seekTo(options: { seconds: number }): Promise<PlayerState>;
  /** Playback rate, clamped 0.25–4. Persists across tracks. */
  setRate(options: { rate: number }): Promise<void>;
  /** Player volume 0–1 (mute = 0). Hardware volume is separate. */
  setVolume(options: { volume: number }): Promise<void>;
  getState(): Promise<PlayerState>;

  /**
   * Optional native queue of already-resolved sources. When set, the plugin
   * auto-advances on `ended`, auto-crossfades if enabled, and handles
   * lock-screen next/previous itself. Pass an empty `tracks` to clear.
   * Recommended only for local files; remote URLs expire.
   */
  setQueue(options: {
    tracks: AudioSource[];
    startIndex?: number;
    autoplay?: boolean;
  }): Promise<PlayerState>;
  /**
   * Advance the native queue if one is set; otherwise a no-op returning
   * current state (JS owns the queue in single-track mode and should
   * resolve + load/crossfade itself). Lock-screen next without a native
   * queue arrives as `remoteCommand {command:'next', handled:false}`.
   */
  next(options?: { crossfadeSeconds?: number }): Promise<PlayerState>;
  previous(options?: { crossfadeSeconds?: number }): Promise<PlayerState>;

  /** Apply EQ settings (Sonora format). Takes effect on both players. */
  setEq(options: EqSettings): Promise<void>;
  getEq(): Promise<EqSettings>;

  /** Update lock-screen / Control Center metadata for the current item. */
  setNowPlaying(options: NowPlayingOptions): Promise<void>;

  /**
   * Start a download; resolves immediately once the task is running.
   * Completion/failure arrive as events. Re-using an id that is already
   * downloading rejects.
   */
  download(options: DownloadOptions): Promise<{ id: string; path: string }>;
  /**
   * Cancel a download. With `saveResumeData` (default true) resume data is
   * persisted so `resumeDownload` can continue with a ranged request.
   * Segmented downloads (see `contentLength`) have no resume data and
   * always report `resumable: false`.
   */
  cancelDownload(options: { id: string; saveResumeData?: boolean }): Promise<{ resumable: boolean }>;
  /** Resume from saved resume data; falls back to a fresh download of
   * `url` when no resume data exists (URL may need re-resolving first). */
  resumeDownload(options: DownloadOptions): Promise<{ id: string; path: string; resumed: boolean }>;
  /** Absolute path + existence/size for a Documents-relative path. */
  fileInfo(options: { path: string }): Promise<{ path: string; exists: boolean; bytes: number }>;
  deleteFile(options: { path: string }): Promise<{ deleted: boolean }>;
  /** Duration (and file size) without playing. For download validation. */
  probe(options: AudioSource): Promise<{ duration: number; bytes: number }>;

  addListener(
    eventName: 'timeUpdate',
    listenerFunc: (event: TimeUpdateEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'stateChange',
    listenerFunc: (event: StateChangeEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'ended',
    listenerFunc: (event: EndedEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'buffering',
    listenerFunc: (event: BufferingEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'error',
    listenerFunc: (event: ErrorEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'remoteCommand',
    listenerFunc: (event: RemoteCommandEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'interruption',
    listenerFunc: (event: InterruptionEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'routeChange',
    listenerFunc: (event: RouteChangeEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'crossfadeDue',
    listenerFunc: (event: CrossfadeDueEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'downloadProgress',
    listenerFunc: (event: DownloadProgressEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'downloadComplete',
    listenerFunc: (event: DownloadCompleteEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'downloadError',
    listenerFunc: (event: DownloadErrorEvent) => void,
  ): Promise<PluginListenerHandle>;
  removeAllListeners(): Promise<void>;
}
