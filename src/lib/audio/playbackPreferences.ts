const key='sonora:silent-pause-enabled';
export function silentPauseEnabled():boolean{try{return localStorage.getItem(key)==='1';}catch{return false;}}
export function setSilentPauseEnabled(enabled:boolean):void{localStorage.setItem(key,enabled?'1':'0');window.dispatchEvent(new Event('sonora:playback-preferences'));}

export const maxCrossfadeSeconds = 24;
const crossfadeKey = 'sonora:crossfade:v1';

export function getCrossfadeSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(crossfadeKey) || 'null');
    return { enabled: saved?.enabled === true, seconds: normalizeCrossfade(saved?.seconds) };
  } catch { return { enabled: false, seconds: 5 }; }
}

export function crossfadeSeconds(): number {
  const { enabled, seconds } = getCrossfadeSettings();
  return enabled ? seconds : 0;
}

export function setCrossfadeSettings(settings: ReturnType<typeof getCrossfadeSettings>): void {
  localStorage.setItem(crossfadeKey, JSON.stringify({ ...settings, seconds: normalizeCrossfade(settings.seconds) }));
  window.dispatchEvent(new Event('sonora:crossfade-changed'));
}

function normalizeCrossfade(seconds: unknown): number {
  return typeof seconds === 'number' && Number.isFinite(seconds)
    ? Math.round(Math.min(maxCrossfadeSeconds, Math.max(1, seconds))) : 5;
}

const fullscreenVideoKey = 'sonora:fullscreen-video';
const offlineVideoKey = 'sonora:offline-fullscreen-video';

function readVideoPreference(key: string): boolean | null {
  try {
    const value = localStorage.getItem(key);
    return value === null ? null : value === '1';
  } catch { return null; }
}

function saveVideoPreference(key: string, enabled: boolean) {
  localStorage.setItem(key, enabled ? '1' : '0');
  window.dispatchEvent(new Event('sonora:playback-preferences'));
}

export function getFullscreenVideoPreference() { return readVideoPreference(fullscreenVideoKey); }
export function getOfflineFullscreenVideos() { return readVideoPreference(offlineVideoKey) === true; }
export function setFullscreenVideoPreference(enabled: boolean) { saveVideoPreference(fullscreenVideoKey, enabled); }
export function setOfflineFullscreenVideos(enabled: boolean) { saveVideoPreference(offlineVideoKey, enabled); }
export function subscribePlaybackPreferences(listener: () => void) {
  window.addEventListener('sonora:playback-preferences', listener);
  window.addEventListener('storage', listener);
  return () => {
    window.removeEventListener('sonora:playback-preferences', listener);
    window.removeEventListener('storage', listener);
  };
}
