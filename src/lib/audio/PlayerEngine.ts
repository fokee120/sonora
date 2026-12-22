import {authorizeSharedPlayback} from '../sharedPlayback.js';
import {notify} from '../../components/common/ToastHost.js';
import {remoteMediaSessionActive} from './sharedPlaybackMedia.js';
import {hasAccountAccess} from '../cloudAccount.js';
import {crossfadeSeconds, silentPauseEnabled} from './playbackPreferences.js';
import {preparePausedArtwork,readPausedArtwork} from './pausedArtwork.js';
import {beginPlaybackTiming,playbackTiming} from './playbackTimings.js';
import {isServerOnline,subscribeConnection,checkServerConnection} from '../serverConnection.js';
import { audioCache } from '../offline/AudioCache.js';
import { Track, PlayerState, RepeatMode, QueueItem, QueueSource } from '../../types/index.js';
import { offlineAudioRangeURL } from '../offline/offlineAudioRange.js';
import { offlineManager } from '../offline/OfflineManager.js';
import { dbService, getDB } from '../db.js';
import { resolveTrackStream, youtubeNativeStreamUrl, youtubeStreamUrl } from './audioSource.js';
import { LOCAL_ONLY } from '../localOnly.js';
import { createAudioElement, isNativePlayerAvailable, primeNativeSource, setNativeRemoteCommandHandler, SonoraAudio } from '../nativePlayer.js';
import { isYoutubeTrack, youtubeVideoId } from '../ytmusic/youtubeMusic.js';
import { logPerf, perfNow } from '../perf.js';
import { cacheArtwork, highQualityArtwork, readArtwork } from '../artwork.js';
import { reportMediaControls, observeRemoteResume } from './mediaControlsDiagnostics.js';
import { assertAudioDuration, validateAudioBlob } from '../offline/audioCompleteness.js';
import { PlaybackEqualizer } from './equalizer.js';
import { RecapListening, readListeningCheckpoint, type ListeningCheckpoint } from './recapListening.js';
import { nextPreloadTrack, reorderQueueForShuffleToggle, selectNextQueueItem } from './playbackQueue.js';
import { beginPlaybackPriority, releasePlaybackPriority } from './playbackPriority.js';

type StateListener = (state: PlayerState) => void;
export type PreviewState = {id: string | null; status: 'idle' | 'loading' | 'playing' | 'error'; error?: string};
type QueueListener = (queue: QueueItem[]) => void;
type CrossfadeCandidate = {
  queueId: string;
  track: Track;
  audio: HTMLAudioElement;
  controller: AbortController;
  url: string | null;
  starting: boolean;
};
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
// crypto.randomUUID needs a secure context; the Capacitor custom scheme
// is not guaranteed one in WKWebView, so never call it unguarded.
const queueUuid = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

export class PlayerEngine {
  private static instance: PlayerEngine;
  private audio: HTMLAudioElement;
  private equalizer = new PlaybackEqualizer();
  private currentObjectUrl: string | null = null;
  private offlineRangeFallback: {source:string; blob:Blob} | null = null;
  private loadController: AbortController | null = null;
  private stateListeners: Set<StateListener> = new Set();
  private queueListeners: Set<QueueListener> = new Set();

  private queue: QueueItem[] = [];
  private currentQueueIndex = -1;
  private listening: RecapListening | null = null;

  private sampleListening(stopping = false): void {
    const track = this.state.currentTrack;
    const listening = this.listening;
    if (!track || !listening || listening.checkpoint.trackId !== track.id || this.previewSession ||
      !this.sourceAssigned || this.audio.seeking) {
      listening?.suspend();
      return;
    }
    if (!stopping && (!this.state.isPlaying || this.audio.paused || this.state.isLoading)) return;
    listening.sample(this.audio.currentTime, performance.now(), this.audio.playbackRate || 1, stopping);
    if (listening.record(Date.now(), entry => dbService.addHistory(track.id, track, { id: entry.id, playedAt: entry.qualifiedAt! }).catch(() => undefined))) {
      this.persistPosition(true);
    }
  }
  private recommendationTails = new Map<string, { ids: string[]; tracks: Track[] }>();
  public setPlaylistRecommendations(id: string, ids: string[], tracks: Track[]) { this.recommendationTails.set(id, {ids, tracks}); void dbService.setSetting('playlist_recommendations', [...this.recommendationTails.entries()]); }
  private extendWithRecommendations() {
    if (this.state.repeatMode !== 'off') return;
    const context = this.queue.filter(item => item.contextIndex !== undefined);
    for (const tail of this.recommendationTails.values()) {
      if (tail.ids.length !== context.length || !context.every(item => tail.ids.includes(item.track.id))) continue;
      const seen = new Set(this.queue.map(item => item.track.id));
      const extra = tail.tracks.filter(track => { if (seen.has(track.id)) return false; seen.add(track.id); return true; });
      if (extra.length) {
        const start = Math.max(-1, ...context.map(item => item.contextIndex!)) + 1;
        this.queue = [...this.queue, ...extra.map((track, index) => ({track, queueId: queueUuid(), contextIndex: start + index}))];
        this.notifyQueue();
      }
      break;
    }
  }

  private state: PlayerState = {
    currentTrack: null,
    isPlaying: false,
    playbackSource: 'cloud',
    volume: 1.0,
    isMuted: false,
    shuffle: false,
    repeatMode: 'off',
    currentTime: 0,
    duration: 0,
    bufferedTime: 0,
    isLoading: false,
  };


  private previewSession: {id: string; clip?: {url: string; blob?: Blob}; track: Track | null; position: number; playing: boolean; source: 'cloud' | 'local'; retryCount: number; duration: number} | null = null;
  private previewGeneration = 0;
  private previewTimer: ReturnType<typeof setTimeout> | null = null;
  private previewState: PreviewState = {id: null, status: 'idle'};
  private previewListeners = new Set<(state: PreviewState) => void>();
  public getPreviewState(): PreviewState { return this.previewState; }
  public subscribePreview(listener: (state: PreviewState) => void): () => void {
    this.previewListeners.add(listener); listener(this.previewState);
    return () => { this.previewListeners.delete(listener); };
  }
  private updatePreview(state: PreviewState): void {
    this.previewState = state;
    for (const listener of this.previewListeners) listener(state);
  }
  private clearPreviewTimer(): void { if (this.previewTimer) clearTimeout(this.previewTimer); this.previewTimer = null; }

  /** Audition on the same native player, without changing the saved queue or history. */
  public async previewTrack(track: Track, clip?: {url: string; blob?: Blob}): Promise<void> {
    if (this.together) return;
    if(!this.canPlayOffline(track))return;
    this.previewGeneration++;
    this.sampleListening(true);
    this.persistPosition(true);
    const previous = this.previewSession;
    this.previewSession = {...(previous ?? {track: this.state.currentTrack, position: this.pendingSeek ?? this.state.currentTime,
      playing: this.wantsPlayback, source: this.state.playbackSource, retryCount: this.retryCount, duration: this.state.duration}), id: track.id, clip};
    this.clearPreviewTimer(); this.retryCount = 0;
    this.state.isPreview = true;
    this.updatePreview({id: track.id, status: 'loading'});
    await this.loadTrack(track, undefined, 0, true);
  }

  public async stopPreview(resume = true): Promise<void> {
    const previous = this.previewSession;
    if (!previous) { if (this.previewState.status === 'error') this.updatePreview({id: null, status: 'idle'}); return; }
    this.previewGeneration++;
    this.loadIntent++;
    this.authorizingLoad = false;
    this.previewSession = null; this.clearPreviewTimer(); this.clearLoadingTimeout();
    this.loadController?.abort(); this.sourceAssigned = false; this.wantsPlayback = false;
    this.audio.pause(); this.audio.removeAttribute('src'); this.audio.load();
    if (this.currentObjectUrl) { URL.revokeObjectURL(this.currentObjectUrl); this.currentObjectUrl = null; }
    this.sourceOffset = 0; this.pendingSeek = previous.track ? previous.position : null;
    this.retryCount = previous.retryCount;
    this.state = {...this.state, currentTrack: previous.track, currentTime: previous.position,
      duration: previous.duration, bufferedTime: 0, playbackSource: previous.source,
      isPlaying: false, isLoading: false, isPreview: false, error: null};
    this.updatePreview({id: null, status: 'idle'});
    if (previous.track) this.updateMediaSessionMetadata(previous.track);
    else { this.metadataSequence++; try { if ('mediaSession' in navigator) navigator.mediaSession.metadata = null; } catch {} }
    this.persistPosition(true); this.notifyQueue(); this.notifyState();
    this.updateMediaSessionPlaybackState(previous.track ? 'paused' : 'none');
    if (resume && previous.playing && previous.track) await this.loadTrack(previous.track, undefined, previous.position, true);
  }

  private playbackPreferencesListener = (() => {
    window.addEventListener('sonora:playback-preferences', () => {
      if (silentPauseEnabled()) return;
      if (this.silentPause) this.pause({ hard: true });
      else this.stopSilentContext();
    });
    return true;
  })();
  private accountAccessListener=(()=>{window.addEventListener('sonora:account-access',()=>{if(!hasAccountAccess())this.pause({hard:true});});return true;})();
  private silentPause=false;
  private silentContext: AudioContext | null = null;
  private silentTimer: ReturnType<typeof setInterval> | null = null;
  private silentClockOrigin = 0;
  private silentClockSecond = -1;

  private primeSilentContext(): void {
    if (isNativePlayerAvailable()) return; // native session needs no silent loop
    if (this.together || !isIOS() || !silentPauseEnabled() || this.previewSession || !('mediaSession' in navigator)
      || (navigator as any).audioSession?.state === 'interrupted') return;
    void preparePausedArtwork(document.documentElement.dataset.style || 'classic');
    if (this.silentContext) return;
    const Context = window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Context) return;
    try {
      const context = new Context();
      this.silentContext = context;
      // Render real zero samples without creating a second Now Playing element.
      const loop = context.createBufferSource();
      loop.buffer = context.createBuffer(1, context.sampleRate, context.sampleRate);
      loop.loop = true;
      loop.connect(context.destination);
      loop.start();
      context.addEventListener('statechange', () => {
        // The renderer can suspend separately from the native music element.
        if (this.silentContext === context && this.silentPause) this.syncSilentPauseTransport();
      });
      void context.resume().catch(() => {
        if (this.silentContext === context) this.stopSilentContext();
      });
    } catch {
      this.stopSilentContext();
    }
  }

  private stopSilentContext(): void {
    const context = this.silentContext;
    this.silentContext = null;
    if (context && context.state !== 'closed') void context.close().catch(() => {});
  }
  private showPausedArtwork(): void {
    if (!this.silentPause || !('mediaSession' in navigator)) return;
    const theme = document.documentElement.dataset.style || 'classic';
    const src = readPausedArtwork(theme);
    const paused = { title: 'Paused', artist: this.state.currentTrack?.title || 'Sonora' };
    const cover = (src: string): MediaImage => ({ src, sizes: '1248x1248', type: 'image/png' });
    const session = navigator.mediaSession;

    try {
      const metadata = new MediaMetadata({ ...paused, artwork: src ? [cover(src)] : [] });
      session.metadata = metadata;
      if (!src) {
        void preparePausedArtwork(theme).then(loaded => {
          if (!loaded || !this.silentPause || session.metadata !== metadata) return;
          try { session.metadata = new MediaMetadata({ ...paused, artwork: [cover(loaded)] }); } catch {}
        });
      }
      if (!this.canUseNativeMediaTransport()) session.setPositionState?.();
    } catch {}
  }
  private syncSilentPauseTransport(): void {
    if (!this.silentPause) return;
    this.updateMediaSessionPlaybackState('paused');
    const context = this.silentContext;
    const seekable = this.canUseNativeMediaTransport() && this.state.duration > 0;
    if ((navigator as any).audioSession?.state === 'interrupted' || (!seekable && context?.state !== 'running')) return;
    // On a downloaded song the lock-screen slider must represent the real song,
    // even while the optional silent audio loop keeps the session alive.
    const duration = seekable ? this.state.duration : 120;
    const position = seekable ? Math.min(duration, Math.max(0, this.state.currentTime))
      : ((context?.currentTime ?? 0) - this.silentClockOrigin) % duration;
    const second = Math.floor(position);
    if (second === this.silentClockSecond) return;
    this.silentClockSecond = second;
    try {
      navigator.mediaSession.setPositionState?.({ duration, position, playbackRate: 1 });
    } catch { /* Position reporting is optional. */ }
  }

  private endSilentPause(): void {
    this.silentPause = false;
    if (this.silentTimer !== null) clearInterval(this.silentTimer);
    this.silentTimer = null;
    this.publishedMetadata = '';
    if (this.state.currentTrack) this.updateMediaSessionMetadata(this.state.currentTrack);
    this.updateMediaSessionPosition();
    // Keep the render loop armed. Closing it here makes the next background
    // pause depend on starting a new AudioContext from the lock screen.
  }

  private handleAudioInterruption(): void {
    this.cancelCrossfade();
    // With no source assigned, there may be no native pause event to cancel the load.
    if (this.wantsPlayback && this.state.isLoading && !this.sourceAssigned) {
      this.pause({ hard: true });
      return;
    }
    if (!this.silentContext) return;
    // Keep the loop available, but let iOS suspend or release the audio route.
    // Requesting resume here could stop the other app's audio.
    if (this.silentPause || this.wantsPlayback) this.pause();
  }

  private trySilentPause(): boolean {
    const context = this.silentContext;
    if (!context || context.state === 'closed' || (context.state !== 'running' && context.currentTime === 0)
      || !silentPauseEnabled() || !this.wantsPlayback || this.audio.ended || !this.sourceAssigned
      || !this.state.currentTrack || this.previewSession || this.state.isLoading || this.audio.error) return false;
    this.sampleListening(true);
    this.silentClockOrigin = context.currentTime;
    this.silentClockSecond = -1;
    this.silentPause = true;
    this.wantsPlayback = false;
    this.state.isPlaying = false;
    this.state.isLoading = false;
    this.clearLoadingTimeout();
    this.pausedAt = Date.now();
    this.state.currentTime = this.sourceOffset + this.audio.currentTime;
    this.persistPosition(true);
    this.audio.pause();
    this.showPausedArtwork();
    this.setupMediaSession(true);
    this.silentTimer = setInterval(() => this.syncSilentPauseTransport(), 500);
    this.notifyState();
    return true;
  }

  private pausedAt:number|null=null;
  private lastPositionWrite=0;
  private resumeBuffer:{id:string;duration:number;url:string;source:'local'|'cloud'}|null=null;
  private resumeRead:Promise<void>|null=null;
  private configureNativeAudioSession():void{
    try{const session=(navigator as any).audioSession;if(session&&session.type!=='playback')session.type='playback';}catch{/* Optional platform API. */}
  }
  private persistPosition(force=false):void{
    if (this.previewSession) return;
    const track=this.state.currentTrack,now=Date.now();
    if(!track||!force&&now-this.lastPositionWrite<5000)return;
    this.lastPositionWrite=now;
    const value={trackId:track.id,position:this.pendingSeek??this.state.currentTime,updatedAt:now,
      listening:this.listening?.checkpoint.trackId===track.id?{...this.listening.checkpoint}:undefined};
    try{localStorage.setItem('sonora:player-resume:v1',JSON.stringify(value));}catch{}
    void dbService.setSetting('player_position',value).catch(()=>{});
    if (track.source === 'podcast') void dbService.setSetting('podcast:position:' + track.id, value.position).catch(() => {});
  }
  private prepareResumeBuffer():void{
    if (LOCAL_ONLY) return; // resume re-resolves / reopens the file directly
    const track=this.state.currentTrack;
    if(!isIOS()||!track||this.currentObjectUrl||!this.sourceAssigned||this.state.isPlaying||this.resumeRead||this.resumeBuffer?.id===track.id)return;
    const controller=this.loadController;
    this.resumeRead=(async()=>{
      const downloaded=offlineManager.isTrackDownloaded(track.id);
      const blob=downloaded?await offlineManager.audioStorage.get(track.id):null;
      if(!blob||this.state.currentTrack?.id!==track.id||this.loadController!==controller||controller?.signal.aborted||this.state.isPlaying)return;
      if(this.resumeBuffer)URL.revokeObjectURL(this.resumeBuffer.url);
      this.resumeBuffer={id:track.id,duration:track.duration,url:URL.createObjectURL(blob),source:downloaded?'local':'cloud'};
    })().catch(()=>{}).finally(()=>{this.resumeRead=null;});
  }
  private refreshNativeSession():void{
    this.configureNativeAudioSession();
    if(!this.state.currentTrack)return;
    this.setupMediaSession(true);
    this.updateMediaSessionMetadata(this.state.currentTrack);
    this.updateMediaSessionPosition();
    this.syncMediaSessionPlaybackState(true);
  }
  private sourceOffset = 0;
  private loadIntent = 0;
  private authorizingLoad = false;
  private sourceAssigned = false;
  private nativeOnlineStream = false;
  private validatePreparedLocal = false;
  private nativeSeekOnMetadata = 0;
  private pendingSeek: number | null = null;
  private seekMuted = false;
  private seekHandoff = false;
  private nativeSeekTarget: number | null = null;
  private nativeSeekResumeAt: number | null = null;
  private streamSeekSource: string | null = null;
  private streamSeekPosition: number | null = null;
  private scrubPause: { audio: HTMLAudioElement } | null = null;
  private seekRevision = 0;

  private muteForSeek(muted: boolean) {
    this.seekMuted = muted;
    this.audio.muted = muted;
  }

  // Keep this a temporary transport pause so the user’s Play/Pause intent is preserved.
  public beginScrub(): (() => void) | undefined {
    if (this.together) return;
    if (this.nativeOnlineStream || !this.wantsPlayback || !this.sourceAssigned || this.seekHandoff || this.nativeSeekTarget !== null) return;
    this.cancelCrossfade();
    const hold = { audio: this.audio };
    this.sampleListening(true);
    this.scrubPause = hold;
    this.clearLoadingTimeout();
    this.muteForSeek(true);
    hold.audio.pause();
    return () => {
      if (this.scrubPause !== hold) return;
      this.scrubPause = null;
      this.muteForSeek(false);
      if (this.wantsPlayback && this.audio === hold.audio) void this.play();
    };
  }

  private seekNative(position: number) {
    const audio = this.audio;
    if (this.nativeOnlineStream) {
      this.nativeSeekResumeAt = null;
      playbackTiming('native_seek', audio, position);
    }
    this.nativeSeekTarget = position;
    this.scrubPause = null;
    if (!this.nativeOnlineStream) {
      this.muteForSeek(true);
      if (!audio.paused) audio.pause();
    }
    try {
      if (Math.abs(audio.currentTime - position) > .005 || audio.seeking) audio.currentTime = position;
      this.finishNativeSeek(audio);
    } catch (error) {
      this.nativeSeekTarget = null;
      this.muteForSeek(false);
      if (this.wantsPlayback && audio.paused) void this.play();
      throw error;
    }
  }

  private finishNativeSeek(audio: HTMLAudioElement, seeked = false) {
    const target = this.nativeSeekTarget;
    if (target === null || audio.seeking || (!seeked && Math.abs(audio.currentTime - target) > .1)) return;
    if (this.nativeOnlineStream) {
      playbackTiming('native_seeked', audio, target);
      this.nativeSeekResumeAt = this.wantsPlayback ? audio.currentTime : null;
    }
    this.nativeSeekTarget = null;
    this.seekHandoff = false;
    this.muteForSeek(false);
    if (this.wantsPlayback && audio.paused) void this.play();
  }

  private wantsPlayback = false;
  private loadingTimer: ReturnType<typeof setTimeout> | null = null;
  private retryCount = 0;
  private currentLoadStartedAt = 0;
  private metadataSequence = 0;
  private mediaHandlersSession:MediaSession|null=null;
  private nativeMediaTransport = false;
  // Let WebKit establish the first downloaded song as the native Now Playing
  // source before replacing its default command set. A restored queue is not
  // an active player, and re-setting an existing handler does not add a command.
  private awaitingNativeStart = isIOS();
  private restoredPlayAction = false;

  private activateMediaControls(): void {
    if (!this.awaitingNativeStart || !this.sourceAssigned || remoteMediaSessionActive()) return;
    this.awaitingNativeStart = false;
    this.setupMediaSession(true);
    if (this.state.currentTrack) this.updateMediaSessionMetadata(this.state.currentTrack);
  }

  private cancelRemoteResumeDiagnostic: (() => void) | null = null;
  private publishedMetadata='';
  private artworkDataUrls = new Map<string, string>();
  private mediaRefresh:ReturnType<typeof setTimeout>|null=null;
  private audioListeners = new AbortController();
  private previousBuffered: { id: string; duration: number; url: string; source: 'local' | 'cloud' } | null = null;
  private preparedNext: { id: string; duration: number; url: string; source: 'local' | 'cloud' } | null = null;
  private preparingNext: { id: string; duration: number; controller: AbortController; promise: Promise<void> } | null = null;
  /** Local-only native preload bookkeeping: track id handed to
   * SonoraAudio.preloadNext (or being resolved for it), so repeated
   * prepareNextStream calls don't re-resolve/re-preload the same next
   * track. `failedAt` allows a retry a minute after a failed resolve. */
  private nativePreload: { trackId: string; failedAt: number } | null = null;

  private fadeSeconds = crossfadeSeconds();
  private fadeCandidate: CrossfadeCandidate | null = null;
  private fadeAttempt: string | null = null;
  private fadeTail: { audio: HTMLAudioElement; stop: () => void } | null = null;

  private canPlayOffline(track:Track|undefined){return !!track&&(isServerOnline()||offlineManager.isTrackDownloaded(track.id));}
  private constructor() {
    this.configureNativeAudioSession();
    this.audio = createAudioElement();
    this.audio.preload = 'metadata';
    this.equalizer.useElement(this.audio);
    window.addEventListener('sonora:crossfade-changed', () => {
      this.fadeSeconds = crossfadeSeconds();
      if (!this.fadeSeconds) this.cancelCrossfade();
      else {
        if (this.fadeCandidate?.starting) {
          this.discardCrossfadeCandidate();
          this.fadeAttempt = null;
        }
        if (this.wantsPlayback) this.equalizer.prime();
      }
    });
    const audioSession = (navigator as Navigator & { audioSession?: EventTarget & { state: string } }).audioSession;
    audioSession?.addEventListener?.('statechange', () => {
      if (audioSession.state === 'interrupted') this.handleAudioInterruption();
      else if (this.silentPause) this.syncSilentPauseTransport();
    });
    this.setupAudioListeners();
    this.setupMediaSession();
    if (isNativePlayerAvailable()) {
      // Lock-screen / Control Center commands arrive from the native
      // plugin instead of Media Session; queue logic stays here.
      setNativeRemoteCommandHandler(({ command, position, handled }) => {
        // Plugin contract: play/pause/toggle/seek/skip are already acted
        // on natively (handled) so they work while JS is suspended —
        // sync JS state here instead of re-executing (a second play()
        // could re-resolve/reload the track, a second seek stutters).
        // Next/previous arrive unhandled (no native queue): queue logic
        // and stream resolution stay in JS.
        switch (command) {
          case 'play':
            if (handled) {
              this.wantsPlayback = true;
              this.state.error = null;
              this.pausedAt = null;
              this.notifyState();
            } else void this.play();
            break;
          case 'pause':
            if (handled) {
              this.wantsPlayback = false;
              this.state.isPlaying = false;
              this.state.isLoading = false;
              this.pausedAt = Date.now();
              this.notifyState();
            } else this.pause();
            break;
          case 'togglePlayPause':
            // Facade paused flag already mirrors the native toggle via
            // stateChange, which the plugin emits before this event.
            if (this.audio.paused) {
              this.wantsPlayback = false;
              this.state.isPlaying = false;
              this.pausedAt = Date.now();
            } else {
              this.wantsPlayback = true;
              this.state.error = null;
              this.pausedAt = null;
            }
            this.notifyState();
            break;
          case 'next': if (!handled && !this.state.isLoading && !this.authorizingLoad) this.next(); break;
          case 'previous': if (!handled && !this.state.isLoading && !this.authorizingLoad) this.previous(); break;
          case 'seek':
            if (typeof position === 'number') {
              if (handled) {
                this.state.currentTime = position;
                this.persistPosition(true);
                this.notifyState();
              } else this.seekFromMediaSession(position);
            }
            break;
          case 'skipForward':
          case 'skipBackward':
            // Already seeked natively; timeUpdate syncs the clock.
            break;
        }
      });
    }

    this.restorePersistedState();
    subscribeConnection(()=>{if(this.together||isServerOnline()||!this.state.currentTrack||this.canPlayOffline(this.state.currentTrack))return;
      if (this.nativeOnlineStream && this.sourceAssigned && this.nativeSeekTarget !== null) return;
      if (this.seekHandoff || this.pendingSeek !== null || (this.streamSeekPosition !== null && this.state.isLoading)) {
        if (this.wantsPlayback || this.state.isLoading) this.failPlayback('Connection lost while seeking. Press Play to retry from this position.');
        return;
      }
      const active=this.wantsPlayback||this.state.isLoading;this.pause({hard:true});this.loadController?.abort();this.preparingNext?.controller.abort();this.preparingNext=null;if(this.preparedNext)URL.revokeObjectURL(this.preparedNext.url);this.preparedNext=null;
      this.currentObjectUrl&&URL.revokeObjectURL(this.currentObjectUrl);this.currentObjectUrl=null;this.audio.removeAttribute('src');this.audio.load();this.state.currentTrack=null;this.state.isLoading=false;this.state.error=null;this.sourceAssigned=false;this.notifyState();if(active)this.next();
    });
    window.addEventListener('pagehide',()=>{this.sampleListening(true);this.persistPosition(true);});
    window.addEventListener('pageshow',()=>this.refreshNativeSession());
    window.addEventListener('sonora:cache-changed',()=>{if(!this.wantsPlayback)this.prepareResumeBuffer();});
    document.addEventListener('visibilitychange', () => {
      // Locking the phone must not kill crossfade: keep the candidate and
      // nudge Web Audio to stay/resume running for the scheduled ramps.
      if (document.hidden && this.wantsPlayback && this.fadeSeconds) this.equalizer.prime();
      if (document.visibilityState === 'visible' && this.wantsPlayback && audioSession?.state !== 'interrupted') this.equalizer.prime();
      if (document.visibilityState === 'visible') this.refreshNativeSession();
      else {
        this.persistPosition(true);
        if (this.hasNativeSeekTimeline()) this.setupMediaSession(true);
        this.updateMediaSessionPosition();
        this.syncMediaSessionPlaybackState(true);
      }
      // A background preparation can be suspended by iOS. Once the app is
      // visible again, use its normal playback path instead of waiting for it.
      if (this.together || document.visibilityState !== 'visible' || !this.state.isLoading || this.sourceAssigned || !this.wantsPlayback || !this.state.currentTrack) return;
      const track = this.state.currentTrack;
      this.preparingNext?.controller.abort();
      this.preparingNext = null;
      void this.loadTrack(track, undefined, this.state.currentTime, true);
    });
  }

  public static getInstance(): PlayerEngine {
    if (!PlayerEngine.instance) {
      PlayerEngine.instance = new PlayerEngine();
    }
    return PlayerEngine.instance;
  }

  private async restorePersistedState(): Promise<void> {
    try {
      const tails=await dbService.getSetting<any[]>('playlist_recommendations',[]);for(const [id,tail] of tails)this.recommendationTails.set(id,tail);
      const savedVolume = 1.0;
      const savedRepeat = await dbService.getSetting<RepeatMode>('player_repeat', 'off');
      const savedShuffle = await dbService.getSetting<boolean>('player_shuffle', false);
      const savedPlaylist = await dbService.getSetting<string|null>('player_playlist', null);
      const savedPlaylistProfile=await dbService.getSetting<string|null>('player_playlist_profile',null);
      const savedManualBase=await dbService.getSetting<QueueItem[]|null>('player_queue_base',null);
      const savedQueue = await dbService.getSetting<QueueItem[]>('player_queue', []);
      const savedTrack = await dbService.getSetting<Track | null>('player_track', null);
      const savedCursor = await dbService.getSetting<string | null>('player_queue_cursor', null);
      let savedPosition=await dbService.getSetting<{trackId:string;position:number;updatedAt?:number;listening?:ListeningCheckpoint}|null>('player_position',null);
      try{const local=JSON.parse(localStorage.getItem('sonora:player-resume:v1')||'null');if(local&&Number.isFinite(local.position)&&(!savedPosition||(local.updatedAt||0)>(savedPosition.updatedAt||0)))savedPosition=local;}catch{}
      if (savedTrack) await offlineManager.whenReady();
      if (this.loadController) return;

      this.state.volume = savedVolume;
      this.state.repeatMode = savedRepeat;
      this.state.shuffle = savedShuffle;
      this.state.playlistId = savedPlaylist;
      this.state.playlistProfileId=savedPlaylistProfile;
      this.manualBase=savedManualBase;
      this.audio.volume = savedVolume;

      if (savedQueue && savedQueue.length > 0) {
        // Repair legacy shared-array duplicates without changing library data.
        const ids = new Set<string>(), songs = new Set<string>();
        this.queue = savedQueue.filter(item => {
          if (!item?.track?.id || !item.queueId || ids.has(item.queueId) || (!savedCursor && songs.has(item.track.id))) return false;
          ids.add(item.queueId); songs.add(item.track.id); return true;
        }).map((item, index) => ({...item, contextIndex: item.manual ? item.contextIndex : item.contextIndex ?? index}));
        if (savedTrack && this.canPlayOffline(savedTrack)) {
          this.state.currentTrack = savedTrack;
          this.state.duration = savedTrack.duration || 0;
          if(savedPosition?.trackId===savedTrack.id&&Number.isFinite(savedPosition.position))this.state.currentTime=Math.max(0,Math.min(savedPosition.position,savedTrack.duration||savedPosition.position));
          const listening=readListeningCheckpoint(savedPosition?.listening,savedTrack.id);
          this.listening=listening?new RecapListening(listening):RecapListening.start(savedTrack.id);
          // A restored paused queue still needs Play before a source exists.
          if (this.awaitingNativeStart && !remoteMediaSessionActive()) {
            try {
              navigator.mediaSession.setActionHandler('play', () => this.play());
              this.restoredPlayAction = true;
            } catch { /* In-app Play remains available. */ }
          }
          this.updateMediaSessionMetadata(savedTrack);
          this.currentQueueIndex = this.queue.findIndex(q => q.queueId === savedCursor && q.track.id === savedTrack.id);
          if (this.currentQueueIndex < 0) this.currentQueueIndex = this.queue.findIndex(q => q.track.id === savedTrack.id);
        }
        this.notifyQueue();
      }
      this.notifyState();
    } catch (err) {
      console.warn('Failed to restore player state:', err);
    }
  }

  private setupAudioListeners(): void {
    this.audioListeners.abort();
    this.audioListeners = new AbortController();
    const audio = this.audio;
    const controller = this.loadController;
    const listen = (event: string, callback: (event: Event) => void) => {
      audio.addEventListener(event, (event) => {
        if (this.audio !== audio || this.loadController !== controller || controller?.signal.aborted) return;
        if (this.silentPause) {
          // WebKit can attempt native resumption as an interruption ends.
          if ((event.type === 'play' || event.type === 'playing') && !audio.paused) audio.pause();
          return;
        }
        // The reused iOS element still describes the old song while a source
        // is being prepared. Its queued events must not advance the new clock.
        if (!this.sourceAssigned && event.type !== 'pause') return;
        callback(event);
      }, { signal: this.audioListeners.signal });
    };
    listen('play', (event) => {
      if (!this.wantsPlayback && isNativePlayerAvailable()) {
        // Lock-screen/headset play: the plugin only plays on a JS or
        // remote-command request, so this is a trusted resume even if
        // the remoteCommand state sync has not landed yet.
        this.wantsPlayback = true;
        this.state.error = null;
        this.pausedAt = null;
      }
      if (!this.wantsPlayback) {
        // WebKit may resume the element directly with no JS action callback.
        // Do not reject that trusted native command as unwanted late autoplay.
        if (!event.isTrusted || !this.nativeMediaTransport || !this.canUseNativeMediaTransport()
          || audio.paused || this.state.isLoading || this.pausedAt === null || this.pendingSeek !== null) {
          audio.pause(); return;
        }
        this.wantsPlayback = true;
        this.state.error = null;
        this.cancelRemoteResumeDiagnostic?.();
        this.cancelRemoteResumeDiagnostic = observeRemoteResume(audio,
          () => this.audio === audio && this.loadController === controller && !controller?.signal.aborted && this.wantsPlayback,
          this.state.playbackSource);
        reportMediaControls('command', {action:'nativeTransportPlay',source:this.state.playbackSource,visibility:document.visibilityState});
      }
      // A play request is not evidence that decoded audio is flowing.
      this.state.isLoading = true;
      this.armLoadingTimeout();
      this.notifyState();
    });

    listen('pause', () => {
      // An iOS source change can deliver the old source's pause event after
      // the reused audio element has already started the replacement.
      if (this.scrubPause || this.nativeSeekTarget !== null || (this.seekHandoff && this.wantsPlayback)) return;
      if (this.streamSeekPosition !== null && audio.ended && this.wantsPlayback) return;
      if (!audio.paused || (this.wantsPlayback && this.state.isLoading && !this.nativeMediaTransport)) return;
      this.activateMediaControls();
      // A native Pause can arrive before (or without) a Media Session command.
      this.cancelCrossfade();
      if (this.trySilentPause()) return;
      if (this.previewSession) { void this.stopPreview(false); return; }
      this.cancelRemoteResumeDiagnostic?.();
      this.clearLoadingTimeout();
      this.state.isLoading = false;
      if (Number.isFinite(audio.currentTime)) this.state.currentTime = this.sourceOffset + audio.currentTime;
      this.sampleListening(true);
      this.state.isPlaying = false;
      this.wantsPlayback=false;
      this.pausedAt=Date.now();
      this.persistPosition(true);
      this.prepareResumeBuffer();
      this.updateMediaSessionPlaybackState('paused');
      this.updateMediaSessionPosition();
      if (this.nativeMediaTransport) reportMediaControls('command', {action:'nativeTransportPause',source:this.state.playbackSource,visibility:document.visibilityState});
      this.notifyState();
    });

    listen('waiting', () => {playbackTiming('waiting',audio);
      if (!this.wantsPlayback) return;
      this.sampleListening(true);
      this.clearPreviewTimer();
      this.state.isLoading = true;
      this.armLoadingTimeout();
      this.notifyState();
    });

    let firstPlaying = true;
    listen('playing', () => {
      if (this.nativeOnlineStream) this.finishNativeSeek(audio);
      if (this.scrubPause || this.streamSeekSource || this.nativeSeekTarget !== null || this.nativeSeekOnMetadata > 0) {
        if (!this.nativeOnlineStream && !audio.paused) audio.pause();
        return;
      }
      if (this.streamSeekPosition !== null && audio.paused) return;
      if ((!this.wantsPlayback && !isNativePlayerAvailable()) || this.togetherKey) {
        audio.pause();
        reportMediaControls('command', { action: 'latePlayingBlocked', pause: audio.paused ? 'nativePaused' : 'nativePlaying' });
        return;
      }
      this.seekHandoff = false;
      if (this.seekMuted && !audio.seeking && !this.nativeSeekOnMetadata) this.muteForSeek(false);
      playbackTiming('playing',audio);
      releasePlaybackPriority(this.state.currentTrack?.id);
      this.clearLoadingTimeout();
      this.state.isPlaying = true;
      this.pausedAt=null;
      // Source activation can clear native commands; restore them without faking a pause.
      if (this.awaitingNativeStart) this.nativeMediaTransport = this.canUseNativeMediaTransport();
      if (this.hasNativeSeekTimeline()) this.updateMediaSessionPosition();
      this.setupMediaSession(firstPlaying || !this.nativeMediaTransport);
      firstPlaying = false;
      // WebKit also activates the native session asynchronously after playing.
      for (const delay of [250, 1000]) setTimeout(() => {
        if (this.audio !== audio || this.loadController !== controller || controller?.signal.aborted
          || !this.wantsPlayback || !this.sourceAssigned || audio.paused || !this.state.isPlaying) return;
        // Refresh position only; re-registering actions can reset native controls.
        this.updateMediaSessionPosition();
        this.syncMediaSessionPlaybackState(true);
      }, delay);
      this.state.isLoading = false;
      this.sampleListening();
      if (this.previewSession) {
        const preview = this.previewSession;
        this.updatePreview({id: preview.id, status: 'playing'});
        this.clearPreviewTimer();
        this.previewTimer = setTimeout(() => { if (this.previewSession === preview) void this.stopPreview(); }, Math.max(0, (preview.clip ? 12.3 : 30) - this.state.currentTime)*1000);
      }
      this.prepareNextStream();
      this.prefetchArtwork();
      reportMediaControls('playing', { source: this.state.playbackSource, visibility: document.visibilityState });
      if (this.currentLoadStartedAt) {
        logPerf('player playing', this.currentLoadStartedAt, { source: this.state.playbackSource });
        this.currentLoadStartedAt = 0;
      }
      this.notifyState();
    });

    listen('seeking', () => this.listening?.suspend());
    listen('seeked', () => this.finishNativeSeek(audio, this.nativeOnlineStream));
    listen('timeupdate', () => {
      if (this.seekMuted || this.nativeSeekTarget !== null || this.nativeSeekOnMetadata > 0) return;
      if (this.nativeSeekResumeAt !== null && !audio.paused && audio.currentTime >= this.nativeSeekResumeAt + .1) {
        playbackTiming('native_resumed', audio, this.nativeSeekResumeAt);
        this.nativeSeekResumeAt = null;
      }
      const advanced = this.sourceOffset + audio.currentTime > this.state.currentTime;
      if (this.wantsPlayback && !audio.paused && !audio.ended && advanced) {
        releasePlaybackPriority(this.state.currentTrack?.id);
        this.clearLoadingTimeout();
        this.state.isLoading = false;
        this.state.isPlaying = true;
      }
      this.state.currentTime = this.sourceOffset + this.audio.currentTime;
      if (this.awaitingNativeStart && advanced && !audio.paused && !audio.seeking && !firstPlaying) {
        this.activateMediaControls();
      }
      this.sampleListening();
      if (this.previewSession && this.state.currentTime >= (this.previewSession.clip ? 12.3 : 30)) { void this.stopPreview(); return; }
      this.persistPosition();
      if (!this.previewSession && !this.isLiveCapture() && !this.hasLocalCatalogDuration() && Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
        this.state.duration = this.audio.duration;
      }
      this.updateMediaSessionPosition();
      this.syncMediaSessionPlaybackState();
      this.notifyState();
      if (this.fadeSeconds && !this.equalizer.canCrossfade() && this.wantsPlayback && !audio.paused) this.equalizer.prime();
      this.maybeCrossfade();
    });

    listen('progress', () => {
      if (this.audio.buffered.length > 0) {
        this.state.bufferedTime = this.sourceOffset + this.audio.buffered.end(this.audio.buffered.length - 1);
        this.notifyState();
      }
    });

    listen('loadstart',()=>playbackTiming('loadstart',audio));listen('canplay',()=>{playbackTiming('canplay',audio);this.finishNativeSeek(audio);});listen('stalled',()=>playbackTiming('stalled',audio));listen('error',()=>playbackTiming('error',audio));
    listen('loadedmetadata', () => {playbackTiming('loadedmetadata',audio);
      // Validate a prepared download on the active player. Creating a second
      // audio element for metadata can disrupt iOS's background media session.
      if (this.validatePreparedLocal) {
        this.validatePreparedLocal = false;
        try { if (Number.isFinite(audio.duration)) assertAudioDuration(audio.duration, this.state.currentTrack?.duration || 0); }
        catch (error) {
          this.failPlayback(error instanceof Error ? error.message : 'Downloaded audio could not be verified.');
          return;
        }
      }
      this.recordDuration();
      if (this.streamSeekSource && (audio.currentSrc || audio.src) === this.streamSeekSource) {
        this.streamSeekSource = null;
        if (this.wantsPlayback) void this.play();
      }
      if (!this.isLiveCapture() && this.nativeSeekOnMetadata > 0) {
        const position = Math.min(this.nativeSeekOnMetadata, this.state.duration || this.nativeSeekOnMetadata);
        this.nativeSeekOnMetadata = 0;
        this.seekNative(position);
      }
      if (this.currentLoadStartedAt) {
        logPerf('player metadata', this.currentLoadStartedAt, { source: this.state.playbackSource });
      }
      this.updateMediaSessionPosition();
      this.notifyState();
    });
    listen('durationchange', () => this.recordDuration());

    listen('ended', () => {
      if (this.together && (!audio.ended || this.togetherKey)) return;
      if (this.together && !this.together.canControl()) { this.pauseTogether(); return; }
      if (this.scrubPause || this.nativeSeekTarget !== null || this.streamSeekSource) return;
      if (this.nativeOnlineStream && (!audio.ended || audio.seeking || !this.wantsPlayback)) return;
      if (this.streamSeekPosition !== null) {
        // A reused media element can dispatch the previous source's EOF late.
        if (!audio.ended || !this.wantsPlayback) return;
        const position = this.sourceOffset + audio.currentTime;
        if (this.state.duration > 0 && position + 5 < this.state.duration) {
          this.recoverStreamSeek(audio.currentTime < 1 ? this.streamSeekPosition : position);
          return;
        }
      } else if (this.seekHandoff) return;
      this.handleTrackEnded();
    });

    listen('error', () => {
      console.warn('Sonora audio pipeline error', {
        source: this.state.playbackSource, code: audio.error?.code, message: audio.error?.message,
        indexedStream: this.nativeOnlineStream, readyState: audio.readyState, networkState: audio.networkState,
      });
      this.handlePlaybackError();
    });
  }

  private isLiveCapture(): boolean {
    return !this.previewSession?.clip && !this.nativeOnlineStream && !this.currentObjectUrl && this.state.playbackSource === 'cloud' && !!this.state.currentTrack && isYoutubeTrack(this.state.currentTrack);
  }

  private clearLoadingTimeout(): void {
    if (this.loadingTimer) clearTimeout(this.loadingTimer);
    this.loadingTimer = null;
  }

  private armLoadingTimeout(delayMs = 30_000): void {
    if (this.loadingTimer) return;
    const audio = this.audio;
    const controller = this.loadController;
    const loadingPosition=audio.currentTime;
    this.loadingTimer = setTimeout(() => {
      this.loadingTimer = null;
      if (this.audio !== audio || this.loadController !== controller || !this.wantsPlayback) return;
      if(!audio.paused&&!audio.ended&&audio.currentTime>loadingPosition){this.state.isLoading=false;this.state.isPlaying=true;this.syncMediaSessionPlaybackState(true);this.notifyState();return;}
      playbackTiming('startup_timeout', audio);
      this.failPlayback('Audio loading timed out. Check your connection and press Play to retry.');
    }, delayMs);
  }

  private failPlayback(message: string): void {
    releasePlaybackPriority();
    this.cancelCrossfade();
    if(this.silentPause)this.endSilentPause();
    this.stopSilentContext();
    if (this.previewSession) {
      const id = this.previewSession.id;
      const restoring = this.stopPreview();
      const generation = this.previewGeneration;
      void restoring.then(() => { if (this.previewGeneration === generation) this.updatePreview({id, status: 'error', error: message}); });
      return;
    }
    this.clearLoadingTimeout();
    this.togetherBarrier?.abort();
    this.loadController?.abort();
    if (this.seekHandoff || this.streamSeekPosition !== null) this.pendingSeek = this.state.currentTime;
    this.wantsPlayback = false;
    this.scrubPause = null;
    this.nativeSeekTarget = null;
    this.nativeSeekOnMetadata = 0;
    this.streamSeekSource = null;
    this.streamSeekPosition = null;
    this.seekHandoff = false;
    this.sourceAssigned = false;
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    this.state.isLoading = false;
    this.state.isPlaying = false;
    this.state.error = message;
    this.setupMediaSession();
    this.updateMediaSessionPlaybackState('paused');
    this.notifyState();
  }

  private hasLocalCatalogDuration(): boolean {
    const track = this.state.currentTrack;
    return !!this.currentObjectUrl && !!track && isYoutubeTrack(track) && Number.isFinite(track.duration) && track.duration > 0;
  }

  private recordDuration(): void {
    if (this.previewSession) return;
    // Capture/file duration must not rewrite a known YouTube catalog duration.
    if (this.isLiveCapture() || this.hasLocalCatalogDuration()) return;
    const duration = this.audio.duration;
    if (!Number.isFinite(duration) || duration <= 0) return;
    this.state.duration = duration;
    const track = this.state.currentTrack;
    if (track && Math.abs(track.duration - duration) > 0.01) {
      this.state.currentTrack = { ...track, duration };
      window.dispatchEvent(new CustomEvent('track-duration', { detail: { track, duration } }));
    }
    this.notifyState();
  }

  private canUseNativeMediaTransport(): boolean {
    return isIOS() && this.sourceAssigned && this.sourceOffset === 0
      && !!this.currentObjectUrl && this.audio.src === this.currentObjectUrl
      && !this.previewSession
      && !this.audio.error && !this.audio.ended && !!this.loadController && !this.loadController.signal.aborted;
  }

  private hasNativeSeekTimeline(): boolean {
    return !this.together && this.canUseNativeMediaTransport() && this.state.playbackSource === 'local'
      && Number.isFinite(this.audio.duration) && this.audio.duration > 0 && !!this.audio.seekable?.length;
  }

  public restoreLocalMediaSession(): void {
    this.publishedMetadata = '';
    this.setupMediaSession(true);
    if (this.state.currentTrack) this.updateMediaSessionMetadata(this.state.currentTrack);
  }

  private setupMediaSession(force=false): void {
    if (isNativePlayerAvailable()) return; // MPRemoteCommandCenter in plugin
    if (this.awaitingNativeStart || remoteMediaSessionActive()) return;
    if (!('mediaSession' in navigator)) { reportMediaControls('unavailable'); return; }

    const ms = navigator.mediaSession;
    const nativeTransport = !this.together && this.canUseNativeMediaTransport();
    if(!force&&this.mediaHandlersSession===ms&&this.nativeMediaTransport===nativeTransport){this.syncMediaSessionPlaybackState(true);return;}
    this.mediaHandlersSession=ms;
    this.nativeMediaTransport = nativeTransport;
    const registered: Record<string, string> = {};

    const set = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(action, handler ? details => {
          if (action === 'play' || action === 'pause') this.cancelRemoteResumeDiagnostic?.();
          handler(details);
          if (action === 'play' && isIOS()) {
            const audio = this.audio, controller = this.loadController;
            this.cancelRemoteResumeDiagnostic = observeRemoteResume(audio,
              () => this.audio === audio && this.loadController === controller && !controller?.signal.aborted && this.wantsPlayback,
              this.state.playbackSource);
          }
          reportMediaControls('command', {
            action, source: this.state.playbackSource, visibility: document.visibilityState,
            pause: this.audio.paused ? 'nativePaused' : 'nativePlaying',
            play: this.wantsPlayback ? 'requestedPlaying' : 'requestedPaused',
            queued: this.state.isLoading ? 'buffering' : 'ready',
          });
          if (action === 'pause') {
            const audio = this.audio, controller = this.loadController, position = audio.currentTime;
            setTimeout(() => {
              if (this.audio !== audio || this.loadController !== controller || this.wantsPlayback) return;
              reportMediaControls('command', {
                action: 'pauseSettled', pause: audio.paused ? 'nativePaused' : 'nativePlaying',
                play: audio.currentTime > position + 0.15 ? 'clockAdvancing' : 'clockStopped',
                source: this.state.playbackSource, visibility: document.visibilityState,
              });
            }, 350);
          }
        } : null);
        registered[action] = handler ? 'enabled' : 'disabled';
      } catch (error) { registered[action] = error instanceof Error ? error.name : 'failed'; }
    };
    set('play', () => this.play());
    set('pause', () => this.pause());
    // Advertise actual music track controls ahead of the absolute seek action.
    set('seekbackward', null);
    set('seekforward', null);
    // A pending remote transition already owns the native audio session.
    // Repeated taps must not accumulate unseen queue changes behind its artwork.
    set('previoustrack', () => { if (!this.state.isLoading && !this.authorizingLoad) this.previous(); });
    set('nexttrack', () => { if (!this.state.isLoading && !this.authorizingLoad) this.next(); });
    set('seekto', (details) => {
      if (typeof details.seekTime === 'number') this.seekFromMediaSession(details.seekTime);
    });
    if (this.hasNativeSeekTimeline() && registered.seekto !== 'enabled' && !this.silentPause) {
      // Custom commands replace WebKit's default command set. If this Safari
      // rejects seekto, return the offline element to its native controls.
      for (const action of ['play', 'pause', 'previoustrack', 'nexttrack'] as const) set(action, null);
    }
    reportMediaControls('registered', registered);
    this.syncMediaSessionPlaybackState(true);
  }

  private rememberArtwork(id: string, source: string) {
    this.artworkDataUrls.delete(id);
    this.artworkDataUrls.set(id, source);
    while (this.artworkDataUrls.size > 12) {
      const oldest = this.artworkDataUrls.keys().next().value;
      if (oldest === undefined) break;
      this.artworkDataUrls.delete(oldest);
    }
  }

  /** Warm lock-screen artwork for the next two queue tracks while the
   * current song plays, so a skip publishes title+cover in one step. */
  private prefetchArtwork() {
    if (this.previewSession) return;
    for (const item of this.queue.slice(this.currentQueueIndex + 1, this.currentQueueIndex + 3)) {
      const track = item.track;
      if (!track.artworkUrl || this.artworkDataUrls.has(track.id)) continue;
      void cacheArtwork(track).then(async blob => {
        if (!blob || this.artworkDataUrls.has(track.id)) return;
        const source = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        });
        this.rememberArtwork(track.id, source);
      }).catch(() => {});
    }
  }

  private updateMediaSessionMetadata(track: Track): void {
    if (isNativePlayerAvailable()) {
      void SonoraAudio.setNowPlaying({
        title: track.title, artist: track.artist, album: track.album,
        artworkUrl: track.artworkUrl ? highQualityArtwork(track.artworkUrl) : undefined,
        duration: track.duration || undefined,
      }).catch(() => {});
      return;
    }
    if (this.awaitingNativeStart && this.sourceAssigned &&
        (this.state.playbackSource !== 'local' || this.previewSession || this.together)) {
      this.awaitingNativeStart = false;
      this.setupMediaSession();
    }
    if (this.awaitingNativeStart || remoteMediaSessionActive() || !('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    const sequence = ++this.metadataSequence;
    const publish = (artwork: MediaImage[]) => {
      if (remoteMediaSessionActive() || this.silentPause || sequence !== this.metadataSequence || this.state.currentTrack?.id !== track.id) return;
      try { const metadata={title:track.title,artist:track.artist,album:track.album,artwork},key=JSON.stringify(metadata);if(this.publishedMetadata!==key){navigator.mediaSession.metadata=new MediaMetadata(metadata);this.publishedMetadata=key;} } catch {}
      // A decoded cover can arrive after playback or after a user pause.
      this.updateMediaSessionPosition();
      this.syncMediaSessionPlaybackState(true);
    };
    // One real high-resolution source, not the same tiny thumbnail relabelled
    // as 96/128/192/512px. Some WebKit versions select only the first entry.
    let initialArtwork = new URL('/pwa-512x512.png', location.href).href;
    try { if (track.artworkUrl) initialArtwork = new URL(highQualityArtwork(track.artworkUrl), location.href).href; } catch {}
    // A prefetched data URL publishes atomically with the title; a remote
    // URL makes iOS show the app-icon placeholder while it fetches.
    const cachedArtwork = this.artworkDataUrls.get(track.id);
    publish([{ src: cachedArtwork ?? initialArtwork, sizes: 'any' }]);
    void (async () => {
      const blob = navigator.onLine ? await cacheArtwork(track) : await readArtwork(track.id);
      if (!blob || sequence !== this.metadataSequence) return;
      const source = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });
      if (sequence !== this.metadataSequence) return;
      const image = new Image(); image.src = source; await image.decode();
      this.rememberArtwork(track.id, source);
      publish([{ src: source, sizes: `${image.naturalWidth}x${image.naturalHeight}`, type: blob.type }]);
    })().catch(() => {
      // Optional artwork must never interrupt audio or replace the next song's metadata.
    });
  }

  private syncMediaSessionPlaybackState(reactivate = false): void {
    if (this.silentPause) {
      this.syncSilentPauseTransport();
      return;
    }
    if (!this.state.currentTrack) return;
    const playing = this.sourceAssigned && this.wantsPlayback && !this.audio.paused && !this.audio.ended;
    // Pending streams have not begun native playback; declaring Paused here
    // can suspend their iOS media session before they deliver their first frame.
    if(isIOS()&&!playing)return;
    this.updateMediaSessionPlaybackState(playing ? 'playing' : 'paused', reactivate);
  }

  private updateMediaSessionPlaybackState(state: 'playing' | 'paused' | 'none', reactivate = false): void {
    if (isNativePlayerAvailable()) return;
    if (this.awaitingNativeStart || remoteMediaSessionActive() || !('mediaSession' in navigator)) return;
    try {
      const session = navigator.mediaSession;
      if(isIOS()&&state==='paused'&&(this.wantsPlayback||this.state.isLoading))return;
      if(this.mediaRefresh){clearTimeout(this.mediaRefresh);this.mediaRefresh=null;}
      if(session.playbackState===state&&!reactivate)return;
      session.playbackState = state;
    } catch {
      // Optional lock-screen integration must never interrupt playback.
    }
  }

  private updateMediaSessionPosition(): void {
    if (isNativePlayerAvailable()) return; // plugin publishes position
    if(this.awaitingNativeStart || this.silentPause || remoteMediaSessionActive())return;
    if (!('mediaSession' in navigator)) return;
    try {
      // Keep a finite position published across local and streamed tracks.
      // Clearing it at loadedmetadata leaves cold launches without a timeline
      // just as WebKit activates Now Playing.
      if (this.state.duration && 'setPositionState' in navigator.mediaSession) {
        navigator.mediaSession.setPositionState({
          duration: this.state.duration || 0,
          playbackRate: this.audio.playbackRate || 1.0,
          position: Math.min(this.state.currentTime || 0, this.state.duration || 0),
        });
      }
    } catch {
      // Ignore position sync issues
    }
  }

  public subscribe(listener: StateListener): () => void {
    this.stateListeners.add(listener);
    listener(this.getState());
    return () => this.stateListeners.delete(listener);
  }

  public subscribeQueue(listener: QueueListener): () => void {
    this.queueListeners.add(listener);
    listener([...this.queue]);
    return () => this.queueListeners.delete(listener);
  }

  private notifyState(): void {
    const snapshot = this.getState();
    for (const listener of this.stateListeners) listener(snapshot);
  }

  private queuePersistence: Promise<void> = Promise.resolve();
  private savedQueue: QueueItem[] | undefined;
  private savedManualBase: QueueItem[] | null | undefined;

  private persistQueue(): void {
    const queue = this.queue;
    const base = this.manualBase;
    const cursor = queue[this.currentQueueIndex]?.queueId ?? null;
    const playlist = this.state.playlistId ?? null;
    const profile = this.state.playlistProfileId ?? null;
    const track = this.previewSession ? this.previewSession.track : this.state.currentTrack;
    this.queuePersistence = this.queuePersistence.then(async () => {
      const db = await getDB();
      const tx = db.transaction('settings', 'readwrite');
      const settings = tx.objectStore('settings');
      const updatedAt = Date.now();
      const write = (key: string, value: unknown) => settings.put({ key, value, updatedAt });
      const writes = [write('player_playlist', playlist), write('player_playlist_profile', profile), write('player_queue_cursor', cursor)];
      if (queue !== this.savedQueue) writes.push(write('player_queue', queue));
      if (base !== this.savedManualBase) writes.push(write('player_queue_base', base));
      if (track) writes.push(write('player_track', track));
      await Promise.all([...writes, tx.done]);
      this.savedQueue = queue;
      this.savedManualBase = base;
    }).catch(error => console.warn('Could not save playback queue:', error));
  }

  private notifyQueue(): void {
    if (this.fadeAttempt && this.selectNext()?.item.queueId !== this.fadeAttempt) {
      this.discardCrossfadeCandidate();
      this.fadeAttempt = null;
    }
    this.persistQueue();
    this.prepareNextStream();
    for (const listener of this.queueListeners) {
      listener([...this.queue]);
    }
  }

  private discardAudio(audio: HTMLAudioElement, url: string | null) {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    this.equalizer.release(audio);
    if (audio instanceof HTMLAudioElement) audio.remove();
    if (url) URL.revokeObjectURL(url);
  }

  private discardCrossfadeCandidate() {
    const candidate = this.fadeCandidate;
    if (!candidate) return;
    this.fadeCandidate = null;
    candidate.controller.abort();
    this.discardAudio(candidate.audio, candidate.url);
  }

  private cancelCrossfade() {
    this.discardCrossfadeCandidate();
    this.fadeAttempt = null;
    this.fadeTail?.stop();
  }

  private keepCrossfadeTail(audio: HTMLAudioElement, url: string | null, end: number) {
    let timer: ReturnType<typeof setTimeout>;
    let released = false;
    const releaseOutgoing = () => {
      if (released) return;
      released = true;
      audio.removeEventListener('ended', releaseOutgoing);
      this.discardAudio(audio, url);
    };
    const finish = () => {
      clearTimeout(timer);
      this.fadeTail = null;
      releaseOutgoing();
    };
    const check = () => {
      const left = this.equalizer.crossfadeTimeLeft(end);
      if (left > 0) timer = setTimeout(check, Math.max(25, Math.ceil(left * 1000)));
      else finish();
    };
    this.fadeTail = {
      audio,
      stop: () => {
        finish();
        this.equalizer.setFullLevel(this.audio);
      },
    };
    // An early EOF releases the outgoing decoder while the incoming ramp
    // continues on the audio clock. Only an explicit cancellation restores full gain.
    audio.addEventListener('ended', releaseOutgoing, { once: true });
    check();
  }

  private remainingForCrossfade() {
    if (!this.fadeSeconds || !this.equalizer.canCrossfade() || this.fadeTail || this.previewSession
      || !this.wantsPlayback || !this.state.isPlaying || this.audio.paused || this.audio.ended
      || !this.sourceAssigned || this.authorizingLoad || this.nativeSeekTarget !== null || this.audio.seeking || this.seekMuted
      || !this.state.currentTrack || this.state.currentTrack.source === 'podcast' || this.state.repeatMode === 'one'
      ) return 0;
    const nativeDuration = this.audio.duration;
    const duration = this.hasLocalCatalogDuration() ? this.state.duration
      : Number.isFinite(nativeDuration) && nativeDuration > 0 ? this.sourceOffset + nativeDuration : this.state.duration;
    return (duration - this.sourceOffset - this.audio.currentTime) / (this.audio.playbackRate || 1);
  }

  private crossfadeWindow(incoming: HTMLAudioElement) {
    // Leave at least half of either short song outside the transition.
    const outgoingLength = Number.isFinite(this.audio.duration)
      ? this.audio.duration + this.sourceOffset : this.state.duration;
    const incomingLength = incoming.duration;
    const cap = (length: number) => Number.isFinite(length) && length > 0 ? length / 2 : Infinity;
    return Math.min(this.fadeSeconds, cap(outgoingLength), cap(incomingLength));
  }

  private maybeCrossfade() {
    if (this.together || LOCAL_ONLY) return; // native crossfadeTo wiring is Stage 3
    const remaining = this.remainingForCrossfade();
    if (!Number.isFinite(remaining) || remaining <= .15 || remaining > this.fadeSeconds + 20) return;
    if (this.currentQueueIndex + 1 >= this.queue.length) this.extendWithRecommendations();
    const next = this.selectNext()?.item;
    if (!next || next.track.id === this.state.currentTrack?.id || next.track.source === 'podcast') return;
    const candidate = this.fadeCandidate;
    if (!candidate) {
      if (this.fadeAttempt === next.queueId) return;
      this.fadeAttempt = next.queueId;
      const audio = createAudioElement();
      audio.preload = 'auto';
      audio.volume = this.state.isMuted ? 0 : this.state.volume;
      if (audio instanceof HTMLAudioElement) audio.setAttribute('playsinline', '');
      const staged = { queueId: next.queueId, track: next.track, audio, controller: new AbortController(), url: null, starting: false };
      this.fadeCandidate = staged;
      audio.addEventListener('canplay', () => { if (this.fadeCandidate === staged) this.maybeCrossfade(); }, { signal: staged.controller.signal });
      audio.addEventListener('error', () => { if (this.fadeCandidate === staged) this.discardCrossfadeCandidate(); }, { signal: staged.controller.signal });
      void this.prepareCrossfade(staged);
    } else if (!candidate.starting && candidate.queueId === next.queueId && candidate.audio.readyState >= 3
      && remaining <= this.crossfadeWindow(candidate.audio) + .06) {
      candidate.starting = true;
      void this.startCrossfade(candidate);
    }
  }

  private async prepareCrossfade(candidate: CrossfadeCandidate) {
    try {
      if (offlineManager.isTrackDownloaded(candidate.track.id)) {
        const blob = await offlineManager.audioStorage.get(candidate.track.id);
        candidate.controller.signal.throwIfAborted();
        if (blob) {
          const playable = await offlineManager.validateLocalAudio(candidate.track, blob, candidate.controller.signal, !isIOS());
          candidate.controller.signal.throwIfAborted();
          candidate.url = URL.createObjectURL(playable);
          candidate.audio.src = candidate.url;
          return;
        }
      }
      if (!isServerOnline() || !isYoutubeTrack(candidate.track)) throw new Error('No playable source');
      candidate.audio.src = isIOS() ? youtubeNativeStreamUrl(candidate.track) : youtubeStreamUrl(candidate.track);
    } catch {
      if (this.fadeCandidate === candidate) this.discardCrossfadeCandidate();
    }
  }

  private async startCrossfade(candidate: CrossfadeCandidate) {
    try {
      if (!await authorizeSharedPlayback() || this.fadeCandidate !== candidate || this.remainingForCrossfade() <= .15
        || !this.equalizer.stageCrossfade(candidate.audio)) return;
      await candidate.audio.play();
      if (this.fadeCandidate !== candidate || candidate.audio.paused) return;
      const next = this.selectNext();
      if (next?.item.queueId !== candidate.queueId || !hasAccountAccess() || !this.canPlayOffline(candidate.track)) return;
      const remaining = this.remainingForCrossfade();
      const window = this.crossfadeWindow(candidate.audio);
      if (!Number.isFinite(remaining) || remaining > window + .06) return;
      const seconds = Math.min(window, remaining);
      if (seconds <= .15) return;
      const end = this.equalizer.crossfade(this.audio, candidate.audio, seconds);
      if (end === undefined) return;
      this.fadeCandidate = null;
      this.fadeAttempt = null;
      candidate.controller.abort();
      this.queue = next.queue;
      this.moveQueueCursor(this.queue.findIndex(item => item.queueId === candidate.queueId));
      await this.loadTrack(candidate.track, undefined, 0, false, false, false, { candidate, end });
    } catch { /* The existing ended handler advances normally if the staged source cannot start. */ }
    finally {
      if (this.fadeCandidate === candidate) {
        this.discardCrossfadeCandidate();
        // A blocked/slow start must not blacklist this track for the rest of
        // the song: allow one restage while there is still time to fade.
        if (this.remainingForCrossfade() > this.fadeSeconds + 2) this.fadeAttempt = null;
      }
    }
  }

  /**
   * Local-only next-track preload: resolve the upcoming track's stream
   * and hand it to the native plugin's inactive AVPlayer slot, which
   * buffers it while the current track plays. Advancing then promotes
   * the prepared item (native load() matches url/id) instead of opening
   * the stream cold. Called from the same places the web path prepares
   * its blob: track start (`playing`), every queue change
   * (notifyQueue — covers shuffle/reorder/manual queue edits) and
   * repeat-mode changes, so the preloaded track tracks the queue.
   * Best-effort: any failure just means the advance resolves cold.
   */
  private prepareNextNative(requestedTrack?: Track): void {
    if (this.previewSession || !isNativePlayerAvailable()) return;
    if (!requestedTrack && !this.state.currentTrack) return;
    // Never preload at cold launch: restore/notifyQueue fires before any
    // user play, and opening a loader-backed AVPlayerItem in the inactive
    // slot during connected cold start is implicated in the v1.1.3 launch
    // crash. Preload only once audio is actually flowing (the `playing`
    // handler re-calls this); queue edits while paused preload on play.
    if (!this.state.isPlaying) return;
    // Never compete with the starting track's own resolve/open: the
    // `playing` handler calls back in once audio is flowing.
    if (this.state.isLoading) return;
    const next = requestedTrack
      ?? nextPreloadTrack(this.queue, this.currentQueueIndex, this.state.repeatMode,
        this.state.shuffle, track => this.canPlayOffline(track));
    // Downloaded tracks open from disk instantly; podcasts stream from
    // their publisher URL with no resolve to hide. Only YouTube tracks
    // pay the resolve + googlevideo open this preload exists to hide.
    if (!next || !isYoutubeTrack(next) || offlineManager.isTrackDownloaded(next.id)) {
      this.nativePreload = null;
      return;
    }
    if (this.nativePreload?.trackId === next.id
      && (!this.nativePreload.failedAt || Date.now() - this.nativePreload.failedAt < 60_000)) {
      return; // already preloaded/preparing, or failed moments ago
    }
    const job = { trackId: next.id, failedAt: 0 };
    this.nativePreload = job;
    void (async () => {
      try {
        const resolved = await resolveTrackStream(next);
        if (!resolved || this.nativePreload !== job) return; // superseded
        await SonoraAudio.preloadNext({
          url: resolved.url,
          id: next.id,
          title: next.title,
          artist: next.artist,
          album: next.album,
          duration: next.duration || resolved.durationSeconds || undefined,
          contentLength: resolved.contentLength || undefined,
          mimeType: resolved.mimeType,
        });
      } catch {
        if (this.nativePreload === job) job.failedAt = Date.now();
      }
    })();
  }

  /** Buffer one upcoming stream while audio keeps the iOS PWA active.
   * A complete validated MP3 avoids opening a fresh live recorder/decoder at EOF.
   * Memory only: never marked downloaded or saved to the user's offline library. */
  private prepareNextStream(requestedTrack?: Track): void {
    if (LOCAL_ONLY) { this.prepareNextNative(requestedTrack); return; }
    if (this.previewSession) return;
    if (!requestedTrack && !this.state.currentTrack) return;
    const next = requestedTrack ?? (this.state.repeatMode === 'one' ? undefined : this.selectNext()?.item.track);
    audioCache.setNext(next);
    const matches = (entry: { id: string; duration: number }) => next && entry.id === next.id && entry.duration === next.duration;
    if (this.preparedNext && !matches(this.preparedNext)) {
      URL.revokeObjectURL(this.preparedNext.url); this.preparedNext = null;
    }
    if (this.preparingNext && !matches(this.preparingNext)) {
      this.preparingNext.controller.abort(); this.preparingNext = null;
    }
    if (next&&!this.canPlayOffline(next))return;
    if (!next || (this.previousBuffered && matches(this.previousBuffered)) || this.preparedNext || this.preparingNext) return;
    const isDownloaded = offlineManager.isTrackDownloaded(next.id);
    if (!isDownloaded) return;
    if (!isIOS() || !requestedTrack && !this.state.isPlaying) return;
    const job = { id: next.id, duration: next.duration, controller: new AbortController(), promise: Promise.resolve() };
    this.preparingNext = job;
    const timeout = setTimeout(() => job.controller.abort(), 30_000);
    job.promise = (async () => {
      const blob = await offlineManager.audioStorage.get(next.id);
      job.controller.signal.throwIfAborted();
      if (!blob) throw new Error('Downloaded audio is missing');
      // Check the duration on the real player when this source starts. A
      // second audio element here can steal the iOS lock-screen session.
      job.controller.signal.throwIfAborted();
      this.preparedNext = { id: next.id, duration: next.duration, url: URL.createObjectURL(blob), source: isDownloaded ? 'local' : 'cloud' };
      reportMediaControls('prepared', { source: isDownloaded ? 'local' : 'cloud' });
    })().catch(error => {
      if (!job.controller.signal.aborted) reportMediaControls('prepare-failed', { error: error instanceof Error ? error.name : 'Error' });
      // Preflight failures retain normal playback/download error handling.
    }).finally(() => { clearTimeout(timeout); if (this.preparingNext === job) this.preparingNext = null; });
  }

  /**
   * Load and play a specific track
   */
  private together: {
    canControl: () => boolean;
    prepare: (track: Track, position: number) => string;
    pause: (track: Track | null, position: number) => void;
    start: (key: string, signal: AbortSignal) => Promise<void>;
  } | null = null;
  private togetherKey: string | null = null;
  private togetherStart: Promise<void> | null = null;
  private togetherBarrier: AbortController | null = null;

  public setTogether(session: PlayerEngine['together']) {
    if (!session && this.togetherKey) this.pause({hard:true, together:true});
    this.together = session;
    if (!session) this.audio.playbackRate = 1;
    if (session) {
      this.cancelCrossfade();
      this.endSilentPause();
    }
    this.setupMediaSession(true);
  }

  public primeTogether() {
    this.equalizer.prime();
    if (!this.audio.paused || (this.audio.src && !this.audio.error && !this.audio.ended)) return;
    // Unlock the same media element in the Join/Invite gesture.
    const audio = this.audio;
    const silence = 'data:audio/wav;base64,UklGRiUAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQEAAACA';
    audio.src = silence;
    void audio.play().catch(() => {});
  }

  public prepareTogether(track: Track, position: number, key: string, resetQueue = false) {
    void this.loadTrack(track, resetQueue ? [track] : undefined, position, false, true, false, undefined, key);
  }

  public pauseTogether(track?: Track, position = 0) {
    this.pause({hard:true, together:true});
    if (!track) return;
    const changedTrack = track.id !== this.state.currentTrack?.id;
    if (changedTrack) {
      this.loadController?.abort();
      this.sourceAssigned = false;
      this.state.currentTrack = track;
      this.state.duration = track.duration;
      this.state.bufferedTime = 0;
      this.state.playlistId = null;
      this.state.error = null;
      this.updateMediaSessionMetadata(track);
    }
    this.pendingSeek = position;
    this.state.currentTime = position;
    this.updateMediaSessionPosition();
    this.notifyState();
  }
  public togetherPosition() { return this.sourceAssigned ? this.sourceOffset + this.audio.currentTime : this.state.currentTime; }

  private retainedRoomAudio(track: Track, position: number) {
    if (track.id !== this.state.currentTrack?.id || !this.sourceAssigned || !this.loadController ||
        this.loadController.signal.aborted || this.audio.error || this.audio.readyState < 1) return false;
    const target = position - this.sourceOffset;
    if (target < 0) return false;
    if (!this.isLiveCapture()) return true;
    return this.bufferedAt(target, .15);
  }

  private bufferedAt(position: number, ahead: number) {
    const {buffered} = this.audio;
    const end = Number.isFinite(this.audio.duration) ? Math.min(position + ahead, this.audio.duration - .05) : position + ahead;
    for (let i = 0; i < buffered.length; i++) {
      if (buffered.start(i) <= position + .05 && buffered.end(i) >= end) return true;
    }
    return false;
  }

  private stageRoomAudio(position: number) {
    this.sampleListening(true);
    this.audio.pause();
    this.audio.playbackRate = 1;
    this.state.isPlaying = false;
    this.state.isLoading = true;
    this.state.error = null;
    this.wantsPlayback = true;
    this.state.currentTime = position;
    this.pendingSeek = null;
    this.nativeSeekOnMetadata = 0;
    this.nativeSeekTarget = null;
    this.clearLoadingTimeout();
    this.armLoadingTimeout();
    this.notifyState();
    if (Math.abs(this.togetherPosition() - position) > .10 || this.audio.seeking) {
      this.seekNative(position - this.sourceOffset);
    }
    return this.startTogetherAudio(this.audio);
  }

  public togetherNeedsBuffer() {
    return this.state.error !== null || this.audio.readyState < 3 || this.audio.paused;
  }

  public correctTogetherPosition(target: number) {
    if (!this.together || this.audio.paused || this.audio.seeking || this.audio.readyState < 3) return;
    const drift = target - this.togetherPosition();
    const local = target - this.sourceOffset;
    if (Math.abs(drift) > 1.25 && this.bufferedAt(local, .65)) {
      this.audio.currentTime = local;
      this.audio.playbackRate = 1;
      return;
    }
    this.audio.playbackRate = Math.abs(drift) < .16 ? 1 : Math.max(.94, Math.min(1.06, 1 + drift * .07));
  }

  private async startTogetherAudio(audio: HTMLAudioElement) {
    const key = this.togetherKey;
    const session = this.together;
    const signal = this.togetherBarrier?.signal;
    if (!key || !session || !signal) return audio.play();
    if (this.togetherStart) return this.togetherStart;
    this.togetherStart = (async () => {
      while (audio.readyState < 3 || audio.seeking || this.nativeSeekTarget !== null ||
          (audio.buffered.length ? !this.bufferedAt(audio.currentTime, 1.2) : audio.readyState < 4)) {
        await new Promise(resolve => setTimeout(resolve, 100));
        signal.throwIfAborted();
        if (key !== this.togetherKey || !this.wantsPlayback) return;
      }
      this.clearLoadingTimeout();
      await session.start(key, signal);
      signal.throwIfAborted();
      if (key !== this.togetherKey || !this.wantsPlayback) return;
      this.togetherKey = null;
      audio.playbackRate = 1;
      this.armLoadingTimeout();
      await audio.play();
    })();
    return this.togetherStart;
  }

  public async playTrack(track: Track, newQueue?: Track[], shuffle?: boolean): Promise<void> {
    if (this.together && !this.together.canControl()) return;
    if(!this.canPlayOffline(track))return;
    this.state.playlistId = null;
    // Collection plays (e.g. album Play/Shuffle) declare their mode so the
    // global shuffle state — and every shuffle control — stays truthful.
    // Set before loadTrack so setQueue shuffles upcoming tracks while
    // contextIndex keeps the collection's own order for toggling back off.
    if (shuffle !== undefined) {
      this.state.shuffle = shuffle;
      void dbService.setSetting('player_shuffle', shuffle);
    }
    if (this.previewSession) void this.stopPreview(false);
    await this.loadTrack(track, newQueue, 0, false, false, track.source === 'podcast');
    await this.queuePersistence;
  }

  private async loadTrack(track: Track, newQueue?: Track[], offset = 0, recovery = false, continueListen = recovery, resumePodcast = false,
    transition?: { candidate: CrossfadeCandidate; end: number }, roomKey?: string): Promise<void> {
    if (this.together && !roomKey && !this.together.canControl()) return;
    if (this.together && !isYoutubeTrack(track)) {
      notify('Choose a Sonora music track to play together.', true);
      return;
    }
    if (!transition) this.cancelCrossfade();
    // The starting track gets all download bandwidth until it is playing.
    if (!transition) beginPlaybackPriority(track.id);
    if (!hasAccountAccess()) { this.pause({hard:true}); return; }
    if (!this.canPlayOffline(track)) return;
    this.togetherBarrier?.abort();
    this.togetherStart = null;
    this.togetherKey = roomKey ?? this.together?.prepare(track, offset) ?? null;
    if (this.together) {
      const barrier = new AbortController();
      this.togetherBarrier = barrier;
      if (!newQueue && this.retainedRoomAudio(track, offset)) {
        try { await this.stageRoomAudio(offset); }
        catch (error) {
          if (!barrier.signal.aborted) this.failPlayback(error instanceof Error ? error.message : 'Couldn’t resume shared playback.');
        }
        return;
      }
      this.audio.pause();
    }
    this.configureNativeAudioSession();
    // Prime in the Play gesture, before account or audio storage awaits.
    this.primeSilentContext();
    const podcast = track.source === 'podcast';
    if (!podcast) this.equalizer.prime();
    const intent = ++this.loadIntent;
    this.authorizingLoad = true;
    let allowed: boolean;
    try { allowed = !!this.together || !!transition || await authorizeSharedPlayback(); }
    finally { if (intent === this.loadIntent) this.authorizingLoad = false; }
    if (intent !== this.loadIntent) return;
    if (!allowed) { this.pause({hard:true}); return; }
    this.scrubPause = null;
    this.nativeSeekTarget = null;
    this.nativeSeekResumeAt = null;
    this.nativeOnlineStream = false;
    this.streamSeekSource = null;
    this.streamSeekPosition = null;
    this.seekHandoff = recovery && (offset > 0 || this.seekHandoff) && track.id === this.state.currentTrack?.id;
    if (resumePodcast) {
      const saved = await dbService.getSetting('podcast:position:' + track.id, 0).catch(() => 0);
      if (intent !== this.loadIntent) return;
      if (saved >= 5 && (!track.duration || saved < track.duration - 5)) offset = saved;
    }
    this.sampleListening(true);
    if (!this.previewSession && (!continueListen || this.listening?.checkpoint.trackId !== track.id)) {
      this.listening = RecapListening.start(track.id);
    }
    if (this.silentPause) this.endSilentPause();
    const resumeSource=this.resumeBuffer?.id===track.id&&this.resumeBuffer.duration===track.duration?this.resumeBuffer:null;
    if(resumeSource)this.resumeBuffer=null;
    else if(this.resumeBuffer){URL.revokeObjectURL(this.resumeBuffer.url);this.resumeBuffer=null;}
    const retainedSource = resumeSource || (this.previousBuffered?.id === track.id && this.previousBuffered.duration === track.duration
      ? this.previousBuffered : null);
    if (retainedSource===this.previousBuffered) this.previousBuffered = null;
    this.pausedAt=null;
    const previousTrack = this.state.currentTrack;
    const previousSource = this.state.playbackSource;
    const previousOffset = this.sourceOffset;
    this.clearLoadingTimeout();
    this.loadController?.abort();
    const controller = new AbortController();
    this.loadController = controller;
    this.sourceAssigned = false;
    this.validatePreparedLocal = false;
    this.offlineRangeFallback = null;
    if (this.restoredPlayAction) {
      if (this.awaitingNativeStart && !remoteMediaSessionActive()) {
        try { navigator.mediaSession.setActionHandler('play', null); } catch {}
      }
      this.restoredPlayAction = false;
    }
    this.setupMediaSession();
    // iOS grants background playback to the audio element the user started.
    // Replacing that element per song loses its playback permission/session.
    // Desktop browsers retain isolated elements for protection from stale events.
    const previousAudio = this.audio;
    this.audioListeners.abort();
    if (transition) {
      this.audio = transition.candidate.audio;
      this.keepCrossfadeTail(previousAudio, this.currentObjectUrl, transition.end);
      this.currentObjectUrl = transition.candidate.url;
    } else if ((!isIOS() && !this.together) || this.equalizer.needsNativeElement(previousAudio, podcast)) {
      previousAudio.pause();
      this.audio = createAudioElement();
      previousAudio.removeAttribute('src');
      previousAudio.load();
      if (previousAudio instanceof HTMLAudioElement) previousAudio.remove();
    }
    if (isIOS() && this.audio instanceof HTMLAudioElement && !this.audio.isConnected) {
      this.audio.hidden = true;
      this.audio.dataset.sonoraPlayer = 'true';
      this.audio.setAttribute('playsinline', '');
      document.body.append(this.audio);
    }
    this.muteForSeek(this.seekHandoff || (continueListen || resumePodcast) && offset > 0);
    this.audio.preload = 'auto';
    this.audio.playbackRate = 1;
    this.audio.volume = this.state.isMuted ? 0 : this.state.volume;
    this.equalizer.useElement(podcast ? null : this.audio, transition ? previousAudio : undefined);
    this.setupAudioListeners();
    this.state.isPlaying = false;
    if (!this.previewSession) {
      if (newQueue && newQueue.length > 0) {
        this.setQueue(newQueue, track);
      } else if (this.queue.length === 0) {
        this.setQueue([track], track);
      } else if (this.queue[this.currentQueueIndex]?.track.id !== track.id) {
        const index = this.queue.findIndex(item => item.track.id === track.id);
        if (index >= 0) this.currentQueueIndex = index;
        else {
          // Playing a standalone discovery result must not leave the cursor on an unrelated song.
          this.queue = [...this.queue.slice(0, this.currentQueueIndex + 1), {track, queueId: queueUuid()}, ...this.queue.slice(this.currentQueueIndex + 1)];
          this.currentQueueIndex++;
        }
      }
    }
    this.state.currentTrack = track;
    if (!this.previewSession) { this.notifyQueue(); void audioCache.played(track); }

    this.state.isLoading = !transition;
    this.sourceOffset = isYoutubeTrack(track) ? offset : 0;
    this.nativeSeekOnMetadata = isYoutubeTrack(track) ? 0 : offset;
    this.pendingSeek = null;
    this.wantsPlayback = true;
    this.state.currentTime = transition ? this.audio.currentTime : offset;
    this.persistPosition(true);
    this.state.duration = this.previewSession ? Math.min(track.duration || 30, this.previewSession.clip ? 12.3 : 30) : track.duration || 0;
    this.state.bufferedTime = 0;
    this.state.error = null;
    if (!recovery) this.retryCount = 0;
    if (transition) {
      this.currentLoadStartedAt = 0;
      this.sourceAssigned = true;
      this.nativeOnlineStream = isIOS() && !transition.candidate.url && isYoutubeTrack(track);
      this.state.playbackSource = transition.candidate.url ? 'local' : 'cloud';
      this.state.isPlaying = true;
      if (!this.hasLocalCatalogDuration()) this.recordDuration();
      this.sampleListening();
      this.updateMediaSessionMetadata(track);
      this.setupMediaSession();
      this.updateMediaSessionPosition();
      this.notifyState();
      return;
    }
    this.currentLoadStartedAt = perfNow();beginPlaybackTiming();
    this.armLoadingTimeout();
    this.notifyState();

    // Keep the native title attached to the audible source during buffering.
    if (!isIOS()) this.updateMediaSessionMetadata(track);

    // Clean previous object URL if any
    if (this.currentObjectUrl) {
      if (isIOS() && previousTrack && previousOffset === 0) {
        if (this.previousBuffered && this.previousBuffered.url !== this.currentObjectUrl) URL.revokeObjectURL(this.previousBuffered.url);
        this.previousBuffered = { id: previousTrack.id, duration: previousTrack.duration, url: this.currentObjectUrl, source: previousSource };
      } else URL.revokeObjectURL(this.currentObjectUrl);
      this.currentObjectUrl = null;
    }

    try {
      // A lock-screen skip may arrive before prebuffering finishes. Join that
      // preparation instead of opening a competing live stream that stays silent
      // in the background. Rapid skips are guarded by the current load controller.
      if (!LOCAL_ONLY && !this.previewSession?.clip && !this.together && isIOS() && !(recovery && previousTrack?.id === track.id)
        && !retainedSource
        && (document.visibilityState === 'hidden' || this.preparingNext?.id === track.id)) {
        this.prepareNextStream(track);
        const pending = this.preparingNext;
        if (pending?.id === track.id) {
          // Do not drop an audible iOS session merely to await a new source.
          // The current song continues briefly until its replacement is ready.
          if (this.audio.paused) this.updateMediaSessionPlaybackState('paused');
          reportMediaControls('handoff', { source: offlineManager.isTrackDownloaded(track.id) ? 'local' : 'cloud', prepared: 'waiting', visibility: document.visibilityState });
          await pending.promise;
          controller.signal.throwIfAborted();
          if (!this.wantsPlayback) return;
        }
        if (document.visibilityState === 'hidden' && this.preparedNext?.id !== track.id && !offlineManager.isTrackDownloaded(track.id)) {
          throw new Error('This song could not be buffered for background playback. Open Sonora to retry.');
        }
      }
      // Start the prepared stream synchronously in the native ended/skip event.
      const prepared = this.previewSession?.clip ? undefined : retainedSource || this.preparedNext;
      if (prepared?.id === track.id && prepared.duration === track.duration) {
        if (prepared === this.previousBuffered) this.previousBuffered = null;
        if (prepared === this.preparedNext) this.preparedNext = null;
        this.currentObjectUrl = prepared.url;
        this.state.playbackSource = prepared.source;
        this.sourceOffset = 0;
        this.nativeSeekOnMetadata = offset;
        this.sourceAssigned = true;
        this.validatePreparedLocal = prepared.source === 'local';
        this.audio.src = prepared.url;
        if (isIOS()) this.updateMediaSessionMetadata(track);
        this.updateMediaSessionPosition();
        reportMediaControls('handoff', { source: prepared.source, prepared: 'yes', visibility: document.visibilityState });
        if (this.nativeSeekOnMetadata > 0) return;
        const playing = this.startTogetherAudio(this.audio);
        await playing;
        if (controller.signal.aborted) return;
        if (this.wantsPlayback && !this.audio.paused) {
          this.state.isPlaying = true;
          this.setupMediaSession();
        }
        this.notifyState();
        return;
      }
      reportMediaControls('handoff', { source: offlineManager.isTrackDownloaded(track.id) ? 'local' : 'cloud', prepared: 'no', visibility: document.visibilityState });
      // Check if we have the track downloaded locally in IndexedDB
      const isDownloaded = offlineManager.isTrackDownloaded(track.id);
      if (isDownloaded && LOCAL_ONLY) {
        // Play the sandbox .m4a in place (native plugin path or
        // convertFileSrc URL) instead of loading bytes into a Blob.
        const fileUrl = await offlineManager.audioStorage.getPlaybackUrl(track.id);
        controller.signal.throwIfAborted();
        if (fileUrl && !fileUrl.startsWith('blob:')) {
          this.currentObjectUrl = fileUrl;
          this.state.playbackSource = 'local';
          this.sourceOffset = 0;
          this.nativeSeekOnMetadata = offset;
          this.sourceAssigned = true;
          this.audio.src = fileUrl;
          this.updateMediaSessionMetadata(track);
          if (!this.wantsPlayback || this.nativeSeekOnMetadata > 0) return;
          await this.startTogetherAudio(this.audio);
          if (controller.signal.aborted) return;
          this.notifyState();
          return;
        }
      }
      if (isDownloaded) {
        const localBlob = await offlineManager.audioStorage.get(track.id);
        controller.signal.throwIfAborted();
        if (localBlob) {
          const playable = await offlineManager.validateLocalAudio(track, localBlob, controller.signal, !isIOS());
          controller.signal.throwIfAborted();
          const ranged = isIOS() && !this.together && !this.previewSession ? await offlineAudioRangeURL(track.id) : undefined;
          controller.signal.throwIfAborted();
          const objectUrl = ranged ?? URL.createObjectURL(playable);
          this.offlineRangeFallback = ranged ? {source:ranged,blob:playable} : null;
          this.currentObjectUrl = objectUrl;
          this.state.playbackSource = 'local';
          this.sourceOffset = 0;
          this.nativeSeekOnMetadata = offset;
          this.sourceAssigned = true;
          this.audio.src = objectUrl;
          if (isIOS()) this.updateMediaSessionMetadata(track);
          if (!this.wantsPlayback || this.nativeSeekOnMetadata > 0) return;
          try { await this.startTogetherAudio(this.audio); }
          catch (error) {
            if (ranged && (this.audio.src !== ranged || this.useOfflineBlobFallback())) return;
            throw error;
          }
          if (controller.signal.aborted) return;
          this.notifyState();
          return;
        }
      }

      // If offline and track not downloaded, reject
      if (!isServerOnline()) {
        throw new Error('This track is not downloaded for offline playback.');
      }

      this.state.playbackSource = 'cloud';
      if (this.previewSession?.clip) {
        const {url, blob} = this.previewSession.clip;
        this.sourceOffset = 0;
        this.sourceAssigned = true;
        if (blob) this.currentObjectUrl = URL.createObjectURL(blob);
        this.audio.src = this.currentObjectUrl ?? url;
        if (isIOS()) this.updateMediaSessionMetadata(track);
      } else if (isYoutubeTrack(track)) {
        this.nativeOnlineStream = LOCAL_ONLY || isIOS() || !!this.together;
        playbackTiming('assign_src', this.audio);
        if (LOCAL_ONLY) {
          // Resolve the googlevideo m4a on-device, then hand the URL to
          // the native plugin (or WKWebView <audio> until it lands).
          // Usually a resolver-cache hit: play hints and next-track
          // preload resolve ahead of the tap. Prime the native source
          // meta (id/contentLength/mimeType) so the plugin's
          // bounded-range loader and preload promotion can match it.
          this.sourceOffset = 0;
          this.nativeSeekOnMetadata = this.pendingSeek ?? offset;
          this.pendingSeek = null;
          const resolved = await resolveTrackStream(track, controller.signal);
          controller.signal.throwIfAborted();
          if (!resolved) throw new Error('Could not resolve audio stream');
          primeNativeSource(resolved.url, {
            id: track.id,
            title: track.title,
            artist: track.artist,
            album: track.album,
            duration: track.duration || resolved.durationSeconds || undefined,
            contentLength: resolved.contentLength || undefined,
            mimeType: resolved.mimeType,
          });
          this.sourceAssigned = true;
          this.audio.src = resolved.url;
        } else if (this.nativeOnlineStream) {
          this.sourceAssigned = true;
          this.sourceOffset = 0;
          this.nativeSeekOnMetadata = this.pendingSeek ?? offset;
          this.pendingSeek = null;
          this.audio.src = youtubeNativeStreamUrl(track);
        } else {
          this.sourceAssigned = true;
          const seekQuery = this.seekHandoff ? '&seekRevision=' + (++this.seekRevision) : '';
          this.audio.src = youtubeStreamUrl(track, offset) + seekQuery;
          if (seekQuery) {
            this.streamSeekSource = this.audio.src;
            this.streamSeekPosition = offset;
          }
        }
        if (isIOS()) this.updateMediaSessionMetadata(track);
        logPerf('youtube stream src assigned', this.currentLoadStartedAt, { trackId: track.id });
      } else if (track.source === 'podcast' && track.mediaUrl && /^https:\/\//i.test(track.mediaUrl)) {
        this.sourceAssigned = true;
        this.audio.src = track.mediaUrl;
        if (isIOS()) this.updateMediaSessionMetadata(track);
      } else {
        throw new Error('Search for this song again to stream it.');
      }
      if (!this.wantsPlayback || this.streamSeekSource || this.nativeSeekOnMetadata > 0) return;
      await this.startTogetherAudio(this.audio);
      if (controller.signal.aborted) return;
      this.notifyState();
    } catch (err: any) {
      if (controller.signal.aborted || (err.name === 'AbortError' && (this.together || !this.wantsPlayback))) return;
      if (this.seekHandoff && isYoutubeTrack(track)) {
        this.failPlayback('The stream couldn’t resume here. Press Play to retry from this position.');
        return;
      }
      if (isYoutubeTrack(track) && err.name === 'NotSupportedError') {
        err = new Error('YouTube audio could not be loaded or decoded. Press Play to retry.');
      }
      reportMediaControls('play-error', { error: err.name || 'Error' });
      console.error('Error starting playback:', err);
      this.failPlayback(err.name === 'NotAllowedError'
        ? 'Audio is ready. Press Play to start.'
        : err.message || 'This audio file could not be played.');
    }
  }

  private useOfflineBlobFallback(): boolean {
    const entry = this.offlineRangeFallback;
    if (!entry || this.audio.src !== entry.source || this.loadController?.signal.aborted) return false;
    this.offlineRangeFallback = null;
    const audio = this.audio;
    const controller = this.loadController;
    const position = this.nativeSeekOnMetadata || this.nativeSeekTarget || this.state.currentTime;
    this.nativeSeekTarget = null;
    this.nativeSeekOnMetadata = position;
    this.currentObjectUrl = URL.createObjectURL(entry.blob);
    audio.src = this.currentObjectUrl;
    if (this.wantsPlayback && !position) void audio.play().catch(() => {
      if (this.audio === audio && this.loadController === controller && !controller?.signal.aborted) void this.handlePlaybackError();
    });
    return true;
  }

  private async handlePlaybackError(): Promise<void> {
    const track = this.state.currentTrack;
    const audio = this.audio;
    const controller = this.loadController;
    if (!track || !controller || controller.signal.aborted) return;
    if (this.useOfflineBlobFallback()) return;
    if (this.nativeOnlineStream) playbackTiming('native_error', audio, this.nativeSeekTarget ?? undefined);
    if(audio.error?.code===2)void checkServerConnection();
    if (this.streamSeekPosition !== null && this.wantsPlayback) {
      this.recoverStreamSeek(Math.max(this.streamSeekPosition, this.state.currentTime));
      return;
    }
    // Retry one transient failure before surfacing an error: native iOS
    // streams fail with a generic media error when the server's first
    // attempt times out upstream, and a fresh request usually succeeds.
    if (((!this.nativeOnlineStream && audio.error?.code === 2) || this.nativeOnlineStream)
      && isServerOnline() && this.wantsPlayback && this.retryCount === 0 && this.state.playbackSource === 'cloud' && isYoutubeTrack(track)) {
      this.retryCount++;
      this.state.isLoading = true;
      this.armLoadingTimeout();
      this.notifyState();
      if (isYoutubeTrack(track)) {
        if (LOCAL_ONLY) {
          // 403/410 policy: cached googlevideo URL is IP-bound/expired —
          // invalidate and re-resolve once, resuming at this position.
          const { invalidateResolvedStream } = await import('../innertube/resolver.js');
          invalidateResolvedStream(youtubeVideoId(track));
        }
        void this.loadTrack(track, undefined, this.state.currentTime, true);
        return;
      }
    }
    if (this.state.playbackSource === 'local') {
      this.failPlayback('This downloaded audio could not be played on this device.');
      return;
    }
    this.failPlayback(isYoutubeTrack(track)
      ? 'YouTube audio playback failed. Press Play to try again.'
      : 'This audio file could not be played. Press Play to retry or choose another track.');
  }

  public getSharedQueueContext(){
    return {manualBase:this.manualBase,playlistProfileId:this.state.playlistProfileId,
      listening:this.listening&&this.listening.checkpoint.trackId===this.state.currentTrack?.id?{...this.listening.checkpoint}:undefined};
  }
  public async receiveSharedPlayback(value:{track:Track;queue:Track[];position:number;playing:boolean;playlistId?:string|null;shuffle?:boolean;repeatMode?:RepeatMode;items?:QueueItem[];queueIndex?:number;manualBase?:QueueItem[]|null;playlistProfileId?:string|null;listening?:ListeningCheckpoint}):Promise<void>{
    if(!hasAccountAccess())return;
    this.pause({hard:true});this.state.playlistId=value.playlistId||null;this.state.playlistProfileId=value.playlistProfileId||null;
    this.state.shuffle=value.shuffle??false;this.state.repeatMode=value.repeatMode||'off';
    const listening=readListeningCheckpoint(value.listening,value.track.id);
    this.listening=listening?new RecapListening(listening):RecapListening.start(value.track.id);
    if(value.playing){await this.loadTrack(value.track,value.queue,value.position,false,true);if(value.items?.length){this.manualBase=value.manualBase||null;this.queue=value.items;this.currentQueueIndex=Math.max(0,Math.min(value.queueIndex||0,this.queue.length-1));this.notifyQueue();this.persistQueue();}return;}
    this.loadController?.abort();this.sourceAssigned=false;this.state.currentTrack=value.track;this.state.currentTime=value.position;this.state.duration=value.track.duration;this.pendingSeek=value.position;this.setQueue(value.queue,value.track);if(value.items?.length){this.manualBase=value.manualBase||null;this.queue=value.items;this.currentQueueIndex=value.queueIndex||0;this.notifyQueue();this.persistQueue();}this.updateMediaSessionMetadata(value.track);this.notifyState();
  }
  public async play(): Promise<void> {
    if (this.together && !this.togetherKey) {
      if (!this.together.canControl() || this.state.isPlaying) return;
      const track = this.state.currentTrack ?? this.queue[0]?.track;
      if (track) await this.loadTrack(track, undefined, this.state.currentTime, false, true);
      return;
    }
    if(!hasAccountAccess()){this.pause({hard:true});return;}
    if ((navigator as any).audioSession?.state === 'interrupted') return;
    this.equalizer.prime();
    if (this.audio.ended && this.state.currentTrack && !this.previewSession) {
      this.listening = RecapListening.start(this.state.currentTrack.id);
    }
    if (this.state.currentTrack && !this.canPlayOffline(this.state.currentTrack)) {
      if (this.seekHandoff || this.pendingSeek !== null || this.streamSeekPosition !== null) {
        this.failPlayback('Connection lost while seeking. Press Play to retry from this position.');
      } else this.next();
      return;
    }
    if (this.silentPause) {
      const context = this.silentContext;
      this.endSilentPause();
      // Explicit Play can re-arm a context iOS left suspended. The song's
      // native Play proceeds independently of Web Audio.
      if (context && context.state !== 'running') void context.resume().catch(() => {});
    }
    if (this.scrubPause) return;
    if(this.sourceAssigned&&!this.streamSeekSource&&this.nativeSeekTarget===null&&!this.nativeSeekOnMetadata&&!this.audio.paused&&!this.audio.ended&&!this.audio.error&&(this.state.isPlaying||this.audio.readyState>=3)){this.wantsPlayback=true;this.state.isPlaying=true;this.state.isLoading=false;this.state.error=null;this.clearLoadingTimeout();this.syncMediaSessionPlaybackState(true);this.notifyState();return;}
    this.configureNativeAudioSession();
    if (this.state.currentTrack || this.queue.length) this.primeSilentContext();
    this.setupMediaSession();
    this.state.error = null;
    this.wantsPlayback = true;
    if (this.sourceAssigned && (this.streamSeekSource || this.nativeSeekTarget !== null || this.nativeSeekOnMetadata > 0)) {
      this.state.isLoading = true;
      this.armLoadingTimeout();
      this.notifyState();
      return;
    }
    // A second lock-screen Play while buffering must not resume the old source.
    if (this.state.isLoading && !this.sourceAssigned && !this.loadController?.signal.aborted) return;
    if (this.state.currentTrack) {
      // Elapsed pause time alone does not mean the attached source expired.
      // Resume it in the remote-command turn: a reload can await suspended IDB
      // work before reaching native play. Recover only a missing/failed source,
      // or use a complete resume buffer that is already available synchronously.
      if(isIOS()&&(this.nativeOnlineStream||this.isLiveCapture())&&this.pausedAt!==null&&Date.now()-this.pausedAt>=30_000
        && (!this.sourceAssigned || !this.audio.src || this.audio.error || this.loadController?.signal.aborted
          || (this.resumeBuffer?.id===this.state.currentTrack.id&&this.resumeBuffer.duration===this.state.currentTrack.duration))){
        const position=this.pendingSeek??this.state.currentTime;
        await this.loadTrack(this.state.currentTrack,undefined,position,true);return;
      }
      if (this.pendingSeek !== null) {
        this.seekHandoff = true;
        this.retryCount = 0;
        await this.loadTrack(this.state.currentTrack, undefined, this.pendingSeek, true);
        return;
      }
      if (!this.audio.src || this.audio.error || this.loadController?.signal.aborted) {
        await this.loadTrack(this.state.currentTrack, undefined, this.state.currentTime, false, true);
      } else {
        const audio = this.audio;
        const controller = this.loadController;
        try {
          this.state.isLoading = true;
          this.armLoadingTimeout();
          this.notifyState();
          if(!this.wantsPlayback)return;
          await this.startTogetherAudio(audio);
        } catch (err: any) {
          if (this.audio !== audio || controller?.signal.aborted || (err.name === 'AbortError' && (this.together || !this.wantsPlayback))) return;
          if (this.streamSeekPosition !== null && this.wantsPlayback && err.name !== 'NotAllowedError') {
            this.recoverStreamSeek(Math.max(this.streamSeekPosition, this.state.currentTime));
            return;
          }
          this.failPlayback(err.name === 'NotAllowedError' ? 'Press Play to allow audio on this device.' : err.message || 'Playback could not start.');
        }
      }
    } else if (this.queue.length > 0) {
      await this.playTrack(this.queue[0].track);
    }
  }

  public pause(options?:{hard?:boolean; together?:boolean}): void {
    if (this.together && !options?.together && !options?.hard && !this.together.canControl()) return;
    // Pausing before playback starts ends the priority window.
    releasePlaybackPriority();
    this.togetherBarrier?.abort();
    this.togetherKey = null;
    this.togetherStart = null;
    this.audio.playbackRate = 1;
    this.cancelCrossfade();
    this.loadIntent++;
    this.authorizingLoad = false;
    this.scrubPause = null;
    this.seekHandoff = false;
    if (this.silentPause) {
      if (!options?.hard) {
        if (!this.audio.paused) this.audio.pause();
        return;
      }
      this.endSilentPause();
    }
    if (!options?.hard) this.activateMediaControls();
    if (!options?.hard && this.trySilentPause()) return;
    this.stopSilentContext();
    if (this.previewSession) { void this.stopPreview(false); return; }
    this.clearLoadingTimeout();
    const wasLoading = this.state.isLoading;
    this.pausedAt=Date.now();
    if(this.sourceAssigned&&this.pendingSeek===null&&this.nativeSeekTarget===null&&!this.nativeSeekOnMetadata&&Number.isFinite(this.audio.currentTime))this.state.currentTime=this.sourceOffset+this.audio.currentTime;
    this.sampleListening(true);
    this.persistPosition(true);
    this.wantsPlayback = false;
    this.state.isLoading = false;
    // No new source has been installed yet: invalidate the waiting load even
    // when the previous source was a buffered blob rather than a live capture.
    // Play then loads the selected song, instead of resuming the old source.
    if (!this.sourceAssigned) this.loadController?.abort();
    if (this.together && (this.nativeSeekTarget !== null || this.nativeSeekOnMetadata > 0)) {
      this.nativeSeekTarget = null;
      this.nativeSeekOnMetadata = 0;
      this.muteForSeek(false);
    }
    if (!this.together && this.isLiveCapture() && wasLoading) {
      // Cancel an in-flight audio request before it can finish starting.
      this.pendingSeek = this.state.currentTime;
      this.loadController?.abort();
      this.sourceAssigned = false;
      this.streamSeekSource = null;
      this.audio.removeAttribute('src');
      this.audio.load();
    }
    this.audio.pause();
    this.state.isPlaying = false;
    this.updateMediaSessionPlaybackState('paused');
    this.setupMediaSession();
    this.updateMediaSessionPosition();
    if (!this.together) this.prepareResumeBuffer();
    if (this.together && !options?.together && this.together.canControl()) this.together.pause(this.state.currentTrack, this.state.currentTime);
    this.notifyState();
  }

  public togglePlay(): void {
    if (this.state.isPlaying || this.state.isLoading) {
      this.pause();
    } else {
      this.play();
    }
  }

  private restartStreamAt(track: Track, position: number): void {
    if (!this.canPlayOffline(track)) {
      this.failPlayback('Connection lost while seeking. Press Play to retry from this position.');
      return;
    }
    this.seekHandoff = true;
    this.muteForSeek(true);
    this.loadController?.abort();
    this.sourceAssigned = false;
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    this.clearLoadingTimeout();
    this.state.isPlaying = false;
    this.state.isLoading = true;
    void this.loadTrack(track, undefined, position, true);
  }

  private recoverStreamSeek(position: number): void {
    const track = this.state.currentTrack;
    this.pendingSeek = position;
    this.state.currentTime = position;
    if (track && isServerOnline() && this.retryCount === 0) {
      this.retryCount++;
      this.restartStreamAt(track, position);
      this.notifyState();
      return;
    }
    this.failPlayback('The stream couldn’t resume here. Press Play to retry from this position.');
  }

  private seekFromMediaSession(seconds: number): void {
    if (!Number.isFinite(seconds)) return;
    if (this.together || !this.canUseNativeMediaTransport() || this.audio.readyState < 1 ||
        this.nativeSeekTarget !== null || this.nativeSeekOnMetadata > 0) {
      if (!this.silentPause && !this.state.isLoading) this.seek(seconds);
      return;
    }
    const duration = Number.isFinite(this.audio.duration) ? this.audio.duration : this.state.duration;
    if (!Number.isFinite(duration) || duration <= 0) return;
    const position = Math.max(0, Math.min(seconds, duration));
    this.sampleListening(true);
    this.cancelCrossfade();
    this.scrubPause = null;
    this.pendingSeek = null;
    this.muteForSeek(false);
    try {
      // Pausing an active iOS element here can suspend the lock-screen session
      // before a seeked callback has a chance to resume it.
      this.audio.currentTime = position;
      this.state.currentTime = position;
      this.persistPosition(true);
      if (this.silentPause) {
        this.silentClockSecond = -1;
        this.syncSilentPauseTransport();
      } else this.updateMediaSessionPosition();
      this.notifyState();
    } catch { /* The media element can become unseekable during a source change. */ }
  }

  public seek(timeInSeconds: number): void {
    if (this.together) {
      if (!this.together.canControl() || !Number.isFinite(timeInSeconds)) return;
      const track = this.state.currentTrack;
      const position = Math.max(0, Math.min(timeInSeconds, this.state.duration ? Math.max(0, this.state.duration - .2) : timeInSeconds));
      if (track && (this.wantsPlayback || this.state.isLoading)) void this.loadTrack(track, undefined, position, false, true);
      else if (track) {
        this.pendingSeek = position;
        this.state.currentTime = position;
        this.persistPosition(true);
        this.together.pause(track, position);
        this.notifyState();
      }
      return;
    }
    const track = this.state.currentTrack;
    if (!track || !Number.isFinite(timeInSeconds)) return;
    this.cancelCrossfade();
    this.sampleListening(true);
    this.scrubPause = null;
    const localPosition = timeInSeconds - this.sourceOffset;
    const live = this.isLiveCapture();
    const seekable = this.audio.seekable;
    const buffered = this.audio.buffered;
    const seekInPlace = live && seekable && buffered && [seekable, buffered].every(ranges =>
      Array.from({ length: ranges.length }, (_, index) => index).some(index => localPosition >= ranges.start(index) && localPosition < ranges.end(index) - .15));
    if ((live && !seekInPlace) || !this.sourceAssigned || localPosition < 0) {
      const offset = Math.max(0, Math.min(timeInSeconds, this.state.duration || timeInSeconds));
      this.pendingSeek = offset;
      this.state.currentTime = offset;
      this.state.bufferedTime = offset;
      this.persistPosition(true);
      const loadingNativeStream = !this.sourceAssigned && this.state.isLoading && isIOS()
        && isYoutubeTrack(track) && !offlineManager.isTrackDownloaded(track.id);
      if (this.wantsPlayback && !loadingNativeStream) {
        this.retryCount = 0;
        this.restartStreamAt(track, offset);
      }
      this.notifyState();
      return;
    }
    const duration = this.audio.duration;
    try {
      const clamped = Math.max(0, Math.min(localPosition, Number.isFinite(duration) && duration > 0 ? duration : localPosition));
      this.state.currentTime = this.sourceOffset + clamped;
      if (clamped > 0 && this.audio.readyState === 0) this.nativeSeekOnMetadata = clamped;
      else {
        this.nativeSeekOnMetadata = 0;
        this.seekNative(clamped);
      }
      this.persistPosition(true);
      this.notifyState();
    } catch {
      this.state.error = 'Seeking is not available until more of this stream is buffered.';
      this.notifyState();
    }
  }

  public setVolume(vol: number): void {
    const clamped = Math.max(0, Math.min(1, vol));
    this.audio.volume = clamped;
    if (this.fadeTail) this.fadeTail.audio.volume = clamped;
    if (this.fadeCandidate) this.fadeCandidate.audio.volume = clamped;
    this.state.volume = clamped;
    this.state.isMuted = clamped === 0;
    dbService.setSetting('player_volume', clamped);
    this.notifyState();
  }

  public toggleMute(): void {
    if (this.state.isMuted) {
      this.audio.volume = this.state.volume || 1.0;
      this.state.isMuted = false;
    } else {
      this.audio.volume = 0;
      this.state.isMuted = true;
    }
    if (this.fadeTail) this.fadeTail.audio.volume = this.audio.volume;
    if (this.fadeCandidate) this.fadeCandidate.audio.volume = this.audio.volume;
    this.notifyState();
  }

  public setRepeatMode(mode: RepeatMode): void {
    this.state.repeatMode = mode;
    if (mode === 'one') {
      this.discardCrossfadeCandidate();
      this.fadeAttempt = null;
    }
    this.prepareNextStream();
    dbService.setSetting('player_repeat', mode);
    this.notifyState();
  }

  public cycleRepeatMode(): void {
    const modes: RepeatMode[] = ['off', 'all', 'one'];
    const next = modes[(modes.indexOf(this.state.repeatMode) + 1) % modes.length];
    this.setRepeatMode(next);
  }

  private savePlaylistMode(id:string, shuffle:boolean, started=false):void {
    void dbService.mutatePlaylist(id, playlist=>({...playlist,playback:{...playlist.playback,shuffle},...(started?{lastPlayedAt:Date.now()}: {})})).then(()=>window.dispatchEvent(new Event('sonora:playlist-playback-changed'))).catch(error=>console.warn('Could not save playlist playback mode',error));
  }

  /** Select queue context and mode once, then use the existing native playback path. */
  public async playPlaylist(playlistId:string, tracks:Track[], shuffle:boolean, startTrack?:Track,profileId?:string):Promise<void> {
    if (this.together && !this.together.canControl()) return;
    if(!tracks.length)return;
    if(!isServerOnline()){tracks=tracks.filter(track=>this.canPlayOffline(track));if(!tracks.length||startTrack&&!this.canPlayOffline(startTrack))return;}
    if(this.previewSession)void this.stopPreview(false);
    const active=startTrack || tracks[shuffle?Math.floor(Math.random()*tracks.length):0];
    this.state.shuffle=shuffle;
    void dbService.setSetting('player_shuffle',shuffle);
    this.setQueue(tracks,active,playlistId);
    this.state.playlistProfileId=profileId??null;
    void dbService.setSetting('player_playlist_profile',profileId??null);
    if(!profileId)this.savePlaylistMode(playlistId,shuffle,true);
    this.notifyState();
    await this.loadTrack(active);
    await this.queuePersistence;
  }

  public setPlaylistOrder(playlistId: string, tracks: Track[]): void {
    if (this.state.playlistId !== playlistId || this.state.playlistProfileId) return;
    const rank = new Map(tracks.map((track, index) => [track.id, index]));
    const current = this.queue[this.currentQueueIndex];
    if (!current) return;
    const update = (item: QueueItem) => {
      const position = rank.get(item.track.id);
      const source = item.queueSource?.playlistId === playlistId ? { ...item.queueSource, tracks } : item.queueSource;
      if (item.originPlaylistId && item.originPlaylistId !== playlistId) return item;
      return { ...item, contextIndex: position, queueSource: source };
    };
    this.queue = this.queue.map(update);
    if (this.manualBase) this.manualBase = this.manualBase.map(update)
      .sort((a, b) => (a.contextIndex ?? Infinity) - (b.contextIndex ?? Infinity));
    if (!this.state.shuffle) this.restorePlaylistOrder();
    this.notifyQueue();
  }

  private restorePlaylistOrder(): boolean {
    const current = this.queue[this.currentQueueIndex];
    if (!this.state.playlistId || !current || current.contextIndex === undefined) return false;
    const upcoming = this.queue.slice(this.currentQueueIndex + 1);
    const manual = upcoming.filter(item => item.manual);
    const requested = new Set(manual.map(item => item.track.id));
    const otherSource = manual.at(-1)?.queueSource;
    const retarget = !!this.manualBase && !!otherSource && otherSource.playlistId !== this.state.playlistId;
    const candidates = retarget ? [...this.queue.slice(0, this.currentQueueIndex + 1), ...this.manualBase!] : this.queue;
    const ranked = candidates.filter(item => item.queueId !== current.queueId && !requested.has(item.track.id)
      && item.contextIndex !== undefined && (!item.originPlaylistId || item.originPlaylistId === this.state.playlistId))
      .sort((a, b) => a.contextIndex! - b.contextIndex!);
    const before = ranked.filter(item => item.contextIndex! < current.contextIndex!);
    const after = ranked.filter(item => item.contextIndex! > current.contextIndex!);
    const extras = upcoming.filter(item => !item.manual && item.contextIndex === undefined);
    if (retarget) {
      this.manualBase = after;
      this.queue = [...before, current, ...upcoming];
    } else {
      this.manualBase = null;
      this.queue = [...before, current, ...manual, ...after, ...extras];
    }
    this.currentQueueIndex = before.length;
    return true;
  }

  public toggleShuffle(): void {
    this.state.shuffle = !this.state.shuffle;
    void dbService.setSetting('player_shuffle', this.state.shuffle);
    if(this.state.playlistId)this.savePlaylistMode(this.state.playlistId,this.state.shuffle);
    if (!this.state.shuffle && this.restorePlaylistOrder()) { this.notifyQueue(); this.notifyState(); return; }
    // Toggling shuffle never restarts the collection: the current track
    // keeps playing and only the upcoming queue is reordered.
    const reordered = reorderQueueForShuffleToggle(this.queue, this.currentQueueIndex, this.state.shuffle);
    this.queue = reordered.queue;
    this.currentQueueIndex = reordered.cursor;
    this.notifyQueue(); this.notifyState();
  }

  private shuffleItems(items: QueueItem[]): void {
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }
  }

  private selectNext() {
    return selectNextQueueItem(this.queue, this.currentQueueIndex, this.state.repeatMode === 'all',
      this.state.shuffle, track => this.canPlayOffline(track));
  }

  public next(): void {
    if (this.together && !this.together.canControl()) return;
    if (this.previewSession) void this.stopPreview(false);
    if (!this.queue.length) return;
    if (this.currentQueueIndex + 1 >= this.queue.length) this.extendWithRecommendations();
    const next = this.selectNext();
    if (!next) {
      if (!isServerOnline() || this.state.repeatMode === 'all') this.pause();
      return;
    }
    this.queue = next.queue;
    void this.playQueueItem(next.item.queueId);
  }

  public previous(skipCurrent = false): void {
    if (this.together && !this.together.canControl()) return;
    if (this.previewSession) void this.stopPreview(false);
    if (!skipCurrent && this.state.currentTrack && this.canPlayOffline(this.state.currentTrack) && this.state.currentTime > 3) { this.seek(0); return; }
    if (!this.queue.length) return;
    let index = this.currentQueueIndex > 0 ? this.currentQueueIndex - 1
      : this.state.repeatMode === 'all' ? this.queue.length - 1 : 0;
    if(!isServerOnline()){let checked=0;while(checked<this.queue.length&&!this.canPlayOffline(this.queue[index].track)){index--;checked++;if(index<0){if(this.state.repeatMode!=='all')return;index=this.queue.length-1;}}if(!this.canPlayOffline(this.queue[index].track))return;}
    void this.playQueueItem(this.queue[index].queueId);
  }

  private moveQueueCursor(index: number) {
    this.currentQueueIndex = index;
    if(!this.queue.slice(index+1).some(item=>item.manual))this.manualBase=null;
    const origin=this.queue[index];
    if(origin.originPlaylistId){if(this.state.playlistId!==origin.originPlaylistId)this.state.playlistProfileId=null;this.state.playlistId=origin.originPlaylistId;this.state.shuffle=origin.originShuffle??false;void dbService.setSetting('player_shuffle',this.state.shuffle);}
  }

  public async playQueueItem(queueId: string): Promise<void> {
    if (this.together && !this.together.canControl()) return;
    if (this.previewSession) void this.stopPreview(false);
    const index = this.queue.findIndex(item => item.queueId === queueId);
    if (index < 0 || !this.canPlayOffline(this.queue[index].track)) return;
    this.moveQueueCursor(index);
    await this.loadTrack(this.queue[index].track);
    await this.queuePersistence;
  }

  private handleTrackEnded(): void {
    this.cancelCrossfade();
    if (this.previewSession) { void this.stopPreview(); return; }
    const track = this.state.currentTrack;
    this.sampleListening(true);
    reportMediaControls('ended', { queued: this.currentQueueIndex + 1 < this.queue.length ? 'yes' : 'no' });
    if (this.state.repeatMode === 'one' && track) {
      if (track) this.listening = RecapListening.start(track.id);
      if (this.together || this.isLiveCapture() || this.sourceOffset > 0) void this.loadTrack(track, undefined, 0, true);
      else { this.seek(0); void this.play(); }
      return;
    }
    if (this.currentQueueIndex + 1 >= this.queue.length) this.extendWithRecommendations();
    if (this.currentQueueIndex + 1 < this.queue.length || (this.state.repeatMode === 'all' && this.queue.length > 0)) {
      // Keep the native session active across the handoff instead of announcing
      // a pause before trying to start the next song in the background.
      this.next();
      return;
    }
    this.stopSilentContext();
    this.clearLoadingTimeout();
    this.state.isPlaying = false;
    this.state.isLoading = false;
    this.wantsPlayback = false;
    this.together?.pause(track, this.state.currentTime);
    this.setupMediaSession();
    this.updateMediaSessionPlaybackState('paused');
    this.notifyState();
  }

  // The queue is a timeline: played items, current item, manual requests, context.
  public setQueue(tracks: Track[], activeTrack?: Track, playlistId:string|null = null): void {
    this.state.playlistId = playlistId;
    this.state.playlistProfileId=null;
    this.manualBase = null;
    const manual = this.queue.slice(this.currentQueueIndex + 1).filter(item => item.manual);
    const seen = new Set<string>();
    this.queue = tracks.filter(track => { if (seen.has(track.id)) return false; seen.add(track.id); return true; })
      .map((track, contextIndex) => ({track, contextIndex, queueId: queueUuid()}));
    const activeId = activeTrack?.id ?? this.state.currentTrack?.id ?? tracks[0]?.id;
    this.currentQueueIndex = this.queue.findIndex(item => item.track.id === activeId);
    if (this.currentQueueIndex < 0 && this.queue.length) this.currentQueueIndex = 0;
    if (this.state.shuffle && this.currentQueueIndex >= 0) {
      const current = this.queue.splice(this.currentQueueIndex, 1)[0];
      this.shuffleItems(this.queue); this.queue.unshift(current); this.currentQueueIndex = 0;
    }
    const prefix = this.queue.slice(0, this.currentQueueIndex + 1);
    const future = this.queue.slice(this.currentQueueIndex + 1);
    const picks = manual.map(item => ({...item, contextIndex: future.find(next => next.track.id === item.track.id)?.contextIndex}));
    const requested = new Set(picks.map(item => item.track.id));
    this.queue = [...prefix, ...this.retargetManuals([...picks, ...future.filter(item => !requested.has(item.track.id))])];
    this.notifyQueue();
  }

  private manualBase:QueueItem[]|null=null;
  private retargetManuals(upcoming:QueueItem[]):QueueItem[]{
    const manual=upcoming.filter(item=>item.manual),last=manual.at(-1),ids=new Set(manual.map(item=>item.track.id));
    if(!last?.queueSource || last.queueSource.playlistId===this.state.playlistId){if(!this.manualBase)return upcoming;const base=this.manualBase;this.manualBase=null;return [...manual,...base.filter(item=>!ids.has(item.track.id))];}
    this.manualBase??=upcoming.filter(item=>!item.manual);
    const source=last.queueSource,index=source.tracks.findIndex(t=>t.id===last.track.id);
    const tracks=source.shuffle?source.tracks.filter(t=>t.id!==last.track.id):source.tracks.slice(index+1);
    const tail=tracks.filter(t=>!ids.has(t.id)).map((track,contextIndex)=>({track,contextIndex,queueId:queueUuid(),originPlaylistId:source.playlistId,originShuffle:source.shuffle}));
    if(source.shuffle)this.shuffleItems(tail);return [...manual,...tail];
  }
  private enqueueManual(track: Track, first: boolean, source?:QueueSource): boolean {
    const upcoming = this.queue.slice(this.currentQueueIndex + 1);
    const existing = upcoming.find(item => item.track.id === track.id && item.manual);
    if (existing && !first) return false;
    const item: QueueItem = {...(existing ?? upcoming.find(item => item.track.id === track.id)), track,
      queueId: existing?.queueId ?? queueUuid(), manual: true, ...(source?{queueSource:source,originPlaylistId:source.playlistId,originShuffle:source.shuffle}:{})};
    const rest = upcoming.filter(entry => entry.track.id !== track.id);
    const insertAt = first ? 0 : rest.filter(entry => entry.manual).length;
    rest.splice(insertAt, 0, item);
    this.queue = [...this.queue.slice(0, this.currentQueueIndex + 1), ...this.retargetManuals(rest)];
    this.notifyQueue();
    return true;
  }

  public playNext(track: Track, source?:QueueSource): void { this.enqueueManual(track, true,source); }
  public addToQueue(track: Track, source?:QueueSource): boolean { return this.enqueueManual(track, false,source); }

  public removeFromQueue(queueId: string): void {
    const index = this.queue.findIndex(item => item.queueId === queueId);
    if (index < 0 || index === this.currentQueueIndex) return;
    const removed=this.queue[index];
    this.queue = this.queue.filter(item => item.queueId !== queueId);
    if(removed.manual&&index>this.currentQueueIndex)this.queue=[...this.queue.slice(0,this.currentQueueIndex+1),...this.retargetManuals(this.queue.slice(this.currentQueueIndex+1))];
    if (index < this.currentQueueIndex) this.currentQueueIndex--;
    this.notifyQueue();
  }

  public clearQueue(): void {
    this.manualBase=null;
    const current = this.queue[this.currentQueueIndex];
    this.queue = current ? [{...current, manual: false}] : [];
    this.currentQueueIndex = current ? 0 : -1;
    this.notifyQueue();
  }

  public getQueueIndex(): number { return this.currentQueueIndex; }

  public getQueue(): QueueItem[] {
    return [...this.queue];
  }

  public canRestartForUpdate(): boolean {
    return !this.state.isPlaying && !this.state.isLoading && !this.previewSession
      && !this.silentPause;
  }

  public savePositionForUpdate(): void {
    this.persistPosition(true);
  }

  public getState(): PlayerState {
    return { ...this.state };
  }
}

export const playerEngine = PlayerEngine.getInstance();
