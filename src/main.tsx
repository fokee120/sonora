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
  initializeNativeShell();
  initializeCloudAccount();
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

void start();
