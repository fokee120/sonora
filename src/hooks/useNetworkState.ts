import { useEffect, useSyncExternalStore } from 'react';
import { checkServerConnection, isServerOnline, markNetworkOffline, subscribeConnection } from '../lib/serverConnection.js';

export function useServerOnline() {
  return useSyncExternalStore(subscribeConnection, isServerOnline);
}

export function useNetworkMonitor() {
  useEffect(() => {
    const check = () => { void checkServerConnection(); };
    const offline = () => { markNetworkOffline(); check(); };
    const visible = () => { if (document.visibilityState === 'visible') check(); };

    window.addEventListener('online', check);
    window.addEventListener('offline', offline);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', visible);
    check();
    const timer = setInterval(visible, 10_000);
    return () => {
      clearInterval(timer);
      window.removeEventListener('online', check);
      window.removeEventListener('offline', offline);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', visible);
    };
  }, []);
}
