import { crossfadeSeconds } from './playbackPreferences.js';
import { LOCAL_ONLY } from '../localOnly.js';

export const equalizerBands = [
  { frequency: 60, label: '60 Hz', type: 'lowshelf' },
  { frequency: 150, label: '150 Hz', type: 'peaking' },
  { frequency: 400, label: '400 Hz', type: 'peaking' },
  { frequency: 1000, label: '1 kHz', type: 'peaking' },
  { frequency: 2500, label: '2.5 kHz', type: 'peaking' },
  { frequency: 6000, label: '6 kHz', type: 'peaking' },
  { frequency: 12000, label: '12 kHz', type: 'highshelf' },
] as const;

export const equalizerPresets = [
  { name: 'Flat', gains: equalizerBands.map(() => 0) },
  { name: 'Bass boost', gains: [6, 4, 1, 0, 0, 0, 0] },
  { name: 'Vocals', gains: [-2, -2, 0, 3, 4, 1, 0] },
  { name: 'Bright', gains: [-2, -1, 0, 0, 1, 3, 5] },
] as const;

type Settings = { enabled: boolean; gains: readonly number[]; preamp: number };
type Route = { source: MediaElementAudioSourceNode; filters: BiquadFilterNode[]; level: GainNode; fade: GainNode };
const key = 'sonora:equalizer:v1';
const flat = equalizerPresets[0].gains;

function clamp(value: unknown, min: number, max: number) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : 0;
}

function normalize(settings: Partial<Settings> | null): Settings {
  return {
    enabled: settings?.enabled === true,
    gains: equalizerBands.map((_, index) => clamp(settings?.gains?.[index], -12, 12)),
    preamp: clamp(settings?.preamp, -12, 0),
  };
}

function readSettings() {
  try { return normalize(JSON.parse(localStorage.getItem(key) || 'null')); }
  catch { return normalize(null); }
}

let settings = readSettings();
const listeners = new Set<() => void>();
export const getEqualizerSettings = () => settings;
export const subscribeEqualizer = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
export function setEqualizerSettings(update: Partial<Settings>) {
  settings = normalize({ ...settings, ...update });
  try { localStorage.setItem(key, JSON.stringify(settings)); } catch {}
  for (const listener of listeners) listener();
}

function contextConstructor() {
  return window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
}
export function supportsEqualizer() {
  return typeof contextConstructor()?.prototype.createMediaElementSource === 'function';
}

export class PlaybackEqualizer {
  private context: AudioContext | null = null;
  private candidate: HTMLAudioElement | null = null;
  private routes = new Map<HTMLAudioElement, Route>();
  private resuming = false;

  constructor() {
    subscribeEqualizer(() => {
      if (settings.enabled) this.prime();
      for (const route of this.routes.values()) this.applyGains(route);
    });
  }

  // Request Web Audio activation while the play/enable gesture is still active.
  prime() {
    if (LOCAL_ONLY) {
      // WebAudio over direct googlevideo streams is CORS-tainted (silence).
      // EQ/crossfade move to the native plugin; forward settings if present.
      void import('../nativePlayer.js').then(({ SonoraAudio, isNativePlayerAvailable }) => {
        if (isNativePlayerAvailable()) {
          void SonoraAudio.setEq({ enabled: settings.enabled, gains: [...settings.gains], preamp: settings.preamp }).catch(() => {});
        }
      }).catch(() => {});
      return;
    }
    if (!settings.enabled && !crossfadeSeconds() && !this.routes.size) return;
    try {
      if (!this.context) {
        const Context = contextConstructor();
        if (!Context || !supportsEqualizer()) return;
        this.context = new Context({ latencyHint: 'playback' });
        this.context.addEventListener('statechange', () => this.connectEqualizer());
      }
      if (this.context.state === 'running') {
        this.connectEqualizer();
      } else if (!this.resuming && this.context.state !== 'closed') {
        this.resuming = true;
        void this.context.resume().then(() => this.connectEqualizer())
          .catch(() => {}).finally(() => { this.resuming = false; });
      }
    } catch { /* Native playback remains available if Web Audio cannot start. */ }
  }

  useElement(element: HTMLAudioElement | null, outgoing?: HTMLAudioElement) {
    if (LOCAL_ONLY) return; // never route local-only audio through WebAudio
    const previous = this.candidate;
    if (previous && previous !== element && previous !== outgoing) this.release(previous);
    this.candidate = element;
    this.connectEqualizer();
    if (!settings.enabled && !crossfadeSeconds() && !this.routes.size && this.context?.state === 'running') {
      void this.context.suspend().then(() => { if (settings.enabled || crossfadeSeconds()) this.prime(); }).catch(() => {});
    }
  }

  needsNativeElement(element: HTMLAudioElement, nativeOnly = false) {
    return (nativeOnly || !settings.enabled) && this.routes.has(element);
  }

  canCrossfade() { return this.context?.state === 'running'; }

  stageCrossfade(element: HTMLAudioElement) {
    return !!this.connect(element, 0);
  }

  crossfade(outgoing: HTMLAudioElement, incoming: HTMLAudioElement, seconds: number): number | undefined {
    if (this.context?.state !== 'running') return;
    const next = this.routes.get(incoming);
    const previous = next && this.connect(outgoing);
    if (!next || !previous) return;
    const start = this.context.currentTime;
    const end = start + seconds;
    const fade = (gain: AudioParam, from: number, to: number, finish: number) => {
      gain.cancelScheduledValues(start);
      gain.setValueAtTime(from, start);
      gain.linearRampToValueAtTime(to, finish);
    };
    fade(previous.fade.gain, 1, 0, end);
    fade(next.fade.gain, 0, 1, start + seconds / 2);
    return end;
  }

  crossfadeTimeLeft(end: number) {
    return this.context ? Math.max(0, end - this.context.currentTime) : 0;
  }

  setFullLevel(element: HTMLAudioElement) {
    const gain = this.routes.get(element)?.fade.gain;
    if (!gain || !this.context) return;
    gain.cancelScheduledValues(this.context.currentTime);
    gain.setValueAtTime(1, this.context.currentTime);
  }

  release(element: HTMLAudioElement) {
    const route = this.routes.get(element);
    if (!route) return;
    this.routes.delete(element);
    route.source.disconnect();
    for (const filter of route.filters) filter.disconnect();
    route.level.disconnect();
    route.fade.disconnect();
  }

  private connectEqualizer() {
    if (settings.enabled && this.candidate) this.connect(this.candidate);
  }

  private connect(element: HTMLAudioElement, initialGain = 1): Route | undefined {
    const existing = this.routes.get(element);
    if (existing) return existing;
    const context = this.context;
    if (context?.state !== 'running' || !(element instanceof HTMLMediaElement)) return;
    let source: MediaElementAudioSourceNode | undefined;
    try {
      const filters = equalizerBands.map(band => {
        const filter = context.createBiquadFilter();
        filter.type = band.type;
        filter.frequency.value = band.frequency;
        if (band.type === 'peaking') filter.Q.value = 1.1;
        return filter;
      });
      const level = context.createGain();
      const fade = context.createGain();
      fade.gain.value = initialGain;
      fade.connect(context.destination);
      level.connect(fade);
      filters[filters.length - 1].connect(level);
      for (let index = 1; index < filters.length; index++) filters[index - 1].connect(filters[index]);
      // Creating a media source reroutes the element, even before connecting it.
      source = context.createMediaElementSource(element);
      source.connect(filters[0]);
      const route = { source, filters, level, fade };
      this.routes.set(element, route);
      this.applyGains(route, true);
      return route;
    } catch {
      if (source && initialGain === 1) {
        source.disconnect();
        source.connect(context.destination);
      }
    }
  }

  private applyGains({ filters, level }: Route, immediate = false) {
    if (!this.context) return;
    const gains = settings.enabled ? settings.gains : flat;
    const trim = settings.enabled ? settings.preamp - Math.max(0, ...gains) : 0;
    const now = this.context.currentTime;
    const set = (param: AudioParam, value: number) => {
      param.cancelScheduledValues(now);
      if (immediate) param.setValueAtTime(value, now);
      else param.setTargetAtTime(value, now, 0.015);
    };
    filters.forEach((filter, index) => set(filter.gain, gains[index]));
    set(level.gain, Math.pow(10, trim / 20));
  }
}
