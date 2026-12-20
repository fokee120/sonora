import React, { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { Clock3, Download, House, LibraryBig, Plus, Search, Settings, Sparkles, UserRound } from 'lucide-react';
import { useApp } from '../../context/AppContext.js';
import { useCloudAccount } from '../../lib/cloudAccount.js';
import { useAiSettings } from '../../lib/aiSettings.js';
import { activeNavigationTab } from '../../lib/navigation.js';
import { getProfileResource, loadProfileResource, profileAvatarResource, profileSummaryResource } from '../../lib/profileCache.js';
import type { ViewRoute } from '../../types/index.js';
import { Overlay } from '../common/Overlay.js';
import { ProfilePhoto } from '../common/ProfilePhoto.js';

type Identity = { id?: string; picture?: string; name?: string };
const SpotifyDrawerContext = createContext<(() => void) | null>(null);
export const useSpotifyDrawer = () => useContext(SpotifyDrawerContext);

export function useSpotifyIdentity(enabled = true) {
  const { profile, authenticated } = useCloudAccount();
  const uid = profile?.uid;
  const [summary, setSummary] = useState<{ uid: string; value: Identity }>();
  useEffect(() => {
    if (!enabled || !authenticated || !uid) return;
    let current = true;
    const resource = profileAvatarResource(uid);
    const refresh = () => {
      void loadProfileResource<Identity>(uid, resource).then(value => {
        if (current) setSummary({ uid, value });
      }).catch(() => {});
    };
    refresh();
    window.addEventListener('sonora:profile-changed', refresh);
    return () => { current = false; window.removeEventListener('sonora:profile-changed', refresh); };
  }, [enabled, authenticated, uid]);
  const value = uid && summary?.uid === uid ? summary.value
    : uid ? getProfileResource<Identity>(uid, profileAvatarResource(uid)) ?? getProfileResource<Identity>(uid, profileSummaryResource(uid)) : undefined;
  return { id: uid, name: value?.name || profile?.displayName || 'Your profile', picture: value?.picture };
}

export function SpotifyAvatar({ identity }: { identity: Identity }) {
  const initials = identity.name && identity.name !== 'Your profile' ? identity.name.charAt(0).toUpperCase() : undefined;
  return <span className="spotify-avatar">{identity.id
    ? <ProfilePhoto profileId={identity.id} picture={identity.picture} initials={initials} size={17}/>
    : initials || <UserRound size={17}/>}</span>;
}

export function SpotifyProfileButton({ identity }: { identity: Identity }) {
  const open = useSpotifyDrawer();
  return <button type="button" className="spotify-profile-button" aria-label="Open profile menu" onClick={open ?? undefined}>
    <SpotifyAvatar identity={identity}/>
  </button>;
}

export function SpotifyShell({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const openDrawer = useCallback(() => setOpen(true), []);
  const { navigate } = useApp();
  const identity = useSpotifyIdentity(enabled);
  const go = (route: ViewRoute) => { setOpen(false); navigate(route); };
  useEffect(() => { if (!enabled) setOpen(false); }, [enabled]);
  useEffect(() => {
    if (!enabled || open) return;
    let start: { x: number; y: number; id: number; horizontal: boolean } | undefined;
    const touchStart = (event: TouchEvent) => {
      start = undefined;
      if (!window.matchMedia('(max-width: 767px)').matches || event.touches.length !== 1) return;
      const target = event.target as HTMLElement;
      const pane = target.closest('#main-content-scroll');
      if (!pane?.matches('[data-route-view="home"],[data-route-view="search"],[data-route-view="library"]')) return;
      if (target.closest('input, textarea, select, [data-sonora-overlay], [data-song-swipe], .spotify-shelf-cards')) return;
      const touch = event.touches[0];
      if (touch.clientX - pane.getBoundingClientRect().left >= 28) return;
      start = { x: touch.clientX, y: touch.clientY, id: touch.identifier, horizontal: false };
    };
    const touchMove = (event: TouchEvent) => {
      if (!start) return;
      const touch = event.touches[0];
      if (event.touches.length !== 1 || touch.identifier !== start.id) { start = undefined; return; }
      if (!start.horizontal) {
        const dx = touch.clientX - start.x;
        const dy = Math.abs(touch.clientY - start.y);
        if (Math.max(Math.abs(dx), dy) < 10) return;
        if (dx <= dy) { start = undefined; return; }
        start.horizontal = true;
      }
      if (event.cancelable) event.preventDefault();
    };
    const touchEnd = (event: TouchEvent) => {
      const gesture = start;
      start = undefined;
      if (!gesture?.horizontal) return;
      const touch = Array.from(event.changedTouches).find(point => point.identifier === gesture.id);
      if (touch && touch.clientX - gesture.x > Math.min(84, window.innerWidth * .24)) openDrawer();
    };
    const touchCancel = () => { start = undefined; };
    document.addEventListener('touchstart', touchStart, { passive: true });
    document.addEventListener('touchmove', touchMove, { passive: false });
    document.addEventListener('touchend', touchEnd);
    document.addEventListener('touchcancel', touchCancel);
    return () => {
      document.removeEventListener('touchstart', touchStart);
      document.removeEventListener('touchmove', touchMove);
      document.removeEventListener('touchend', touchEnd);
      document.removeEventListener('touchcancel', touchCancel);
    };
  }, [enabled, open, openDrawer]);
  return <SpotifyDrawerContext.Provider value={enabled ? openDrawer : null}>
    {children}
    {enabled && <Overlay isOpen={open} onClose={() => setOpen(false)} label="Profile menu" variant="side">
      <div className="spotify-drawer">
        <button className="spotify-drawer-profile" onClick={() => go({ type: 'profile' })}>
          <SpotifyAvatar identity={identity}/><span><strong>{identity.name}</strong><small>View profile</small></span>
        </button>
        <nav aria-label="Profile navigation">
          <button onClick={() => go({ type: 'home', section: 'recents' })}><Clock3/>Recents</button>
          <button onClick={() => go({ type: 'downloads' })}><Download/>Downloads</button>
          <button onClick={() => go({ type: 'settings' })}><Settings/>Settings and privacy</button>
        </nav>
      </div>
    </Overlay>}
  </SpotifyDrawerContext.Provider>;
}

export function SpotifyOfflineStatus() {
  const { isOnline } = useApp();
  return <span className="spotify-offline-status" role="status">
    {!isOnline && 'You’re offline'}
  </span>;
}

export function SpotifyNav() {
  const { navigate, route, openCreatePlaylist } = useApp();
  const active = activeNavigationTab(route);
  const { enabled: aiEnabled } = useAiSettings();
  const items = [
    { type: 'home', label: 'Home', Icon: House },
    { type: 'search', label: 'Search', Icon: Search },
    { type: 'library', label: 'Your Library', Icon: LibraryBig },
    ...(aiEnabled ? [{ type: 'chat', label: 'AI Chat', Icon: Sparkles }] as const : []),
  ] as const;
  return <div className="spotify-mobile-nav">
    <nav className="spotify-nav" aria-label="Main navigation">
      {items.map(({ type, label, Icon }) => <button key={type} aria-current={active === type ? 'page' : undefined} onClick={() => navigate({ type })}>
        <Icon size={23} strokeWidth={active === type ? 2.6 : 1.9}/><span>{label}</span>
      </button>)}
      <button onClick={() => openCreatePlaylist()}><Plus size={25} strokeWidth={1.8}/><span>Create</span></button>
    </nav>
    <SpotifyOfflineStatus/>
  </div>;
}
