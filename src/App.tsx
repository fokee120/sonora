import { ListeningHubNavigation } from './views/ListeningHub.js';
import {initializeSharedPlayback} from './lib/sharedPlayback.js';
import {initializeListenTogether} from './lib/listenTogether.js';
import {ListenTogetherPanel, ListenTogetherButton} from './components/player/ListenTogether.js';
import {playerEngine} from './lib/audio/PlayerEngine.js';
import {SignInGate} from './components/common/SignInGate.js';
import {ServerAccessNotice} from './components/common/ServerAccessNotice.js';
import {initializeCloudAccount} from './lib/cloudAccount.js';
import React, { useEffect } from 'react';
import { MotionConfig } from 'motion/react';
import { Plus, Search } from 'lucide-react';
import { useAppViewport } from './hooks/useAppViewport.js';
import { AppProvider, useApp } from './context/AppContext.js';
import { Sidebar } from './components/navigation/Sidebar.js';
import { MobileNavBar } from './components/navigation/MobileNavBar.js';
import { PageStage } from './components/navigation/PageStage.js';
import { BottomPlayer } from './components/player/BottomPlayer.js';
import { AddToPlaylistSheet } from './components/playlist/AddToPlaylistSheet.js';
import { CreatePlaylistModal } from './components/playlist/CreatePlaylistModal.js';
import {WeeklyRecapNotice} from './components/common/WeeklyRecapNotice.js';
import {ErrorBoundary} from './components/common/ErrorBoundary.js';
import { ToastHost } from './components/common/ToastHost.js';
import { isThemeStudioPreview, useAppearance } from './lib/appearance.js';
import { getStudioButtonAction } from './lib/themeStudio.js';
import { usePlayer } from './hooks/usePlayer.js';
import { SpotifyNav, SpotifyOfflineStatus, SpotifyShell } from './components/spotify/SpotifyShell.js';
import { LOCAL_ONLY } from './lib/localOnly.js';
import { useServerFeatures } from './lib/serverSync.js';

function MainAppContent() {
  const { route, isCreatePlaylistOpen, createPlaylistInitialTrackId, closeCreatePlaylist, openCreatePlaylist, navigate, libraryError, refreshLibrary, playlistPickerTrack, playlistPickerAliases, setPlaylistPickerTrack } = useApp();
  const settingsOpen = route.type === 'settings';
  const chatOpen = route.type === 'chat';
  const isPlaylist = route.type === 'playlist' || route.type === 'podcast';
  const style = useAppearance().style;
  const spotify = style === 'spotify';
  const recapOpen = route.type === 'recap';
  const hideTabs = !spotify && (isPlaylist || route.type === 'downloads');
  useAppViewport(chatOpen, recapOpen);
  React.useLayoutEffect(() => {
    if (recapOpen && !isThemeStudioPreview) playerEngine.pause({hard:true});
  }, [recapOpen]);
  const player = usePlayer({progress:false,subscribeQueue:false});
  const serverFeatures = useServerFeatures();
  useEffect(() => {
    const activate = (event:MouseEvent) => {
      if (isThemeStudioPreview && document.documentElement.dataset.studioInteraction !== 'interact') return;
      const target = event.target;
      const button = target instanceof Element ? target.closest('button:not([disabled]),a[href],[role="button"]') : null;
      if (!button || button.closest('[inert],[aria-disabled="true"]')) return;
      const action = getStudioButtonAction(button);
      if (!action) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      switch (action) {
        case 'toggle-play': player.togglePlay(); break;
        case 'next': player.next(); break;
        case 'previous': player.previousSong(); break;
        case 'new-playlist': openCreatePlaylist(); break;
        default: navigate({type:action});
      }
    };
    document.addEventListener('click',activate,true);
    return () => document.removeEventListener('click',activate,true);
  },[navigate,openCreatePlaylist,player.togglePlay,player.next,player.previousSong]);
  useEffect(()=>{initializeCloudAccount();initializeSharedPlayback(playerEngine);initializeListenTogether();},[]);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if ((event.target as HTMLElement).closest('input,textarea,select,[contenteditable]') || document.querySelector('[data-sonora-overlay]')) return;
      if (event.key === '/') { event.preventDefault(); navigate({ type: 'search' }); requestAnimationFrame(() => document.getElementById('search-input')?.focus()); }
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [navigate]);
  return <SpotifyShell enabled={spotify}><div className="app-shell flex flex-col overflow-hidden text-white antialiased relative" data-chat-tab={chatOpen || undefined} data-listening-hub={recapOpen || undefined} onPointerDownCapture={event => { if (event.pointerType === 'touch' && (event.target as HTMLElement).closest('button:not(:disabled)')) { try { navigator.vibrate?.(8); } catch {} } }}>
    {serverFeatures && <ErrorBoundary fallback="silent" label="presence"><ServerAccessNotice /></ErrorBoundary>}

    <div className="flex flex-1 min-h-0 overflow-hidden">
      {!recapOpen && <Sidebar />}
      <div className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden relative">
        {!recapOpen && <header className="desktop-header"><span>{style === 'gotham' ? new Date().toLocaleDateString(undefined,{weekday:'long', month:'short',day:'numeric'}) : 'Your listening space'}</span><div>{spotify && <SpotifyOfflineStatus/>}{serverFeatures && <ListenTogetherButton labelled/>}<button className="header-search" onClick={() => navigate({ type: 'search' })}><Search size={16} />Find something good <kbd>/</kbd></button><button className="action-button" onClick={() => openCreatePlaylist()}><Plus size={16} />New playlist</button></div></header>}
        {libraryError && <div className="library-error" role="alert">Your library couldn’t load. <button onClick={() => void refreshLibrary()}>Try again</button></div>}
        <PageStage />
      </div>
    </div>
    {route.type === 'recap' ? <ListeningHubNavigation tab={route.tab}/> : <div className="dock-reveal shrink-0 relative z-40" data-collapsed={settingsOpen} inert={settingsOpen}>
      <div className="dock-reveal-content">
        <div className={'app-dock relative' + (hideTabs ? ' detail-dock' : '') + (isPlaylist ? ' playlist-dock' : '')}>
          <BottomPlayer />
          <div className="dock-reveal mobile-dock-reveal" data-collapsed={hideTabs} inert={hideTabs}>
            <div className="dock-reveal-content">{spotify ? <SpotifyNav/> : <MobileNavBar />}</div>
          </div>
        </div>
      </div>
    </div>
    }
    {serverFeatures && <ErrorBoundary fallback="silent" label="listen-together"><ListenTogetherPanel /></ErrorBoundary>}
    <ToastHost />
    <WeeklyRecapNotice/>
    {playlistPickerTrack && <AddToPlaylistSheet track={playlistPickerTrack} aliases={playlistPickerAliases} isOpen onClose={() => setPlaylistPickerTrack(null)} />}
    <CreatePlaylistModal isOpen={isCreatePlaylistOpen} initialTrackId={createPlaylistInitialTrackId} onClose={closeCreatePlaylist} />
  </div></SpotifyShell>;
}
export default function App() { return <MotionConfig reducedMotion="user"><ErrorBoundary label="app"><SignInGate><AppProvider><MainAppContent /></AppProvider></SignInGate></ErrorBoundary></MotionConfig>; }

