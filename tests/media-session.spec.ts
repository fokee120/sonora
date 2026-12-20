import { test, expect, type Page } from '@playwright/test';

test.use({ serviceWorkers: 'block' });
const tracks = ['abcdefghijk', 'lmnopqrstuv'].map((id, index) => ({
  id: `ytm:${id}`, source: 'ytmusic', sourceId: id, cloudKey: `ytmusic://${id}`,
  title: index ? 'Second song' : 'First song', artist: 'Fixture', album: 'Album', duration: 180,
  artworkUrl: `https://yt3.googleusercontent.com/cover-${index}=w60-h60-l90-rj`,
}));

test.beforeEach(async ({ page }, info) => {
  await page.addInitScript(({ unsupported, ios }) => {
    if (ios) Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1' });
    const handlers: Record<string, any> = {};
    (window as any).__mediaHandlers = handlers;
    const session = navigator.mediaSession;
    if (!session) return;
    const original = session.setActionHandler.bind(session);
    session.setActionHandler = (action, handler) => {
      if (unsupported && action === 'seekto') throw new DOMException('Unsupported', 'NotSupportedError');
      handlers[action] = handler;
      original(action, handler);
    };
    const audios: any[] = []; (window as any).__mediaAudios = audios;
    class AudioFixture extends EventTarget {
      private url = '';
      get src() { return this.url; }
      set src(value: string) {
        this.url = value;
        if (value) { this.error = null; this.ended = false; }
        if (value.includes('seekRevision') || value.includes('/source')) queueMicrotask(() => {
          if (this.url !== value) return;
          this.currentTime = 0;
          if (value.includes('/source')) this.duration = 180;
          this.dispatchEvent(new Event('loadedmetadata'));
        });
      }
      currentTime = 0; duration = Infinity; volume = 1; playbackRate = 1; preload = ''; paused = true; ended = false; error = null;
      buffered = { length: 0, end: () => 0 };
      constructor() { super(); audios.push(this); }
      play() { this.paused = false; queueMicrotask(() => this.dispatchEvent(new Event('playing'))); return Promise.resolve(); }
      pause() { this.paused = true; this.dispatchEvent(new Event('pause')); }
      removeAttribute() { this.src = ''; } load() {}
    }
    (window as any).Audio = AudioFixture;
  }, { unsupported: info.title.includes('unsupported'), ios: info.title.includes('iOS') });
  await page.route('**/api/**', route => route.fulfill({
    json: new URL(route.request().url()).pathname === '/api/account/session'
      ? { profile: { uid: 'fixture', displayName: 'Fixture' }, expiresAt: Date.now() + 86400000 }
      : { status: 'ok', unchanged: true, tracks: [], albums: [], artists: [] },
  }));
  await page.goto('/');
  await page.getByRole('navigation', { name: /^(Main|Desktop) navigation$/ }).waitFor();
  test.skip(!await page.evaluate(() => !!navigator.mediaSession && typeof MediaMetadata !== 'undefined'), 'This browser build does not expose the Media Session API; native lock-screen controls require a supported browser/device.');
  await page.evaluate(async tracks => {
    const dbPath = '/src/lib/db.ts', artPath = '/src/lib/artwork.ts';
    const db = await (await import(dbPath)).getDB();
    const { highQualityArtwork } = await import(artPath);
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1200;
    const ctx = canvas.getContext('2d')!; ctx.fillStyle = '#426386'; ctx.fillRect(0, 0, 1200, 1200);
    const image = await new Promise<Blob>(resolve => canvas.toBlob(blob => resolve(blob!), 'image/png'));
    for (const track of tracks) await db.put('artworks', {
      id: `hq:${track.id}`, bytes: await image.arrayBuffer(), mimeType: 'image/png', cachedAt: Date.now(), sourceUrl: highQualityArtwork(track.artworkUrl),
    });
  }, tracks);
});

async function start(page: Page, index = 0) {
  await page.evaluate(async ({ tracks, index }) => {
    const path = '/src/lib/audio/PlayerEngine.ts';
    await (await import(path)).playerEngine.playTrack(tracks[index], tracks);
  }, { tracks, index });
}

test('iOS Previous restarts after three seconds and skips near the beginning', async ({ page }) => {
  await start(page, 1);
  const result = await page.evaluate(async () => {
    const handlers = (window as any).__mediaHandlers;
    const path = '/src/lib/audio/PlayerEngine.ts'; const engine = (await import(path)).playerEngine;
    const audio = (window as any).__mediaAudios.at(-1);
    audio.currentTime = 45;
    audio.dispatchEvent(new Event('timeupdate'));
    handlers.previoustrack();
    const oldPaused = audio.paused;
    await new Promise(resolve => setTimeout(resolve, 20));
    const restarted = engine.getState();
    handlers.previoustrack();
    await new Promise(resolve => setTimeout(resolve, 20));
    return { oldPaused, restarted: restarted.currentTrack?.id, position: restarted.currentTime,
      previous: engine.getState().currentTrack?.id, back: handlers.seekbackward, forward: handlers.seekforward, seekTo: typeof handlers.seekto };
  });
  expect(result).toEqual({ oldPaused: false, restarted: tracks[1].id, position: 0,
    previous: tracks[0].id, back: null, forward: null, seekTo: 'function' });
});

test('iOS streaming seeks stay on one source and resume at the latest requested timestamp', async ({ page }) => {
  await start(page);
  const result = await page.evaluate(async () => {
    const path = '/src/lib/audio/PlayerEngine.ts'; const engine = (await import(path)).playerEngine;
    const old = (window as any).__mediaAudios.at(-1);
    const src = old.src;
    old.currentTime = 21; old.dispatchEvent(new Event('timeupdate'));
    engine.seek(42);
    const pausedImmediately = old.paused;
    engine.seek(76);
    await new Promise(resolve => setTimeout(resolve, 25));
    const audio = (window as any).__mediaAudios.at(-1);
    return { pausedImmediately, position: engine.getState().currentTime, sameSource: audio.src === src, muted: audio.muted, playing: engine.getState().isPlaying };
  });
  expect(result).toEqual({ pausedImmediately: false, position: 76, sameSource: true, muted: false, playing: true });
});

test('metadata advertises actual full-resolution pixels and their correct image type', async ({ page }) => {
  await start(page);
  await expect.poll(() => page.evaluate(() => navigator.mediaSession.metadata?.artwork[0]?.sizes)).toBe('1200x1200');
  const result = await page.evaluate(async () => {
    const metadata = navigator.mediaSession.metadata!, artwork = metadata.artwork[0];
    const image = new Image(); image.src = artwork.src; await image.decode();
    return { title: metadata.title, count: metadata.artwork.length, type: artwork.type, local: artwork.src.startsWith('data:image/png'), width: image.naturalWidth, height: image.naturalHeight };
  });
  expect(result).toEqual({ title: 'First song', count: 1, type: 'image/png', local: true, width: 1200, height: 1200 });
});

test('downloaded artwork is supplied to the lock screen without network access', async ({ page, context, browserName }) => {
  await page.evaluate(async tracks=>{const path='/src/lib/offline/OfflineManager.ts';const manager=(await import(path)).offlineManager;for(const track of tracks)(manager as any).downloadsCache.set(track.id,{trackId:track.id,status:'completed',progress:100});},tracks);
  if (browserName === 'webkit') {
    await page.unroute('**/api/**'); await context.route(/^https?:\/\//, route => route.abort('internetdisconnected'));
  } else await context.setOffline(true);
  await start(page);
  await expect.poll(() => page.evaluate(() => navigator.mediaSession.metadata?.artwork[0]?.src.startsWith('data:image/png'))).toBe(true);
  expect(await page.evaluate(() => navigator.mediaSession.metadata?.artwork[0]?.sizes)).toBe('1200x1200');
});

test('a delayed previous cover cannot replace the next song on the lock screen', async ({ page }) => {
  await page.evaluate(() => {
    const original = FileReader.prototype.readAsDataURL; let first = true;
    FileReader.prototype.readAsDataURL = function(blob) {
      if (!first) { original.call(this, blob); return; }
      first = false;
      (window as any).__oldCoverFinished = new Promise<void>(resolve => this.addEventListener('loadend', () => queueMicrotask(resolve), { once: true }));
      (window as any).__releaseCover = () => original.call(this, blob);
    };
  });
  await start(page);
  await expect.poll(() => page.evaluate(() => typeof (window as any).__releaseCover)).toBe('function');
  await start(page, 1);
  await expect.poll(() => page.evaluate(() => navigator.mediaSession.metadata?.artwork[0]?.sizes)).toBe('1200x1200');
  await page.evaluate(async () => { (window as any).__releaseCover(); await (window as any).__oldCoverFinished; });
  expect(await page.evaluate(() => navigator.mediaSession.metadata?.title)).toBe('Second song');
});

test('an unsupported optional action does not prevent track controls from being registered', async ({ page }) => {
  const handlers = await page.evaluate(() => {
    const value = (window as any).__mediaHandlers;
    return { next: typeof value.nexttrack, previous: typeof value.previoustrack, back: value.seekbackward, forward: value.seekforward };
  });
  expect(handlers).toEqual({ next: 'function', previous: 'function', back: null, forward: null });
});


test('iOS advertises track buttons and disables ten-second commands', async ({ page }) => {
  await start(page);
  const result = await page.evaluate(() => {
    const handlers = (window as any).__mediaHandlers;
    return { next: typeof handlers.nexttrack, previous: typeof handlers.previoustrack, forward: handlers.seekforward, back: handlers.seekbackward };
  });
  expect(result).toEqual({ next: 'function', previous: 'function', forward: null, back: null });
});

test('iOS track controls are restored after the audio session starts again', async ({ page }) => {
  await start(page);
  const handlers = await page.evaluate(() => {
    const handlers = (window as any).__mediaHandlers;
    for (const key of ['nexttrack', 'previoustrack', 'seekforward', 'seekbackward']) handlers[key] = null;
    (window as any).__mediaAudios.at(-1).dispatchEvent(new Event('playing'));
    return Object.fromEntries(Object.entries(handlers).map(([key, value]) => [key, value === null ? 'disabled' : typeof value]));
  });
  expect(handlers).toMatchObject({ nexttrack: 'function', previoustrack: 'function', seekforward: 'disabled', seekbackward: 'disabled' });
});

test('iOS ignores stale pause events without overwriting browser-owned playback state', async ({ page }) => {
  await start(page);
  const playing = await page.evaluate(async () => { const path='/src/lib/audio/PlayerEngine.ts';const engine=(await import(path)).playerEngine;const audio=(window as any).__mediaAudios.at(-1);audio.dispatchEvent(new Event('pause'));navigator.mediaSession.playbackState='paused';audio.currentTime=2;audio.dispatchEvent(new Event('timeupdate'));return {playing:engine.getState().isPlaying,native:navigator.mediaSession.playbackState}; });
  expect(playing).toEqual({playing:true,native:'paused'});
  await page.evaluate(async()=>{const path='/src/lib/audio/PlayerEngine.ts';(await import(path)).playerEngine.pause();});
  await page.waitForTimeout(1200);
  expect(await page.evaluate(async()=>{const path='/src/lib/audio/PlayerEngine.ts';return {playing:(await import(path)).playerEngine.getState().isPlaying,native:navigator.mediaSession.playbackState};})).toEqual({playing:false,native:'paused'});
});


test('iOS automatically advances a queue on the same unlocked audio element', async ({ page }) => {
  await start(page);
  const result = await page.evaluate(async () => {
    const path = '/src/lib/audio/PlayerEngine.ts'; const engine = (await import(path)).playerEngine;
    const audios = (window as any).__mediaAudios;
    const first = audios.at(-1), count = audios.length;
    first.ended = true;
    first.dispatchEvent(new Event('ended'));
    await new Promise(resolve => setTimeout(resolve, 20));
    return { same: first === audios.at(-1), addedPlayers: audios.length - count,
      nextId: engine.getState().currentTrack?.id };
  });
  expect(result).toEqual({ same: true, addedPlayers: 0, nextId: tracks[1].id });
  await expect.poll(() => page.evaluate(async () => { const path='/src/lib/audio/PlayerEngine.ts'; return (await import(path)).playerEngine.getState().isPlaying; })).toBe(true);
});

test('iOS interface sounds never create a competing audio session', async ({ page }) => {
  expect(await page.evaluate(async () => {
    let created = 0;
    (window as any).AudioContext = class { constructor() { created++; } };
    const path = '/src/lib/uiFeedback.ts'; (await import(path)).playUiSound('tap');
    return created;
  })).toBe(0);
});


test('iOS repeated lock-screen taps cannot accumulate queue changes while switching', async ({ page }) => {
  await start(page);
  const result = await page.evaluate(async tracks => {
    const path = '/src/lib/audio/PlayerEngine.ts'; const engine = (await import(path)).playerEngine;
    const queue = [tracks[0], tracks[1], { ...tracks[1], id: 'ytm:12345678901', sourceId: '12345678901' }];
    engine.setQueue(queue, queue[0]);
    const handlers = (window as any).__mediaHandlers;
    handlers.nexttrack(); handlers.nexttrack(); handlers.previoustrack();
    await new Promise(resolve => setTimeout(resolve, 20));
    return engine.getState().currentTrack?.id;
  }, tracks);
  expect(result).toBe(tracks[1].id);
});



test('iOS native playback inference never declares the active media session inactive',async({page})=>{
 await page.evaluate(()=>{
  (window as any).__stateWrites=[];
  Object.defineProperty(navigator.mediaSession,'playbackState',{configurable:true,get:()=>'playing',set:value=>(window as any).__stateWrites.push(value)});
 });
 await start(page);
 await page.evaluate(async()=>{const p='/src/lib/audio/PlayerEngine.ts';const e=(await import(p)).playerEngine;e.pause();window.dispatchEvent(new PageTransitionEvent('pageshow'));await e.play();});
 await page.waitForTimeout(1200);
 expect(await page.evaluate(()=>(window as any).__stateWrites)).toEqual([]);
});

test('iOS resume diagnostics distinguish a playing event from an advancing clock and capture interrupted audio session',async({page})=>{
 const reports:any[]=[];
 await page.route('**/api/player-controls-diagnostic',async route=>{reports.push(route.request().postDataJSON());await route.fulfill({status:204});});
 await start(page);
 await page.evaluate(()=>{Object.defineProperty(navigator,'audioSession',{configurable:true,value:{type:'playback',state:'interrupted'}});(window as any).__mediaHandlers.pause();Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});(window as any).__mediaHandlers.play();});
 await expect.poll(()=>reports.filter(p=>p.details?.action==='resumeClock').map(p=>p.details)).toContainEqual(expect.objectContaining({play:'clockStopped',queued:'sessionInterrupted',visibility:'hidden'}));
});

test('iOS resume diagnostics report actual clock progress once without treating it as audible output',async({page})=>{
 const reports:any[]=[];
 await page.route('**/api/player-controls-diagnostic',async route=>{reports.push(route.request().postDataJSON());await route.fulfill({status:204});});
 await start(page);
 await page.evaluate(()=>{(window as any).__mediaHandlers.pause();(window as any).__mediaHandlers.play();const a=(window as any).__mediaAudios.at(-1);a.currentTime+=1;a.dispatchEvent(new Event('timeupdate'));});
 await expect.poll(()=>reports.filter(p=>p.details?.action==='resumeClock').length).toBe(1);
 expect(reports.find(p=>p.details?.action==='resumeClock').details.play).toBe('clockAdvancing');
 await page.waitForTimeout(1200);
 expect(reports.filter(p=>p.details?.action==='resumeClock')).toHaveLength(1);
});

test('iOS a new pause cancels pending resume diagnostics',async({page})=>{
 const reports:any[]=[];
 await page.route('**/api/player-controls-diagnostic',async route=>{reports.push(route.request().postDataJSON());await route.fulfill({status:204});});
 await start(page);
 await page.evaluate(()=>{(window as any).__mediaHandlers.pause();(window as any).__mediaHandlers.play();(window as any).__mediaHandlers.pause();});
 await page.waitForTimeout(1200);
 expect(reports.filter(p=>p.details?.action==='resumeClock')).toHaveLength(0);
});

test('iOS long-pause remote Play reaches the attached native source before suspended cache or network work', async ({page})=>{
 await start(page);
 const result=await page.evaluate(async()=>{
  const p='/src/lib/audio/PlayerEngine.ts', d='/src/lib/db.ts';
  const engine=(await import(p)).playerEngine as any, db=(await import(d)).dbService;
  const audio=engine.audio,src=audio.src;
  audio.currentTime=47;audio.dispatchEvent(new Event('timeupdate'));
  (window as any).__mediaHandlers.pause();
  Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
  engine.pausedAt=Date.now()-120_000;
  let reads=0,plays=0;
  // Model IndexedDB staying suspended until foreground.
  db.getSetting=()=>{reads++;return new Promise(()=>{});};
  const playOriginal=audio.play.bind(audio);
  audio.play=()=>{plays++;return playOriginal();};
  (window as any).__mediaHandlers.play();
  // Do not yield: native play must happen inside the remote-command turn.
  return {plays,reads,sameSource:audio.src===src,position:engine.getState().currentTime};
 });
 expect(result).toEqual({plays:1,reads:0,sameSource:true,position:47});
});

test('iOS long-pause Play opens the timeline at its saved position when the source has failed', async ({page})=>{
 await start(page);
 await page.evaluate(()=>{
  const audio=(window as any).__mediaAudios.at(-1);audio.currentTime=47;audio.dispatchEvent(new Event('timeupdate'));
  (window as any).__mediaHandlers.pause();
 });
 const before=await page.evaluate(()=>({src:(window as any).__mediaAudios.at(-1).src,count:(window as any).__mediaAudios.length,paused:navigator.mediaSession.playbackState}));
 expect(before.paused).not.toBe('playing');
 await page.evaluate(async()=>{const p='/src/lib/audio/PlayerEngine.ts';const engine=(await import(p)).playerEngine;(engine as any).pausedAt=Date.now()-120_000;(window as any).__resumeAudio=(engine as any).audio;(engine as any).audio.error={code:2};Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});(window as any).__mediaHandlers.play();});
 await expect.poll(()=>page.evaluate(()=>(window as any).__mediaAudios.at(-1).currentTime)).toBe(47);
 expect(await page.evaluate(()=>(window as any).__mediaAudios.at(-1).src)).toContain('/source');
 const result=await page.evaluate(async()=>{const p='/src/lib/audio/PlayerEngine.ts';const engine=(await import(p)).playerEngine;return{same:(engine as any).audio===(window as any).__resumeAudio,count:(window as any).__mediaAudios.length,position:engine.getState().currentTime,id:engine.getState().currentTrack.id};});
 expect(result.same).toBe(true);expect(result.count).toBe(before.count);expect(result.position).toBe(47);expect(result.id).toBe(tracks[0].id);
});
test('iOS paused native sources remain attached and page-show repair never starts playback',async({page})=>{
 await start(page);
 const result=await page.evaluate(async()=>{const p='/src/lib/audio/PlayerEngine.ts';const engine=(await import(p)).playerEngine;const audio=(engine as any).audio,src=audio.src;audio.currentTime=31;audio.dispatchEvent(new Event('timeupdate'));engine.pause();window.dispatchEvent(new PageTransitionEvent('pageshow'));return{src:audio.src,original:src,paused:audio.paused,position:engine.getState().currentTime,state:navigator.mediaSession.playbackState,play:typeof(window as any).__mediaHandlers.play};});
 expect(result.src).toBe(result.original);expect(result.paused).toBe(true);expect(result.position).toBe(31);expect(result.state).not.toBe('playing');expect(result.play).toBe('function');
});
test('iOS resumes a complete prepared current source after a long pause without reopening a live stream',async({page})=>{
 await start(page);
 await page.evaluate(async()=>{const p='/src/lib/audio/PlayerEngine.ts';const engine=(await import(p)).playerEngine,audio=(engine as any).audio;audio.currentTime=52;audio.dispatchEvent(new Event('timeupdate'));engine.pause();(engine as any).resumeBuffer={id:engine.getState().currentTrack.id,duration:180,url:URL.createObjectURL(new Blob(['fixture'],{type:'audio/mpeg'})),source:'cloud'};(engine as any).pausedAt=Date.now()-120_000;await engine.play();});
 const result=await page.evaluate(async()=>{const p='/src/lib/audio/PlayerEngine.ts';const engine=(await import(p)).playerEngine;return{src:(engine as any).audio.src,seek:(engine as any).nativeSeekOnMetadata,position:engine.getState().currentTime,sourceOffset:(engine as any).sourceOffset};});expect(result.src).toMatch(/^blob:/);expect(result.seek).toBe(52);expect(result.position).toBe(52);expect(result.sourceOffset).toBe(0);
});
test('iOS restores the paused song position after the page is discarded without autoplay',async({page})=>{
 await start(page);await page.evaluate(()=>{const audio=(window as any).__mediaAudios.at(-1);audio.currentTime=67;audio.dispatchEvent(new Event('timeupdate'));(window as any).__mediaHandlers.pause();});
 await page.reload();await expect(page.locator('#bottom-player-bar')).toBeVisible();
 const result=await page.evaluate(async()=>{const p='/src/lib/audio/PlayerEngine.ts';const engine=(await import(p)).playerEngine;return{time:engine.getState().currentTime,playing:engine.getState().isPlaying,id:engine.getState().currentTrack?.id};});expect(result.time).toBe(67);expect(result.playing).toBe(false);expect(result.id).toBe(tracks[0].id);
 await page.evaluate(()=>(window as any).__mediaHandlers.play());await expect.poll(()=>page.evaluate(()=>(window as any).__mediaAudios.at(-1).currentTime)).toBe(67);
});


test('iOS repeated lock-screen Play and session refresh never fake a pause or stick buffering',async({page})=>{
 await start(page);await page.evaluate(()=>{const ms=navigator.mediaSession,d=Object.getOwnPropertyDescriptor(MediaSession.prototype,'playbackState')!;(window as any).__writes=[];Object.defineProperty(ms,'playbackState',{configurable:true,get:()=>d.get!.call(ms),set:v=>{(window as any).__writes.push(v);d.set!.call(ms,v);}});const audio=(window as any).__mediaAudios.at(-1);audio.play=async()=>{audio.paused=false;};});
 await page.evaluate(async()=>{const path='/src/lib/audio/PlayerEngine.ts';const engine=(await import(path)).playerEngine;(engine as any).state.playbackSource='local';(engine as any).currentObjectUrl='blob:offline-fixture';const audio=(window as any).__mediaAudios.at(-1);audio.src='blob:offline-fixture';await engine.play();audio.dispatchEvent(new Event('waiting'));audio.currentTime+=1;audio.dispatchEvent(new Event('timeupdate'));engine.setupMediaSession();window.dispatchEvent(new PageTransitionEvent('pageshow'));});await page.waitForTimeout(1100);
 expect(await page.evaluate(async()=>{const path='/src/lib/audio/PlayerEngine.ts';const state=(await import(path)).playerEngine.getState();return {playing:state.isPlaying,loading:state.isLoading,native:navigator.mediaSession.playbackState,falsePause:(window as any).__writes.includes('paused')};})).toMatchObject({playing:true,loading:false,falsePause:false});
 await page.evaluate(()=>(window as any).__mediaHandlers.pause());
 expect(await page.evaluate(async()=>{const path='/src/lib/audio/PlayerEngine.ts';const state=(await import(path)).playerEngine.getState();return {paused:(window as any).__mediaAudios.at(-1).paused,loading:state.isLoading,playing:state.isPlaying,native:navigator.mediaSession.playbackState};})).toMatchObject({paused:true,loading:false,playing:false});
});


const history = (page:Page) => page.evaluate(async()=>{
  const path='/src/lib/db.ts';
  return (await import(path)).dbService.getPlayHistory();
});

async function listenFor(page:Page, seconds:number) {
  await page.evaluate(seconds=>{
    const fixture=window as any;
    if(fixture.__recapTime===undefined){
      fixture.__recapTime=performance.now();
      Object.defineProperty(performance,'now',{value:()=>fixture.__recapTime});
    }
    const audio=fixture.__mediaAudios.at(-1);
    audio.dispatchEvent(new Event('timeupdate'));
    fixture.__recapTime+=seconds*1000;
    audio.currentTime+=seconds;
    audio.dispatchEvent(new Event('timeupdate'));
  },seconds);
}

test('iOS recap counts before the song ends and ignores time skipped by seeking',async({page})=>{
  await start(page);
  await listenFor(page,10);
  await page.evaluate(async()=>{
    const path='/src/lib/audio/PlayerEngine.ts';
    (await import(path)).playerEngine.seek(100);
  });
  expect(await history(page)).toHaveLength(0);
  await expect.poll(()=>page.evaluate(async()=>{
    const path='/src/lib/audio/PlayerEngine.ts';
    return (await import(path)).playerEngine.getState().isPlaying;
  })).toBe(true);
  await listenFor(page,20);
  expect(await history(page)).toHaveLength(0);
  await listenFor(page,.5);
  await expect.poll(async()=>(await history(page)).length).toBe(1);
  await page.evaluate(()=>(window as any).__mediaHandlers.nexttrack());
  await expect(page.getByRole('button',{name:/Open player for Second song/})).toBeVisible();
  expect((await history(page))[0].trackId).toBe(tracks[0].id);
  await page.getByRole('navigation',{name:/^(Main|Desktop) navigation$/}).getByRole('button',{name:'Home',exact:true}).click();await page.getByRole('button',{name:/Listening Recap/}).click();await page.getByRole('button',{name:'My recap'}).click();
  await expect(page.locator('.recap-edition-daily .recap-edition-totals')).toContainText('1');
});

test('iOS recap adds listening across a pause and counts each repeat once',async({page})=>{
  await start(page);
  await listenFor(page,17);
  await page.evaluate(()=>{
    const fixture=window as any;
    fixture.__mediaHandlers.pause();
    fixture.__recapTime+=60000;
  });
  expect(await history(page)).toHaveLength(0);
  await page.evaluate(()=>(window as any).__mediaHandlers.play());
  await expect(page.locator('.mini-play')).toHaveAttribute('aria-label','Pause');
  await listenFor(page,14);
  await expect.poll(async()=>(await history(page)).length).toBe(1);
  await page.evaluate(async()=>{
    const path='/src/lib/audio/PlayerEngine.ts';
    const {playerEngine}=await import(path);
    playerEngine.setRepeatMode('one');
    const audio=(window as any).__mediaAudios.at(-1);
    audio.dispatchEvent(new Event('ended'));
  });
  await expect(page.locator('.mini-play')).toHaveAttribute('aria-label','Pause');
  await listenFor(page,31);
  await expect.poll(async()=>(await history(page)).length).toBe(2);
});

test('iOS previews and an early EOF under 30 seconds stay out of recap',async({page})=>{
  await start(page);
  await listenFor(page,8);
  await page.evaluate(()=>{
    const audio=(window as any).__mediaAudios.at(-1);
    audio.currentTime=180;
    audio.dispatchEvent(new Event('ended'));
  });
  expect(await history(page)).toHaveLength(0);
  await page.evaluate(async()=>{
    const path='/src/lib/audio/PlayerEngine.ts';
    await (await import(path)).playerEngine.previewTrack({
      id:'ytm:previewtest',source:'ytmusic',sourceId:'previewtest',
      cloudKey:'ytmusic://previewtest',title:'Preview fixture',artist:'Artist',album:'Album',duration:90,
    });
  });
  await listenFor(page,31);
  expect(await history(page)).toHaveLength(0);
});

test('iOS seek slider commits the released position to the existing native stream', async ({ page }) => {
  await page.setViewportSize({width:402,height:874});
  await start(page);
  await page.evaluate(() => {
    const audio = (window as any).__mediaAudios.at(-1);
    audio.currentTime = 16;
    audio.dispatchEvent(new Event('timeupdate'));
  });
  await page.getByRole('button',{name:'Open player for First song'}).click();
  const slider = page.getByRole('dialog',{name:'Now playing'}).getByRole('slider',{name:'Seek'});
  await slider.click({trial:true});
  const bounds = (await slider.boundingBox())!;
  const original = await page.evaluate(() => (window as any).__mediaAudios.at(-1).src);
  await page.mouse.move(bounds.x + bounds.width * .25, bounds.y + bounds.height / 2);
  await page.mouse.down();
  expect(await page.evaluate(() => {
    const audio = (window as any).__mediaAudios.at(-1);
    return { paused:audio.paused, muted:audio.muted, src:audio.src };
  })).toEqual({paused:false,muted:false,src:original});
  await page.mouse.move(bounds.x + bounds.width * .76, bounds.y + bounds.height / 2, {steps:4});
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => {
    const audio = (window as any).__mediaAudios.at(-1);
    return audio.currentTime;
  })).toBeGreaterThan(120);
  await expect.poll(() => page.evaluate(() => {
    const audio = (window as any).__mediaAudios.at(-1);
    return audio.paused || audio.muted;
  })).toBe(false);
  expect(await page.evaluate(()=>(window as any).__mediaAudios.at(-1).src)).toBe(original);
});

test('iOS local seeks remain silent through stale events until audio reaches the target', async ({ page }) => {
  await start(page);
  const result = await page.evaluate(async () => {
    const path = '/src/lib/audio/PlayerEngine.ts';
    const engine = (await import(path)).playerEngine;
    const audio = (window as any).__mediaAudios.at(-1);
    (engine as any).state.playbackSource = 'local';
    (engine as any).nativeOnlineStream = false;
    let position = 19;
    let target = position;
    const playedAt: number[] = [];
    const play = audio.play.bind(audio);
    audio.play = () => { playedAt.push(position); return play(); };
    audio.duration = 180;
    Object.defineProperty(audio,'currentTime',{ get:() => position, set:value => { target = value; audio.seeking = true; } });
    engine.seek(90);
    audio.seeking = false;
    audio.dispatchEvent(new Event('playing'));
    audio.dispatchEvent(new Event('seeked'));
    audio.dispatchEvent(new Event('canplay'));
    const beforeTarget = {paused:audio.paused,muted:audio.muted,played:[...playedAt],shown:engine.getState().currentTime};
    position = target;
    audio.dispatchEvent(new Event('seeked'));
    await Promise.resolve();
    return {beforeTarget,playedAt,muted:audio.muted,paused:audio.paused};
  });
  expect(result).toEqual({beforeTarget:{paused:true,muted:true,played:[],shown:90},playedAt:[90],muted:false,paused:false});
});
