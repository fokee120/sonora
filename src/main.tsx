import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import { AppUpdateNotice } from './components/common/AppUpdateNotice.js';
import './index.css';
import './themes.css';
import './comics.css';
import './aero.css';
import './immersive-themes.css';
import './gotham.css';
import './components/spotify/spotify.css';
import { initializeCloudAccount } from './lib/cloudAccount.js';
import { prepareOfflineApp } from './lib/offline/appShell.js';
import { LOCAL_ONLY } from './lib/localOnly.js';
import { installServerSyncFetchShim } from './lib/serverSync.js';
import { initializeNativeShell } from './lib/nativeShell.js';

import { initializeAppearance, isThemeStudioPreview } from './lib/appearance.js';
import { startAeroIntro } from './lib/appearance/aeroIntro.js';
async function start() {
  // Retire workers installed by older dev builds without deleting the user's
  // IndexedDB music/downloads. Production retains normal offline PWA support.
  if (import.meta.env.DEV && 'serviceWorker' in navigator) {
    try {
      const registrations = await navigator.serviceWorker.getRegistrations();
      const own = registrations.filter(registration => registration.scope === new URL('/', location.href).href);
      await Promise.all(own.map(registration => registration.unregister()));
      if (own.length && navigator.serviceWorker.controller) {
        location.reload();
        return;
      }
    } catch (error) { console.warn('Could not retire development service worker:', error); }
  }
  const app = document.getElementById('root')!;
  if (!LOCAL_ONLY && location.pathname.replace(/\/+$/, '') === '/theme-studio') {
    const { default: ThemeStudio } = await import('./views/ThemeStudio.js');
    createRoot(app).render(<ThemeStudio />);
    return;
  }
  // Local-only: reroute account/social fetches to the connected PC server
  // (playback/downloads never leave the device). No-op in the web build.
  try { installServerSyncFetchShim(); } catch (error) { console.warn('Server sync shim failed:', error); }
  try { initializeNativeShell(); } catch (error) { console.warn('Native shell init failed:', error); }
  try { initializeCloudAccount(); } catch (error) { console.warn('Account init failed:', error); }
  void initializeAppearance();
  if (!isThemeStudioPreview) startAeroIntro(app);
  createRoot(app).render(
    <StrictMode>
      <App />
      {!LOCAL_ONLY && !isThemeStudioPreview && <AppUpdateNotice />}
    </StrictMode>,
  );
  // No service worker / app shell in the Capacitor build (assets are local).
  if (!LOCAL_ONLY && !isThemeStudioPreview) void prepareOfflineApp();
}

start().catch(error => {
  console.error('Sonora startup failed:', error);
  const app = document.getElementById('root');
  if (app && !app.querySelector('.app-shell')) {
    app.innerHTML = '';
    const box = document.createElement('div');
    box.style.cssText = 'min-height:100dvh;box-sizing:border-box;padding:48px 24px;background:#101312;color:#f1f5f2;font:14px/1.5 -apple-system,system-ui,sans-serif;white-space:pre-wrap;word-break:break-word';
    const detail = error instanceof Error
      ? (error.stack ? error.stack.split('\n').slice(0, 6).join('\n') : error.message)
      : String(error);
    box.textContent = 'Sonora could not start.\n\n' + detail + '\n\nScreenshot this and send it to Iris.';
    app.appendChild(box);
  }
});
