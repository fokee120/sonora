import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, ChartNoAxesCombined, Headphones, Heart, House, LoaderCircle, MessageCircle, MoreHorizontal, Volume2, VolumeX, X } from 'lucide-react';
import { animate, motion, useMotionValue, useReducedMotion } from 'motion/react';
import {createPortal} from 'react-dom';
import {ListeningReactionWheel} from '../components/common/ListeningReactionWheel.js';
import {notify} from '../components/common/ToastHost.js';
import { SongOptions } from '../components/common/SongOptions.js';
import { useApp } from '../context/AppContext.js';
import { Artwork } from '../components/common/Artwork.js';
import { Overlay } from '../components/common/Overlay.js';
import { useCloudAccount } from '../lib/cloudAccount.js';
import { loadProfileResource, profileAvatarResource } from '../lib/profileCache.js';
import { ProfilePhoto } from '../components/common/ProfilePhoto.js';
import { playerEngine } from '../lib/audio/PlayerEngine.js';
import { useListenTogether } from '../lib/listenTogether.js';
import { cachedListeningPreview, listeningPreviewUrl, warmListeningPreview } from '../lib/listeningPreview.js';
import { offlineManager } from '../lib/offline/OfflineManager.js';
import { createUuid } from '../lib/uuid.js';
import { listeningReactions, type ListeningAuthor, type ListeningComment, type ListeningPost, type ListeningReaction, type ListeningStamp } from '../lib/listeningFeed.js';
import { RecapView } from './RecapView.js';
import './listening-recap.css';
import { useServerFeatures } from '../lib/serverSync.js';

type Thread = Pick<ListeningPost, 'likes' | 'liked' | 'reaction' | 'reactions' | 'stamps'> & { comments: ListeningComment[] };
// The choice survives tab and route switches. Reloading starts muted.
let friendsAudioEnabled = false;
const feedPath = '/api/account/listening-feed';
const postKey = (post: ListeningPost) => JSON.stringify([post.author.id, post.id]);
const threadPath = (post: ListeningPost) => feedPath + '/' + encodeURIComponent(post.author.id) + '/' + encodeURIComponent(post.id);

async function readFeed<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...options, cache: 'no-store', signal: options?.signal ?? AbortSignal.timeout(12000) });
  if (!response.ok) {
    if (response.status === 404) throw new Error('This listen is no longer shared.');
    if (response.status === 409) {
      const details = await response.json().catch(() => ({}));
      throw new Error(details.error || 'This conversation has reached its comment limit.');
    }
    throw new Error('Couldn’t connect. Try again.');
  }
  return response.json();
}

function updateThread(post: ListeningPost, body: { stamp: {id:string;reaction:ListeningReaction | null} } | { text: string; id: string }) {
  return readFeed<Thread>(threadPath(post), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

export function ListeningHubButton() {
  const { navigate } = useApp();
  const serverFeatures = useServerFeatures();
  return <button type="button" className="player-icon listening-hub-link" title="Listening Recap" aria-label="Listening Recap" onClick={() => navigate(serverFeatures ? { type: 'recap' } : { type: 'recap', tab: 'mine' })}>
    <ChartNoAxesCombined size={22}/>
  </button>;
}

const tabSpring = {type:'spring', stiffness:340, damping:30} as const;

export function ListeningHubNavigation({ tab = 'friends' }: { tab?: 'friends' | 'mine' }) {
  const { navigate } = useApp();
  const serverFeatures = useServerFeatures();
  const reduced = useReducedMotion();
  return <motion.nav className="listening-hub-nav" aria-label="Listening Recap"
    initial={reduced ? false : {y:10,opacity:0}} animate={{y:0,opacity:1}} transition={tabSpring}>
    <motion.button type="button" className="listening-nav-home" aria-label="Home" title="Back to Home"
      whileTap={reduced ? undefined : {scale:.92}} onClick={() => navigate({type:'home'})}><House size={21}/></motion.button>
    {(!serverFeatures ? [{id:'mine', label:'My recap', Icon:ChartNoAxesCombined}] as const : [{id:'friends', label:'Friends', Icon:Headphones},{id:'mine', label:'My recap', Icon:ChartNoAxesCombined}] as const)
      .map(({id,label,Icon}) => <motion.button type="button" key={id} className="listening-nav-tab"
        aria-current={tab === id ? 'page' : undefined} whileTap={reduced ? undefined : {scale:.94}}
        onClick={() => { if (tab !== id) navigate({type:'recap',tab:id}); }}>
        {tab === id && <motion.span className="listening-nav-highlight" layoutId={reduced ? undefined : 'listening-active-tab'}
          transition={tabSpring} aria-hidden="true"/>}
        <Icon size={21}/><span>{label}</span>
      </motion.button>)}
  </motion.nav>;
}

export function ListeningHub({ tab = 'friends' }: { tab?: 'friends' | 'mine' }) {
  const reduced = useReducedMotion();
  const serverFeatures = useServerFeatures();
  const friends = serverFeatures && tab === 'friends';
  const panelMotion = (active: boolean, side: number) => ({
    initial:false as const,
    animate:{opacity:active ? 1 : 0, x:active || reduced ? 0 : side * 24},
    transition:reduced ? {duration:0} : {...tabSpring,opacity:{duration:.16}},
  });
  return <div className="listening-hub">
    <motion.div className="listening-tab-panel" data-active={friends} inert={!friends} aria-hidden={!friends}
      {...panelMotion(friends, -1)}><ListeningFeed active={friends}/></motion.div>
    <motion.div className="listening-tab-panel listening-mine-panel" data-active={!friends} inert={friends} aria-hidden={friends}
      {...panelMotion(!friends, 1)}>
      <header className="listening-hub-header"><h1>My recap</h1></header>
      <div className="listening-personal-scroll" tabIndex={0} aria-label="Your listening recap"><RecapView inHub/></div>
    </motion.div>
  </div>;
}

function ListeningFeed({active}:{active:boolean}) {
  const { isOnline, navigate } = useApp();
  const inRoom = !!useListenTogether()?.room;
  const [posts, setPosts] = useState<ListeningPost[]>();
  const [ownPosts, setOwnPosts] = useState<ListeningPost[]>([]);
  const [version, setVersion] = useState(0);
  const [limit, setLimit] = useState(8);
  const [load, setLoad] = useState(0);
  const [error, setError] = useState(false);
  const [preview, setPreview] = useState(() => playerEngine.getPreviewState());
  const ownedPreview = useRef<string>();
  const activePost = useRef<string>();
  const [unmuted, setUnmuted] = useState(() => friendsAudioEnabled);
  const more = useRef<HTMLButtonElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const [own, setOwn] = useState(false);
  const [slide, setSlide] = useState(0);
  const reduced = useReducedMotion();
  const scrollSpring = useRef<{stop():void}>();
  const [wheelHost, setWheelHost] = useState<HTMLDivElement | null>(null);
  const wheelOffset = useRef(0);
  const landing = useMotionValue(0);
  const landingSpring = useRef<{stop():void}>();
  const previousSlide = useRef(0);
  const pendingLanding = useRef(0);
  const visible = own ? ownPosts : (posts ?? []).slice(0, limit);

  const stopFeedPreview = useCallback(() => {
    if (ownedPreview.current && ownedPreview.current === playerEngine.getPreviewState().id) void playerEngine.stopPreview(false);
    ownedPreview.current = undefined;
    activePost.current = undefined;
  }, []);

  const stopScrollSpring = useCallback(() => {
    scrollSpring.current?.stop();
    scrollSpring.current = undefined;
    scroll.current?.removeAttribute('data-spring-scroll');
  }, []);

  useEffect(() => () => {
    stopScrollSpring();
    landingSpring.current?.stop();
  }, [stopScrollSpring]);

  function showSlide(index: number) {
    const container = scroll.current;
    const next = container?.querySelectorAll<HTMLElement>('.listening-slide')[index];
    if (!container || !next) return;
    stopScrollSpring();
    if (reduced) {
      container.scrollTop = next.offsetTop;
      return;
    }
    pendingLanding.current = 0;
    container.setAttribute('data-spring-scroll','');
    scrollSpring.current = animate(container.scrollTop, next.offsetTop, {
      type:'spring', stiffness:260, damping:27, restDelta:.6, restSpeed:5,
      onUpdate: position => { container.scrollTop = position; },
      onComplete: () => {
        container.scrollTop = next.offsetTop;
        container.removeAttribute('data-spring-scroll');
        scrollSpring.current = undefined;
      },
    });
  }

  function switchActivity() {
    stopScrollSpring();
    stopFeedPreview();
    pendingLanding.current = 0;
    previousSlide.current = 0;
    scroll.current?.scrollTo({top:0, behavior:'instant'});
    setSlide(0);
    setOwn(value => !value);
  }

  useEffect(() => {
    if (!isOnline) { setPosts(undefined); return; }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]);
    setError(false);
    // A discarded mount should not start an extra feed request.
    queueMicrotask(async () => {
      if (controller.signal.aborted) return;
      try {
        const {posts,ownPosts = []} = await readFeed<{posts: ListeningPost[]; ownPosts?: ListeningPost[]}>(feedPath,{signal});
        if (controller.signal.aborted) return;
        setPosts(posts);
        setOwnPosts(ownPosts);
        setVersion(value => value + 1);
        setLimit(8);
      } catch {
        if (!controller.signal.aborted) setError(true);
      }
    });
    return () => controller.abort();
  }, [isOnline, load]);

  useEffect(() => {
    const unsubscribe = playerEngine.subscribePreview(setPreview);
    return () => {
      unsubscribe();
      stopFeedPreview();
    };
  }, [stopFeedPreview]);

  useEffect(() => {
    if (!more.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setLimit(limit + 8);
    }, { root: scroll.current, rootMargin: '240px' });
    observer.observe(more.current);
    return () => observer.disconnect();
  }, [posts, limit, own]);

  const currentPost = visible[slide];
  const nextPost = visible[slide + 1];
  const startPreview = useCallback((post: ListeningPost) => {
    const key = postKey(post);
    if (activePost.current === key) return;
    stopFeedPreview();
    const url = post.previewable ? listeningPreviewUrl(post.track) : undefined;
    if (!url) return;
    ownedPreview.current = post.track.id;
    activePost.current = key;
    void playerEngine.previewTrack(post.track, {url, blob: cachedListeningPreview(url)});
  }, [stopFeedPreview]);

  useEffect(() => {
    if (!active || !unmuted || !isOnline || inRoom || !currentPost || document.hidden) {
      stopFeedPreview();
      return;
    }
    if (activePost.current === postKey(currentPost)) return;
    stopFeedPreview();
    const settle = setTimeout(() => startPreview(currentPost), 85);
    return () => clearTimeout(settle);
  }, [active, unmuted, isOnline, inRoom, currentPost, startPreview, stopFeedPreview]);

  const warmCurrentUrl = !unmuted && currentPost?.previewable && !offlineManager.isTrackDownloaded(currentPost.track.id)
    ? listeningPreviewUrl(currentPost.track) : undefined;
  const warmNextUrl = nextPost?.previewable && !offlineManager.isTrackDownloaded(nextPost.track.id)
    ? listeningPreviewUrl(nextPost.track) : undefined;
  useEffect(() => {
    const network = (navigator as Navigator & {connection?: {saveData?: boolean; effectiveType?: string}}).connection;
    if (!isOnline || inRoom || document.hidden || network?.saveData || network?.effectiveType?.endsWith('2g')) return;
    const controller = new AbortController();
    for (const url of new Set([warmCurrentUrl,warmNextUrl])) {
      if (url) void warmListeningPreview(url, controller.signal);
    }
    return () => controller.abort();
  }, [isOnline, inRoom, warmCurrentUrl, warmNextUrl]);

  function togglePreview(post: ListeningPost) {
    friendsAudioEnabled = !friendsAudioEnabled;
    setUnmuted(friendsAudioEnabled);
    if (friendsAudioEnabled) startPreview(post);
    else stopFeedPreview();
  }

  const card = (post: ListeningPost, index: number) => <React.Fragment key={JSON.stringify([version,post.author.id,post.id])}>
    <ListeningCard post={post} previewAllowed={!inRoom} unmuted={unmuted} showArtwork={Math.abs(slide - index) < 3}
      wheelHost={active && slide === index ? wheelHost : null} wheelOffset={wheelOffset}
      preview={index === slide && preview.id === post.track.id ? preview.status : 'idle'} togglePreview={() => togglePreview(post)}
      openProfile={() => navigate({ type: 'profile', id: post.author.id, fromRecap: true })}/>
  </React.Fragment>;

  return <section className="listening-feed" aria-label="Friends’ recent listens">
    <div className="listening-reel" ref={scroll} tabIndex={0} aria-label="Swipe or scroll to the next listen"
      onPointerDown={stopScrollSpring} onWheel={stopScrollSpring}
      onScroll={event => {
        const pane = event.currentTarget;
        const next = Math.min(visible.length - 1, Math.round(pane.scrollTop / Math.max(1,pane.clientHeight)));
        if (next < 0) return;
        if (next !== previousSlide.current) {
          landingSpring.current?.stop();
          landing.set(0);
          if (!scrollSpring.current) pendingLanding.current = Math.sign(next - previousSlide.current);
          previousSlide.current = next;
          setSlide(next);
        }
        if (!reduced && pendingLanding.current && Math.abs(pane.scrollTop - next * pane.clientHeight) < 25) {
          const direction = pendingLanding.current;
          pendingLanding.current = 0;
          landingSpring.current?.stop();
          // Rebound as the native snap arrives, never after an idle timer.
          landingSpring.current = animate(landing, [0, -direction*7, direction*2, 0], {
            duration:.36,times:[0,.31,.64,1],ease:'easeOut',
          });
        }
      }}
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          showSlide(slide + (event.key === 'ArrowDown' ? 1 : -1));
        }
      }}>
      {!isOnline ? <p className="listening-message">Friends’ listens are available when you’re online.</p>
        : error && !posts ? <div role="alert" className="listening-message"><p>The feed couldn’t load.</p><button type="button" className="action-button" onClick={() => setLoad(value => value + 1)}>Try again</button></div>
        : !posts ? <p role="status" className="listening-message">Loading recent listens…</p>
        : !visible.length ? <p className="listening-message">No shared listens this week. Recent plays appear here when people you follow share their listening history.</p>
        : null}
            {isOnline && visible.map((post, index) => <div className="listening-slide" key={postKey(post)}>
        <motion.div className="listening-slide-content" style={{y:index === slide ? landing : 0}}>{card(post, index)}</motion.div>
      </div>)}
      {isOnline && !own && !!posts?.length && posts.length > limit && <div className="listening-reel-more">
        <button ref={more} className="action-button" onClick={() => setLimit(value => value + 8)}>Show more listens</button>
      </div>}
    </div>
    {isOnline && !!ownPosts.length && <button className="player-icon listening-activity-toggle" type="button"
      aria-pressed={own} aria-label={own ? 'Back to friends’ listens' : 'Activity on your listens'}
      title={own ? 'Back to friends’ listens' : 'Activity on your listens'} onClick={switchActivity}><Bell size={18}/></button>}
    <div className="listening-reaction-dock" ref={setWheelHost} data-has-posts={isOnline && !!visible.length}/>
  </section>;
}

function listenTime(time: number) {
  const minutes = Math.max(0, Math.floor((Date.now() - time) / 60000));
  if (minutes < 1) return 'Just now';
  const relative = new Intl.RelativeTimeFormat(undefined, {numeric:'auto'});
  if (minutes < 60) return relative.format(-minutes, 'minute');
  if (minutes < 1440) return relative.format(-Math.floor(minutes / 60), 'hour');
  return relative.format(-Math.floor(minutes / 1440), 'day');
}

function ListeningCard({ post, preview, previewAllowed, unmuted, showArtwork, togglePreview, openProfile, wheelHost, wheelOffset }: {
  post: ListeningPost; preview: string; previewAllowed: boolean; unmuted: boolean; showArtwork: boolean;
  togglePreview: () => void; openProfile: () => void; wheelHost: HTMLDivElement | null; wheelOffset: {current:number};
}) {
  const [thread, setThread] = useState<Thread>();
  const [open, setOpen] = useState(false);
  const {isDownloaded, isFavorite, saveLikedSong, toggleFavorite} = useApp();
  const [songMenu, setSongMenu] = useState(false);
  const [reacting, setReacting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [reactionsOpen, setReactionsOpen] = useState(false);
  const [flight, setFlight] = useState<{stamp:ListeningStamp; startX:number; startY:number; dx:number; dy:number}>();
  const stampArea = useRef<HTMLDivElement>(null);
  const visible = useRef(false);
  const request = useRef<{id:string; reaction:ListeningReaction | null}>();
  const reduced = useReducedMotion();
  const saved = isFavorite(post.track.id);
  const summary = thread ?? post;
  const stamps: ListeningStamp[] = summary.stamps ?? [];
  const mine = stamps.find(stamp => stamp.mine);
  const selected = new Set<ListeningReaction>(mine ? [mine.reaction] : []);
  useEffect(() => {
    visible.current = !!wheelHost;
    if (!wheelHost) setFlight(undefined);
    return () => { visible.current = false; };
  },[wheelHost]);

  async function react(reaction: ListeningReaction, origin: HTMLElement) {
    if (reacting) return;
    setFlight(undefined);
    const source = origin.querySelector('.listening-reaction-disc')?.getBoundingClientRect() ?? origin.getBoundingClientRect();
    const choice = mine?.reaction === reaction ? null : reaction;
    if (request.current?.reaction !== choice) request.current = {id:createUuid(),reaction:choice};
    const pending = request.current;
    setReacting(true);
    setError('');
    try {
      const updated = await updateThread(post, {stamp:pending});
      request.current = undefined;
      const stamp = updated.stamps?.find(item => item.mine && item.id === pending.id);
      const destination = stampArea.current?.getBoundingClientRect();
      if (visible.current && !reduced && stamp && destination) {
        const startX = source.left + source.width / 2, startY = source.top + source.height / 2;
        setFlight({stamp,startX,startY,dx:destination.left + stamp.x * destination.width - startX,
          dy:destination.top + stamp.y * destination.height - startY});
      }
      setThread(updated);
    } catch (failure) { setError((failure as Error).message); }
    finally { setReacting(false); }
  }

  async function saveSong() {
    if (saving) return;
    setSaving(true);
    try {
      if (saved) await toggleFavorite(post.track.id);
      else await saveLikedSong(post.track);
      notify(saved ? 'Removed from Liked Songs' : 'Saved to Liked Songs');
    } catch { notify('Could not update Liked Songs. Try again.',true); }
    finally { setSaving(false); }
  }

  return <article className="listening-post">
    <header>
      <button className="listening-author" type="button" onClick={openProfile}><ProfilePhoto className="listening-avatar" profileId={post.author.id} picture={post.author.picture} initials={post.author.name.charAt(0)}/><strong>{post.author.name}</strong></button>
      <time dateTime={new Date(post.playedAt).toISOString()}>{listenTime(post.playedAt)}</time>
    </header>
    <div className="listening-cover">
      {showArtwork && <Artwork track={post.track} alt={post.track.album || post.track.title} fadeIn={false} preferSharp/>}
      {showArtwork && <div className="listening-stamps" ref={stampArea}>
        {stamps.filter(stamp => !stamp.mine || flight?.stamp.id !== stamp.id).map(stamp => {
          const item = listeningReactions.find(reaction => reaction.id === stamp.reaction);
          return <button type="button" key={stamp.author.id + ':' + stamp.id}
            className="listening-stamp" aria-label={stamp.author.name + ' reacted with ' + item?.label}
            aria-haspopup="dialog" onClick={() => setReactionsOpen(true)}
            style={{left:(stamp.x*100)+'%',top:(stamp.y*100)+'%'}}>
            <span aria-hidden="true" style={{rotate:stamp.rotation+'deg'}}>{item?.symbol}</span>
          </button>;
        })}
      </div>}
      <div className="listening-actions">
        {post.previewable && <button type="button" className="listening-preview" disabled={!previewAllowed}
          aria-pressed={previewAllowed && unmuted} aria-label={unmuted ? 'Mute previews' : 'Unmute previews'}
          title={previewAllowed ? undefined : 'Previews are unavailable during Listen Together'} onClick={togglePreview}>
          {unmuted && preview === 'loading' && <LoaderCircle size={13} className="listening-preview-loading" aria-hidden="true"/>}
          {unmuted && previewAllowed ? <Volume2 size={21}/> : <VolumeX size={21}/>}
        </button>}
        <button type="button" aria-label={saved ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
          title={saved ? 'Remove from Liked Songs' : 'Save to Liked Songs'} aria-pressed={saved} disabled={saving}
          onClick={() => void saveSong()}><Heart size={21} fill={saved ? 'currentColor' : 'none'}/></button>
        <button type="button" aria-label={'Options for ' + post.track.title} title="More song options" aria-haspopup="dialog" onClick={() => setSongMenu(true)}><MoreHorizontal size={22}/></button>
        <button type="button" aria-label="Open comments" disabled={reacting} onClick={() => setOpen(true)}><MessageCircle size={21}/>{thread?.comments.length ?? post.comments}</button>
      </div>
    </div>
    <div className="listening-post-body">
      <h3>{post.track.title}</h3><p>{post.track.artist}</p>
      {preview === 'error' && <p role="alert">Preview unavailable. Mute and unmute to try again.</p>}
      {error && <p role="alert">{error}</p>}
    </div>
    {wheelHost && createPortal(<ListeningReactionWheel selected={selected} onReact={(choice,origin) => void react(choice,origin)}
      busy={reacting} offset={wheelOffset}/>,wheelHost)}
    {flight && createPortal(<motion.span key={flight.stamp.id} className="listening-stamp-flight" aria-hidden="true"
      style={{left:flight.startX,top:flight.startY}}
      initial={{x:0,y:0,scale:.7,rotate:0}}
      animate={{x:[0,flight.dx*.56,flight.dx,flight.dx],y:[0,flight.dy*.68-24,flight.dy,flight.dy],
        scale:[.7,1.42,.78,1],rotate:[0,flight.stamp.rotation*.65,flight.stamp.rotation,flight.stamp.rotation]}}
      transition={{duration:.53,times:[0,.53,.84,1],ease:['easeOut','easeIn','easeOut']}}
      onAnimationComplete={() => setFlight(current => current?.stamp.id === flight.stamp.id ? undefined : current)}>
      {listeningReactions.find(reaction => reaction.id === flight.stamp.reaction)?.symbol}
    </motion.span>,document.body)}
    {reactionsOpen && <ListeningReactionList post={post} stamps={stamps} onClose={() => setReactionsOpen(false)} onChange={setThread}/>}
    {songMenu && <SongOptions track={post.track} playable={post.previewable || isDownloaded(post.track.id)} onClose={() => setSongMenu(false)}/>}
    {open && <CommentThread post={post} onClose={() => setOpen(false)} onChange={setThread}/>}
  </article>;
}

function ReactionAvatar({ author }: {author:ListeningAuthor}) {
  const viewer = useCloudAccount().profile?.uid;
  const [picture,setPicture] = useState(author.picture);
  useEffect(() => {
    setPicture(author.picture);
    if (!viewer || author.picture) return;
    let active = true;
    void loadProfileResource<{picture?:string}>(viewer,profileAvatarResource(author.id))
      .then(data => {if (active) setPicture(data.picture);})
      .catch(() => {});
    return () => {active = false;};
  },[viewer,author.id,author.picture]);
  return <ProfilePhoto profileId={author.id} picture={picture} initials={author.name.charAt(0)} className="listening-avatar"/>;
}

function ListeningReactionList({post,stamps,onClose,onChange}:{
  post:ListeningPost; stamps:ListeningStamp[]; onClose:() => void; onChange:(thread:Thread) => void;
}) {
  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(12000)]);
    void readFeed<Thread>(threadPath(post),{signal}).then(thread => {
      if (!controller.signal.aborted) onChange(thread);
    }).catch(() => { /* Keep the reactions already shown in the feed. */ });
    return () => controller.abort();
  },[post,onChange]);

  return <Overlay isOpen label="Reactions on this listen" onClose={onClose}>
    <section className="listening-stamp-detail">
      <header><div><h2>Reactions</h2><p>{post.track.title}</p></div>
        <button type="button" className="player-icon" aria-label="Close reaction details" onClick={onClose}><X size={20}/></button>
      </header>
      {stamps.length ? <ul>{stamps.map(stamp => {
        const reaction = listeningReactions.find(choice => choice.id === stamp.reaction);
        return <li key={stamp.author.id}>
          <ReactionAvatar author={stamp.author}/><strong>{stamp.author.name}</strong>
          <span className="listening-reaction-list-symbol" aria-label={reaction?.label} title={reaction?.label}>{reaction?.symbol}</span>
        </li>;
      })}</ul> : <p>No reactions yet.</p>}
    </section>
  </Overlay>;
}

function CommentThread({ post, onClose, onChange }: { post: ListeningPost; onClose: () => void; onChange: (thread: Thread) => void }) {
  const [thread, setThread] = useState<Thread>();
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [sending, setSending] = useState(false);
  const pending = useRef<{ id: string; text: string }>();
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]);
    void readFeed<Thread>(threadPath(post), { signal }).then(value => {
      if (controller.signal.aborted) return;
      setThread(value);
      onChange(value);
    }).catch(failure => { if (!controller.signal.aborted) setError(failure.message); });
    return () => controller.abort();
  }, [post, onChange, attempt]);
  async function send(event: React.FormEvent) {
    event.preventDefault();
    if (sending || !draft.trim()) return;
    const text = draft.trim();
    if (pending.current?.text !== text) pending.current = { id: createUuid(), text };
    setSending(true);
    setError('');
    try {
      const value = await updateThread(post, pending.current);
      pending.current = undefined;
      setThread(value);
      onChange(value);
      setDraft('');
    } catch (failure) { setError((failure as Error).message); }
    finally { setSending(false); }
  }
  return <Overlay isOpen variant="comments" label="Comments" onClose={onClose}>
    <section className="listening-comments">
      <header><div><h2>Comments</h2><p>{post.track.title}</p></div><button type="button" className="player-icon" aria-label="Close comments" onClick={onClose}><X size={21}/></button></header>
      <div className="listening-comments-list" aria-live="polite">
        {!thread && !error && <p>Loading comments…</p>}
        {!!thread && !thread.comments.length && <p>Start the conversation.</p>}
        {thread?.comments.map(comment => <div key={comment.author.id + ':' + comment.id} className="listening-comment">
          <ProfilePhoto className="listening-avatar" profileId={comment.author.id} picture={comment.author.picture} initials={comment.author.name.charAt(0)}/>
          <div><strong>{comment.author.name}</strong><p>{comment.text}</p></div>
        </div>)}
      </div>
      {error && <p role="alert">{error} {!thread && <button type="button" className="text-button" onClick={() => setAttempt(value => value + 1)}>Try again</button>}</p>}
      <form onSubmit={send}><input aria-label="Write a comment" placeholder="Write a comment…" maxLength={500} readOnly={sending} enterKeyHint="send" value={draft} onChange={event => setDraft(event.target.value)}/><button className="action-button" disabled={sending || !thread || !draft.trim()}>Post</button></form>
    </section>
  </Overlay>;
}
