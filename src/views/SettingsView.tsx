import { AiSettingsCard } from '../components/settings/AiSettingsCard.js';
import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { ArrowLeft, ChevronRight, Download, FlaskConical, Settings, SlidersHorizontal, Sun } from 'lucide-react';
import { AccountCard } from '../components/settings/AccountCard.js';
import { AppearanceCard } from '../components/settings/AppearanceCard.js';
import { AudioCacheCard } from '../components/settings/AudioCacheCard.js';
import { EqualizerCard } from '../components/settings/EqualizerCard.js';
import { DevicePicker } from '../components/player/DevicePicker.js';
import { ImportPlaylistModal } from '../components/playlist/ImportPlaylistModal.js';
import { OfflineReadiness } from '../components/common/OfflineReadiness.js';
import { PWAInstallButton } from '../components/common/PWAInstallButton.js';
import { notify } from '../components/common/ToastHost.js';
import { useApp } from '../context/AppContext.js';
import { repairDownloadedArtwork } from '../lib/artwork.js';
import { getCrossfadeSettings, maxCrossfadeSeconds, setCrossfadeSettings, silentPauseEnabled, setSilentPauseEnabled } from '../lib/audio/playbackPreferences.js';
import { getOfflineFullscreenVideos, setOfflineFullscreenVideos, subscribePlaybackPreferences } from '../lib/audio/playbackPreferences.js';
import { dbService } from '../lib/db.js';
import { uiSoundsEnabled, setUiSoundsEnabled } from '../lib/uiFeedback.js';
import type { SettingsSection, ViewRoute } from '../types/index.js';
import { DownloadsView } from './DownloadsView.js';
import { LOCAL_ONLY } from '../lib/localOnly.js';
import { LibraryBackupCard } from '../components/settings/LibraryBackupCard.js';
import { ServerConnectCard } from '../components/settings/ServerConnectCard.js';

const sections = [
  { id: 'general', title: 'General', Icon: Settings },
  { id: 'playback', title: 'Playback', Icon: SlidersHorizontal },
  { id: 'appearance', title: 'Appearance', Icon: Sun },
  { id: 'experimental', title: 'Experimental', Icon: FlaskConical },
] as const;

export function settingsBackRoute(section?: SettingsSection): ViewRoute {
  if (!section) return { type: 'home' };
  if (section === 'downloads') return { type: 'settings', section: 'general' };
  return { type: 'settings' };
}

function GeneralSettings({ active }: { active: boolean }) {
  const { navigate, tracks } = useApp();
  const [importOpen, setImportOpen] = useState(() => new URLSearchParams(location.search).has('spotify'));
  const [repair, setRepair] = useState('');
  const [busy, setBusy] = useState(false);
  const [genres, setGenres] = useState<string | null>(null);
  const [genreError, setGenreError] = useState('');

  useEffect(() => { if (!active) setImportOpen(false); }, [active]);
  useEffect(() => {
    let active = true;
    void dbService.getSetting<{ favouriteGenres?: string[] }>('sonora:account:preferences', {})
      .then(value => { if (active) setGenres((value.favouriteGenres || []).join(', ')); })
      .catch(() => { if (active) setGenreError('Couldn’t load your listening preferences.'); });
    return () => { active = false; };
  }, []);

  async function saveGenres(value: string) {
    try {
      const previous = await dbService.getSetting<Record<string, unknown>>('sonora:account:preferences', {});
      await dbService.setSetting('sonora:account:preferences', {
        ...previous, favouriteGenres: value.split(',').map(item => item.trim()).filter(Boolean),
        favouriteArtists: previous.favouriteArtists || [], vibes: previous.vibes || [],
        discovery: previous.discovery || 'balanced', updatedAt: Date.now(),
      });
      setGenreError('');
      window.dispatchEvent(new Event('sonora:preferences-changed'));
      notify('Listening preferences saved');
    } catch { setGenreError('Couldn’t save your preferences. Try again.'); }
  }

  async function repairArtwork() {
    setBusy(true);
    setRepair('Saving covers…');
    try {
      const result = await repairDownloadedArtwork(tracks);
      setRepair('Updated ' + result.saved + ' covers.' + (result.failed ? ' ' + result.failed + ' could not be saved. Try again while connected.' : ''));
    } catch { setRepair('Could not update covers. Check your connection.'); }
    finally { setBusy(false); }
  }

  return <>
    {LOCAL_ONLY ? <ServerConnectCard /> : <AccountCard />}
    <button type="button" className="settings-menu-row settings-standalone-row" onClick={() => navigate({ type: 'settings', section: 'downloads' })}>
      <Download size={20} aria-hidden="true" /><span>Downloads</span><ChevronRight size={17} aria-hidden="true" />
    </button>
    {!LOCAL_ONLY && <OfflineReadiness />}
    {!LOCAL_ONLY && <AudioCacheCard />}
    <section className="settings-card">
      <h2>Listening preferences</h2><p>Your favorite genres help shape recommendations.</p>
      <label>Favorite genres<input className="settings-input" value={genres ?? ''} disabled={genres === null}
        placeholder="R&B, soul, jazz…" onChange={event => setGenres(event.target.value)}
        onBlur={event => void saveGenres(event.target.value)} /></label>
      {genreError && <p role="alert">{genreError}</p>}
    </section>
    <LibraryBackupCard />
    <section className="settings-card">
      <h2>Bring your playlists</h2><p>Import from Spotify, YouTube Music, or a playlist file.</p>
      <button className="action-button" onClick={() => setImportOpen(true)}>Import a playlist</button>
    </section>
    <section className="settings-card">
      <h2>Offline artwork</h2><p>Upgrade artwork for songs you’ve already downloaded.</p>
      <button className="action-button" disabled={busy} onClick={() => void repairArtwork()}>{busy ? 'Updating…' : 'Upgrade downloaded covers'}</button>
      {repair && <p role="status">{repair}</p>}
    </section>
    {!LOCAL_ONLY && <section className="settings-card">
      <h2>Make Sonora your app</h2><p>Add Sonora to your Home Screen for offline listening and lock-screen controls.</p>
      <PWAInstallButton variant="banner" />
    </section>}
    <ImportPlaylistModal isOpen={active && importOpen} onClose={() => setImportOpen(false)} />
  </>;
}

function PlaybackSettings() {
  const [sounds, setSounds] = useState(uiSoundsEnabled);
  const [crossfade, setCrossfade] = useState(getCrossfadeSettings);
  const offlineVideos = useSyncExternalStore(subscribePlaybackPreferences, getOfflineFullscreenVideos);
  const canSaveVideos = 'caches' in window;
  const crossfadeLabel = crossfade.seconds + (crossfade.seconds === 1 ? ' second' : ' seconds');
  const saveCrossfade = (next: typeof crossfade) => {
    setCrossfadeSettings(next);
    setCrossfade(next);
  };
  return <>
    <section className="settings-card">
      <div className="section-heading">
        <div><h2>Crossfade</h2><p>The current song fades out over the full duration. The next song reaches full volume halfway through.</p></div>
        <button type="button" className="setting-switch" role="switch" aria-label="Crossfade" aria-checked={crossfade.enabled}
          onClick={() => saveCrossfade({ ...crossfade, enabled: !crossfade.enabled })}><span /></button>
      </div>
      {crossfade.enabled && <label className="crossfade-control">
        <span>Duration</span><span className="crossfade-value" aria-hidden="true">{crossfadeLabel}</span>
        <input className="crossfade-slider" type="range" min="1" max={maxCrossfadeSeconds} step="1" value={crossfade.seconds}
          aria-label="Crossfade duration" aria-valuetext={crossfadeLabel}
          onChange={event => saveCrossfade({ ...crossfade, seconds: event.currentTarget.valueAsNumber })} />
      </label>}
    </section>
    {!LOCAL_ONLY && <section className="settings-card">
      <div className="section-heading">
        <div><h2>Offline fullscreen videos</h2><p>{canSaveVideos
          ? 'Save short clips you open in fullscreen. Download the songs separately for offline audio.'
          : 'Offline video storage is unavailable in this browser.'}</p></div>
        <button type="button" className="setting-switch" role="switch" aria-label="Offline fullscreen videos"
          disabled={!canSaveVideos} aria-checked={offlineVideos && canSaveVideos}
          onClick={() => setOfflineFullscreenVideos(!offlineVideos)}><span /></button>
      </div>
    </section>}
    <EqualizerCard />
    <section className="settings-card">
      <div className="section-heading">
        <div><h2>Interaction sounds</h2><p>Play feedback sounds when using controls.</p></div>
        <button className="setting-switch" role="switch" aria-label="Interaction sounds" aria-checked={sounds}
          onClick={() => { setUiSoundsEnabled(!sounds); setSounds(!sounds); }}><span /></button>
      </div>
    </section>
  </>;
}

function ExperimentalSettings() {
  const [silentPause, setSilentPause] = useState(silentPauseEnabled);
  return <>
    <AiSettingsCard />
    <DevicePicker settings />
    {!LOCAL_ONLY && <><section className="settings-card">
      <div className="section-heading">
        <div><h2>Keep pause ready on iPhone</h2><p>Keep a silent loop running while paused so iPhone lock-screen controls can resume playback.</p></div>
        <button className="setting-switch" role="switch" aria-label="Keep pause ready on iPhone" aria-checked={silentPause}
          onClick={() => { setSilentPauseEnabled(!silentPause); setSilentPause(!silentPause); }}><span /></button>
      </div>
    </section>
    <section className="settings-card">
      <h2>Audio diagnostics</h2><p>Check the browser’s native audio player.</p>
      <a className="action-button" href="/native-audio-check.html">Open native audio check</a>
    </section></>}
  </>;
}

export function SettingsView({ section, fromHomeDownloads, active = true }: {
  section?: SettingsSection; fromHomeDownloads?: boolean; active?: boolean;
}) {
  const { navigate } = useApp();
  const back = settingsBackRoute(fromHomeDownloads ? undefined : section);
  const backLabel = !section || fromHomeDownloads ? 'Back to Home' : section === 'downloads' ? 'Back to General' : 'Back to Settings';
  const title = section === 'downloads' ? 'Downloads' : sections.find(item => item.id === section)?.title ?? 'Settings';

  return <div id={active ? 'settings-view' : undefined} className="settings-page page-stack">
    <header className="settings-page-header">
      <button type="button" className="player-icon outlined-icon" aria-label={backLabel} onClick={() => navigate(back)}><ArrowLeft size={21} /></button>
      <h1>{title}</h1>
    </header>
    {section === 'general' && <GeneralSettings active={active} />}
    {section === 'playback' && <PlaybackSettings />}
    {section === 'appearance' && <AppearanceCard />}
    {section === 'experimental' && <ExperimentalSettings />}
    {section === 'downloads' && <DownloadsView />}
    {!section && <>
      <nav className="settings-menu" aria-label="Settings pages">
        {sections.map(({ id, title, Icon }) => <button key={id} type="button" className="settings-menu-row"
          onClick={() => navigate({ type: 'settings', section: id })}>
          <Icon size={20} aria-hidden="true" /><span>{title}</span><ChevronRight size={17} aria-hidden="true" />
        </button>)}
      </nav>
      <footer className="settings-footer">
        <p className="made-by-enzo">made by enzo</p>
        <p className="sonora-version">Sonora {import.meta.env.VITE_SONORA_VERSION === 'dev' ? 'dev' : 'v' + import.meta.env.VITE_SONORA_VERSION}</p>
      </footer>
    </>}
  </div>;
}
