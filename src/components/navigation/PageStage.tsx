import React, { useLayoutEffect, useRef, useEffect, useState } from 'react';
import {motion, useReducedMotion } from 'motion/react';
import { useApp } from '../../context/AppContext.js';
import { catalogBackRoute, podcastBackRoute } from '../../lib/navigation.js';
import type { ViewRoute } from '../../types/index.js';
import { revealPlaylistTrack } from './revealPlaylistTrack.js';
import { ListeningHub } from '../../views/ListeningHub.js';
import { HomeView } from '../../views/HomeView.js';
import { SpotifyHome } from '../spotify/SpotifyHome.js';
import { useSpotifyDrawer } from '../spotify/SpotifyShell.js';
import { SearchView } from '../../views/SearchView.js';
import { FollowingArtistsView, SuggestedArtistAlbumsView } from '../../views/LibraryArtists.js';
import { LibraryView } from '../../views/LibraryView.js';
import { AlbumDetailView } from '../../views/AlbumDetailView.js';
import { ArtistDetailView } from '../../views/ArtistDetailView.js';
import { PlaylistDetailView } from '../../views/PlaylistDetailView.js';
import { AiChatView } from '../../views/AiChatView.js';
import { useAiSettings } from '../../lib/aiSettings.js';
import { SharedSongView } from '../../views/SharedSongView.js';
import { PodcastDetailView } from '../../views/PodcastsView.js';
import { LikedSongsView } from '../../views/LikedSongsView.js';
import { ProfileView } from '../../views/ProfileView.js';
import { ProfileListeningView } from '../../views/ProfileListeningView.js';
import { ProfilePlaylistView } from '../../views/ProfilePlaylistView.js';
import { SettingsView, settingsBackRoute } from '../../views/SettingsView.js';

const basePages = ['home', 'search', 'library'] as const;
type Page = typeof basePages[number] | 'chat';

function stageRouteKey(route: ViewRoute): string {
  if (route.type === 'settings') return route.section ? `settings:${route.section}` : 'settings';
  if (route.type === 'profile-listening') return `${route.type}:${route.id}:${route.section}`;
  if (route.type === 'playlist' && route.profileId) return `playlist:${route.id}:${route.profileId}`;
  return 'id' in route ? `${route.type}:${route.id}` : route.type;
}

// Keep the tabs and the immediate detail parent available before a swipe starts.
export function PageStage() {
  const { route, navigate } = useApp();
  const { enabled: aiEnabled } = useAiSettings();
  const pages: readonly Page[] = aiEnabled ? [...basePages, 'chat'] : basePages;
  useEffect(() => { if (!aiEnabled && route.type === 'chat') navigate({type:'library'}); }, [aiEnabled, route.type, navigate]);
  const reduced = useReducedMotion();
  const openSpotifyDrawer = useSpotifyDrawer();
  const stage = useRef<HTMLDivElement>(null);
  const panes = useRef<Record<string, HTMLElement | null>>({});
  const current = pages.includes(route.type as Page) ? route.type : 'detail';
  const catalogBack = route.type === 'album' || route.type === 'artist' ? catalogBackRoute(route) : undefined;
  const podcastBack = route.type === 'podcast' ? podcastBackRoute(route.from) : undefined;
  const settingsSection = route.type === 'settings' ? route.section : undefined;
  const artistDiscoveryBack = route.type === 'following-artists' || route.type === 'suggested-artist-albums' ? { type: 'library' as const, tab: 'artists' as const } : undefined;
  const detailBack = catalogBack ?? artistDiscoveryBack ?? podcastBack ?? (settingsSection ? settingsBackRoute(settingsSection) : undefined);
  const swipeProfileId = route.type === 'profile-listening' ? route.id : route.type === 'playlist' ? route.profileId : undefined;
  const ownsEdgeSwipe = route.type === 'settings' || catalogBack !== undefined || podcastBack !== undefined || artistDiscoveryBack !== undefined;
  const routeKey = stageRouteKey(route);
  const reveal = route.type === 'playlist' ? route.reveal : undefined;
  const handledReveals = useRef(new WeakSet<object>());
  const detailParent = detailBack && !pages.includes(detailBack.type as Page) ? detailBack : undefined;
  const detailParentKey = detailParent ? stageRouteKey(detailParent) : undefined;
  const positions = useRef(new Map<string, number>());
  const previousKey = useRef(routeKey);
  const [settingsTransition, setSettingsTransition] = useState<{
    routeKey: string;
    route: ViewRoute;
    from?: ViewRoute;
  }>({ routeKey, route });
  if (settingsTransition.routeKey !== routeKey) {
    const from = settingsTransition.route;
    setSettingsTransition({
      routeKey,
      route,
      from: !reduced && (from.type === 'settings' || route.type === 'settings') ? from : undefined,
    });
  }
  const settingsFrom = settingsTransition.from;
  const exitingSettings = settingsFrom?.type === 'settings' && stageRouteKey(settingsFrom) !== detailParentKey;
  const detailEntries = current === 'detail' ? detailParent ? [route, detailParent] : [route] : [];
  if (exitingSettings) detailEntries.push(settingsFrom);
  const navigationAnimations=useRef<Animation[]>([]);
  const gesture = useRef<{
    x: number; y: number; id: number; width: number; lastX: number; lastTime: number;
    velocity: number; dx: number; locked: boolean; rejected: boolean; drawerEdge?: boolean; target?: string;
  } | null>(null);
  const visiblePreview = useRef<string | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const frame = useRef<number | null>(null);
  const suppress = useRef(0);
  const settling = useRef(false);
  const arrivedBySwipe = useRef(false);
  const landing = useRef<{ from: string; dx: number; width: number } | null>(null);
  const reset = () => {
    visiblePreview.current = undefined;
    if(stage.current)stage.current.scrollLeft=0;
    for (const [name, pane] of (Object.entries(panes.current) as [string, HTMLElement | null][])) if (pane) {
      pane.style.transform = ''; pane.style.transition = ''; pane.style.clipPath = ''; pane.style.willChange = '';
      pane.style.visibility = name === routeKey ? 'visible' : 'hidden';
      pane.classList.remove('gesture-preview');
      delete pane.dataset.pageSlide;
    }
  };
  useLayoutEffect(() => {
    navigationAnimations.current.forEach(animation=>animation.cancel());navigationAnimations.current=[];
    if (timer.current) clearTimeout(timer.current);
    if (frame.current !== null) { cancelAnimationFrame(frame.current); frame.current = null; }
    for (const pane of Object.values(panes.current) as (HTMLElement | null)[]) pane?.getAnimations().forEach(animation => animation.cancel());
    gesture.current = null; settling.current = false; reset();
    const pane = panes.current[routeKey];
    if (current === 'detail' && pane) pane.scrollTop = positions.current.get(routeKey) || 0;
    const parent = detailParentKey ? panes.current[detailParentKey] : null;
    if (parent && detailParentKey) parent.scrollTop = positions.current.get(detailParentKey) || 0;
    const swipe = landing.current; landing.current = null;
    if (swipe && pane && !reduced) {
      const outgoing = panes.current[swipe.from];
      const end = Math.sign(swipe.dx) * swipe.width;
      const incoming = swipe.dx - end;
      pane.animate([{ transform: 'translate3d(' + incoming + 'px,0,0)' }, { transform: 'none' }], { duration: 240, easing: 'cubic-bezier(.22,1,.36,1)' });
      if (outgoing) {
        outgoing.style.visibility = 'visible';
        const animation = outgoing.animate([{ transform: 'translate3d(' + swipe.dx + 'px,0,0)' }, { transform: 'translate3d(' + end + 'px,0,0)' }], { duration: 240, easing: 'cubic-bezier(.22,1,.36,1)' });
        animation.onfinish = () => { outgoing.style.visibility = 'hidden'; };
      }
    }
    const aero = document.documentElement.dataset.style === 'aero';
    const fromPage=previousKey.current.split(':')[0] as Page;
    const tabChange=pane&&pages.includes(fromPage)&&pages.includes(current as Page)&&fromPage!==current;
    if (pane && settingsFrom && !arrivedBySwipe.current && !reduced) {
      const backing = settingsFrom.type === 'settings'
        && (route.type !== 'settings' || stageRouteKey(settingsBackRoute(settingsFrom.section)) === routeKey);
      const direction = backing ? -1 : 1;
      const outgoing = panes.current[stageRouteKey(settingsFrom)];
      const timing = { duration: 300, easing: 'cubic-bezier(.32,.72,.24,1)' };
      const enter = pane.animate([
        { transform: 'translateX(' + direction * 100 + '%)' },
        { transform: 'translateX(0)' },
      ], timing);
      navigationAnimations.current.push(enter);
      if (outgoing) {
        outgoing.style.visibility = 'visible';
        const exit = outgoing.animate([
          { transform: 'translateX(0)' },
          { transform: 'translateX(' + direction * -100 + '%)' },
        ], timing);
        // Hide the outgoing pane before its transform is removed.
        exit.onfinish = () => { outgoing.style.visibility = 'hidden'; };
        navigationAnimations.current.push(exit);
      }
      const releaseOutgoing = () => {
        setSettingsTransition(transition => transition === settingsTransition ? { routeKey, route } : transition);
      };
      enter.onfinish = releaseOutgoing;
      enter.oncancel = releaseOutgoing;
    } else if(tabChange&&!arrivedBySwipe.current&&!reduced){
      const direction=pages.indexOf(current as Page)>pages.indexOf(fromPage)?1:-1;
      const outgoing=panes.current[fromPage];
      const distance = direction * (aero ? 30 : 48);
      const lift = aero ? 6 : 0;
      const incomingAnimation = pane.animate([
        { opacity: aero ? .46 : 0, transform: 'translate3d(' + distance + 'px,' + lift + 'px,0)' },
        { opacity: 1, transform: 'none' },
      ], { duration: aero ? 330 : 300, easing: aero ? 'cubic-bezier(.19,1,.28,1)' : 'cubic-bezier(.22,1,.36,1)' });
      navigationAnimations.current.push(incomingAnimation);
      if(outgoing){outgoing.style.visibility='visible';const exit=outgoing.animate([{opacity:1,transform:'none'},{opacity:0,transform:'translate3d('+direction*-28+'px,0,0)'}],{duration:240,easing:'cubic-bezier(.22,1,.36,1)'});navigationAnimations.current.push(exit);exit.onfinish=()=>{if(previousKey.current===routeKey)outgoing.style.visibility='hidden';};}
    } else if (pane && previousKey.current !== routeKey && !arrivedBySwipe.current && !reduced) {
      const openingPlaylist = route.type === 'playlist' || route.type === 'podcast';
      if (openingPlaylist) {
        const underneath = panes.current[previousKey.current];
        const timing = { duration: 260, easing: 'cubic-bezier(.22,1,.36,1)' };
        pane.dataset.pageSlide = 'true';
        const slide = pane.animate([{ transform: 'translate3d(100%,0,0)' }, { transform: 'translate3d(0,0,0)' }], timing);
        navigationAnimations.current.push(slide);
        if (underneath) {
          underneath.style.visibility = 'visible';
          underneath.dataset.pageSlide = 'true';
          navigationAnimations.current.push(underneath.animate([
            { clipPath: 'inset(0 0% 0 0)' }, { clipPath: 'inset(0 100% 0 0)' },
          ], timing));
        }
        const content = pane.querySelector<HTMLElement>('.route-content');
        if (content) navigationAnimations.current.push(content.animate([{ opacity: .5 }, { opacity: 1 }], { ...timing, duration: 195 }));
        slide.onfinish = () => {
          if (previousKey.current !== routeKey) return;
          if (underneath) {
            underneath.style.visibility = 'hidden';
            delete underneath.dataset.pageSlide;
          }
          delete pane.dataset.pageSlide;
        };
      } else {
        navigationAnimations.current.push(pane.animate([
          { opacity: .55, transform: 'translateY(8px)' },
          { opacity: 1, transform: 'none' },
        ], { duration: 200, easing: 'cubic-bezier(.22,1,.36,1)' }));
      }
    }
    if (settingsFrom && (arrivedBySwipe.current || reduced)) setSettingsTransition({ routeKey, route });
    arrivedBySwipe.current = false; previousKey.current = routeKey;
  }, [routeKey]);
  useEffect(() => () => { navigationAnimations.current.forEach(animation=>animation.cancel()); if (timer.current) clearTimeout(timer.current); if (frame.current !== null) cancelAnimationFrame(frame.current); }, []);
  useEffect(() => {
    const pane = panes.current[routeKey];
    if (!reveal || !pane || handledReveals.current.has(reveal)) return;
    handledReveals.current.add(reveal);
    return revealPlaylistTrack(pane, reveal.trackId);
  }, [routeKey, reveal]);

  useEffect(()=>{const resized=()=>{gesture.current=null;settling.current=false;landing.current=null;if(timer.current)clearTimeout(timer.current);if(frame.current!==null){cancelAnimationFrame(frame.current);frame.current=null;}navigationAnimations.current.forEach(animation=>animation.cancel());navigationAnimations.current=[];for(const pane of Object.values(panes.current) as (HTMLElement|null)[])pane?.getAnimations().forEach(animation=>animation.cancel());reset();};window.addEventListener('resize',resized);window.addEventListener('sonora:input-focus',resized);return()=>{window.removeEventListener('resize',resized);window.removeEventListener('sonora:input-focus',resized);};},[routeKey]);
  useEffect(() => {
    const pane = panes.current[routeKey];
    if (!pane || !ownsEdgeSwipe) return;
    // Keep an accepted edge swipe out of the browser's scroll gesture handling.
    const captureSwipe = (event: TouchEvent) => {
      if (gesture.current?.locked && event.cancelable) event.preventDefault();
    };
    pane.addEventListener('touchmove', captureSwipe, { passive: false });
    return () => pane.removeEventListener('touchmove', captureSwipe);
  }, [ownsEdgeSwipe, routeKey]);

  const draw = (dx: number, width: number, target?: string, animate = false, direction = Math.sign(dx) || 1) => {
    const pane = panes.current[routeKey];
    if (!pane) return;
    const timing = animate && !reduced ? '240ms cubic-bezier(.22,1,.36,1)' : '';
    const shift = Math.max(-width, Math.min(width, dx));
    pane.style.transition = timing ? 'transform ' + timing : 'none';
    pane.style.transform = 'translate3d(' + shift + 'px,0,0)';
    const next = target ? panes.current[target] : null;
    if (visiblePreview.current !== target) {
      const previous = visiblePreview.current ? panes.current[visiblePreview.current] : null;
      if (previous) {
        previous.style.visibility = 'hidden';
        previous.style.willChange = '';
        previous.classList.remove('gesture-preview');
      }
      if (next) {
        next.style.visibility = 'visible';
        next.classList.add('gesture-preview');
        if (target !== detailParentKey) next.style.willChange = 'transform';
      }
      visiblePreview.current = target;
    }
    if (!next) return;
    if (target === detailParentKey) {
      next.style.transition = timing ? 'clip-path ' + timing : 'none';
      next.style.clipPath = `inset(0 ${width - Math.max(0, shift)}px 0 0)`;
    } else {
      next.style.transition = pane.style.transition;
      next.style.transform = 'translate3d(' + (shift - direction * width) + 'px,0,0)';
    }
  };
  const handlers = {
    onPointerDownCapture: (e: React.PointerEvent<HTMLElement>) => {
      if (current === 'chat' || settling.current || !e.isPrimary || e.button !== 0) return;
      suppress.current = 0;
      const target = e.target as HTMLElement;
      const bounds = (stage.current ?? e.currentTarget).getBoundingClientRect();
      const drawerEdge = e.clientX - bounds.left < 28;
      if (openSpotifyDrawer && current !== 'detail' && drawerEdge && e.pointerType === 'touch') return;
      const insideLeftEdge = e.clientX - bounds.left <= (ownsEdgeSwipe || route.type === 'downloads' ? 48 : 32);
      if (target.closest('input,textarea,select,[data-song-swipe],[data-sonora-overlay],.spotify-shelf-cards,.segmented-tabs,.artist-rail')) return;
      if (!(ownsEdgeSwipe && insideLeftEdge) && target.closest('button,a')) return;
      if (current === 'detail') {
        if (route.type === 'profile' && route.fromRecap) return;
        const supportsBack = detailBack || ['playlist', 'settings', 'downloads', 'profile', 'profile-listening'].includes(route.type);
        const insideProfileRightEdge = swipeProfileId && bounds.right - e.clientX < 32;
        if (!supportsBack || (!insideLeftEdge && !insideProfileRightEdge)) return;
      }
      gesture.current = { x: e.clientX, y: e.clientY, id: e.pointerId, width: bounds.width, lastX: e.clientX, lastTime: performance.now(), velocity: 0, dx: 0, locked: false, rejected: false, drawerEdge };
    },
    onPointerMoveCapture: (e: React.PointerEvent<HTMLElement>) => {
      const g = gesture.current;
      if (!g || g.id !== e.pointerId || g.rejected) return;
      const dx = e.clientX - g.x, dy = e.clientY - g.y;
      if (!g.locked) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) return;
        if (Math.abs(dy) > Math.abs(dx)) { g.rejected = true; return; }
        navigationAnimations.current.forEach(animation => animation.cancel());
        navigationAnimations.current = [];
        for (const pane of Object.values(panes.current) as (HTMLElement | null)[]) {
          pane?.getAnimations().forEach(animation => animation.cancel());
        }
        reset();
        e.currentTarget.style.willChange = 'transform';
        g.locked = true;
        e.currentTarget.setPointerCapture(e.pointerId);
        suppress.current = Date.now() + 600;
      }
      const now = performance.now();
      g.velocity = (e.clientX - g.lastX) / Math.max(1, now - g.lastTime);
      g.lastX = e.clientX; g.lastTime = now; g.dx = dx;
      const index = pages.indexOf(current as Page);
      if (openSpotifyDrawer && current !== 'detail' && g.drawerEdge && dx > 0) {
        g.target = 'spotify-drawer';
        return;
      }
      if (current !== 'detail') g.target = pages[index + (dx < 0 ? 1 : -1)];
      else if (dx <= 0 || swipeProfileId) g.target = undefined;
      else if (detailBack) {
        g.target = stageRouteKey(detailBack);
      } else g.target = ['settings', 'downloads', 'profile'].includes(route.type) ? 'home' : 'library';
      if (frame.current === null) frame.current = requestAnimationFrame(() => {
        frame.current = null;
        const latest = g.dx;
        draw(g.target || (detailBack && latest > 0) || swipeProfileId ? latest : latest * .12, g.width, g.target);
      });
    },
    onPointerUpCapture: (e: React.PointerEvent<HTMLElement>) => {
      const g = gesture.current; gesture.current = null;
      if (!g?.locked || g.id !== e.pointerId) return;
      if (frame.current !== null) { cancelAnimationFrame(frame.current); frame.current = null; }
      suppress.current = Date.now() + 600;
      const width = g.width;
      const distance = e.clientX - g.x;
      const crossedThreshold = Math.abs(distance) > Math.min(100, width * .24)
        || (Math.abs(distance) > 35 && Math.abs(g.velocity) > .55);
      if (openSpotifyDrawer && g.target === 'spotify-drawer') {
        reset();
        if (crossedThreshold && distance > 0) openSpotifyDrawer();
        return;
      }
      const commit = !!g.target && crossedThreshold && (current !== 'detail' || distance > 0);
      const back = swipeProfileId && crossedThreshold ? { type: 'profile', id: swipeProfileId } as const
        : detailBack && distance > 0 && crossedThreshold ? detailBack : undefined;
      if (back) {
        settling.current = true;
        const preview = swipeProfileId ? undefined : stageRouteKey(back);
        draw(Math.sign(distance) * width, width, preview, true);
        timer.current = setTimeout(() => {
          settling.current = false;
          arrivedBySwipe.current = true;
          navigate(back);
        }, reduced ? 0 : 245);
        return;
      }
      if (commit && g.target && current === 'detail') {
        settling.current = true; draw(width, width, g.target, true);
        timer.current = setTimeout(() => { settling.current = false; arrivedBySwipe.current = true; navigate({ type: g.target as Page }); }, reduced ? 0 : 245);
      } else if (commit && g.target) {
        landing.current = { from: current, dx: distance, width };
        arrivedBySwipe.current = true;
        navigate({ type: g.target as Page });
      } else {
        settling.current = true; draw(0, width, g.target, true, Math.sign(g.dx) || 1);
        timer.current = setTimeout(() => { settling.current = false; reset(); }, reduced ? 0 : 245);
      }
    },
    onPointerCancelCapture: (e: React.PointerEvent<HTMLElement>) => {
      const g = gesture.current;
      if (!g || g.id !== e.pointerId) return;
      gesture.current = null;
      if (!g.locked) return;
      if (frame.current !== null) { cancelAnimationFrame(frame.current); frame.current = null; }
      settling.current = true;
      draw(0, g.width, g.target, true, Math.sign(g.dx) || 1);
      timer.current = setTimeout(() => { settling.current = false; reset(); }, reduced ? 0 : 245);
    },
    onClickCapture: (e: React.MouseEvent) => { if (Date.now() < suppress.current) { e.preventDefault(); e.stopPropagation(); } },
  };
  const detail = (route: ViewRoute, active: boolean) => {
    switch (route.type) {
      case 'recap': return <ListeningHub tab={route.tab} />;
      case 'album': return <AlbumDetailView route={route} active={active} />;
      case 'following-artists': return <FollowingArtistsView active={active}/>;
      case 'suggested-artist-albums': return <SuggestedArtistAlbumsView active={active}/>;
      case 'artist': return <ArtistDetailView route={route} active={active} />;
      case 'playlist': return route.profileId ? <ProfilePlaylistView playlistId={route.id} profileId={route.profileId}/> : <PlaylistDetailView playlistId={route.id} reveal={active ? route.reveal : undefined} />;
      case 'shared-song': return <SharedSongView id={route.id} />;
      case 'podcast': return <PodcastDetailView show={route.show} from={route.from} active={active}/>;
      case 'liked': return <LikedSongsView />;
      case 'downloads': return <SettingsView section="downloads" fromHomeDownloads />;
      case 'settings': return <SettingsView section={route.section} active={active} />;
      case 'profile': return <ProfileView id={route.id} fromRecap={route.fromRecap} />;
      case 'profile-listening': return <ProfileListeningView id={route.id} section={route.section}/>;
      default: return <LibraryView />;
    }
  };
  return <div ref={stage} className="page-stage">
    <div className="page-backdrop" data-route-view={route.type} data-detail={current === 'detail' || undefined} aria-hidden="true" />
    {pages.map(name => <main key={name} ref={el => { panes.current[name] = el; }} id={current === name ? 'main-content-scroll' : undefined} aria-hidden={current !== name ? true : undefined} inert={current !== name} className="page-pane main-scroll" data-route-view={name} style={{ visibility: current === name ? 'visible' : 'hidden' }} {...(current === name ? handlers : {})}><div className="page-canvas"><div className="route-content">{name === 'home' ? openSpotifyDrawer ? <SpotifyHome/> : <HomeView /> : name === 'search' ? <SearchView /> : name === 'chat' ? <AiChatView active={route.type === 'chat'} playlistId={route.type === 'chat' ? route.playlistId : undefined}/> : <LibraryView />}</div></div></main>)}
    {detailEntries.map(entry => {
      const key = stageRouteKey(entry);
      const active = key === routeKey;
      return <motion.main key={key} layoutScroll ref={el => {
        if (el) panes.current[key] = el;
        else delete panes.current[key];
      }} id={active ? 'main-content-scroll' : undefined} aria-hidden={active ? undefined : true} inert={!active}
        className="page-pane main-scroll detail-pane" data-route-view={entry.type}
        style={{ visibility: active ? 'visible' : 'hidden' }} {...(active ? handlers : {})}
        onScroll={active ? e => positions.current.set(key, e.currentTarget.scrollTop) : undefined}>
        <div className="page-canvas"><div className="route-content">{detail(entry, active)}</div></div>
        {active && (catalogBack || artistDiscoveryBack || ['playlist', 'podcast', 'profile-listening'].includes(entry.type))
          && <div data-native-swipe aria-hidden="true" className="playlist-back-edge" />}
      </motion.main>;
    })}
  </div>;
}
