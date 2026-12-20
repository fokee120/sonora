import { Capacitor } from '@capacitor/core';
import { LOCAL_ONLY } from './localOnly.js';

/**
 * Native shell polish for the Capacitor build: splash handoff and status
 * bar. No-op on web and in local-only browser dev.
 */
export function initializeNativeShell(): void {
  if (!LOCAL_ONLY || !Capacitor.isNativePlatform()) return;
  void (async () => {
    try {
      const [{ SplashScreen }, { StatusBar, Style }] = await Promise.all([
        import('@capacitor/splash-screen'),
        import('@capacitor/status-bar'),
      ]);
      await StatusBar.setStyle({ style: Style.Dark }).catch(() => {});
      await SplashScreen.hide().catch(() => {});
    } catch { /* shell polish must never block startup */ }
  })();
}
