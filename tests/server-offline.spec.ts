import {test,expect} from '@playwright/test';test.use({serviceWorkers:'block',viewport:{width:402,height:874}});
const tracks=Array.from({length:5},(_,i)=>({id:'ytm:offline000'+i,sourceId:'offline000'+i,source:'ytmusic',cloudKey:'ytmusic://offline000'+i,title:'Offline song '+i,artist:'Fixture',album:'Album',duration:180}));
async function setup(page:any){await page.addInitScript(()=>{(window as any).__audios=[];(window as any).Audio=class extends EventTarget{src='';currentTime=0;duration=180;volume=1;paused=true;error=null;buffered={length:0,end:()=>0};constructor(){super();(window as any).__audios.push(this);}play(){this.paused=false;queueMicrotask(()=>this.dispatchEvent(new Event('playing')));return Promise.resolve();}pause(){this.paused=true;this.dispatchEvent(new Event('pause'));}removeAttribute(){this.src='';}load(){}};});await page.route('**/api/**',(r:any)=>r.fulfill({json:{status:'ok',songs:[],tracks:[],artists:[],albums:[]}}));await page.goto('/');await page.evaluate(async tracks=>{const d='/src/lib/db.ts',c='/src/lib/offline/AudioCache.ts';const {dbService}=await import(d);await(await import(c)).audioCache.setLimit(0);await dbService.saveTracks(tracks);await dbService.savePlaylist({id:'offline-mix',title:'Offline mix',trackIds:tracks.map(t=>t.id),createdAt:1,updatedAt:1});for(const i of [0,3]){await dbService.saveDownloadState({trackId:tracks[i].id,status:'completed',progress:100});}},tracks);await page.reload();await page.evaluate(async tracks=>{const p='/src/lib/offline/OfflineManager.ts';const manager=(await import(p)).offlineManager;manager.validateLocalAudio=async()=>{};manager.audioStorage.get=async(id:string)=>[tracks[0].id,tracks[3].id].includes(id)?new Blob(['audio fixture'],{type:'audio/wav'}):null;},tracks);}
async function offline(page:any){await page.route('**/api/health?*',(r:any)=>r.abort('connectionrefused'));await page.evaluate(async()=>{const p='/src/lib/serverConnection.ts';await(await import(p)).checkServerConnection();});await expect(page.locator('#offline-indicator-banner')).toBeVisible();expect(await page.evaluate(()=>navigator.onLine)).toBe(true);}
test('server outage dims unavailable rows, keeps downloaded rows playable and reconnect restores them',async({page})=>{await setup(page);await offline(page);await page.getByRole('navigation').getByRole('button',{name:'Library',exact:true}).click();await page.getByRole('tab',{name:'Songs',exact:true}).click();const rows=page.locator('#library-view .track-row');await expect(rows).toHaveCount(5);const blocked=page.getByRole('group',{name:'Offline song 1 by Fixture',exact:true});await expect(blocked).toHaveAttribute('aria-disabled','true');await expect(blocked).toHaveCSS('opacity','0.4');await blocked.locator('.song-row-copy>div>p').click();expect(await page.evaluate(async()=>{const p='/src/lib/audio/PlayerEngine.ts';return(await import(p)).playerEngine.getState().currentTrack;})).toBeNull();await page.getByRole('group',{name:'Offline song 0 by Fixture',exact:true}).locator('.song-row-copy>div>p').click();await expect.poll(()=>page.evaluate(async()=>{const p='/src/lib/audio/PlayerEngine.ts';return(await import(p)).playerEngine.getState().isPlaying;})).toBe(true);await page.route('**/api/health?*',r=>r.fulfill({json:{status:'ok'}}));await page.getByRole('button',{name:'Reconnect',exact:true}).click();await expect(page.locator('#offline-indicator-banner')).toHaveCount(0);await expect(blocked).toHaveAttribute('aria-disabled','false');});
test('skip, previous, ended and playlist start never publish an unavailable track',async({page})=>{await setup(page);await offline(page);const result=await page.evaluate(async tracks=>{const p='/src/lib/audio/PlayerEngine.ts',e=(await import(p)).playerEngine,seen:string[]=[];const unsub=e.subscribe(s=>{if(s.currentTrack)seen.push(s.currentTrack.id);});await e.playTrack(tracks[0],tracks);e.next();await new Promise(r=>setTimeout(r,50));const next=e.getState().currentTrack?.id;e.previous(true);await new Promise(r=>setTimeout(r,50));const previous=e.getState().currentTrack?.id;(e as any).handleTrackEnded();await new Promise(r=>setTimeout(r,50));const ended=e.getState().currentTrack?.id;await e.playTrack(tracks[1],tracks);const denied=e.getState().currentTrack?.id;await e.playPlaylist('offline-mix',[tracks[1],tracks[2],tracks[3]],false);const playlist=e.getState().currentTrack?.id;e.next();await new Promise(r=>setTimeout(r,20));const stopped=!e.getState().isPlaying;unsub();return{next,previous,ended,denied,playlist,stopped,seen:[...new Set(seen)]};},tracks);expect(result).toEqual({next:tracks[3].id,previous:tracks[0].id,ended:tracks[3].id,denied:tracks[3].id,playlist:tracks[3].id,stopped:true,seen:[tracks[0].id,tracks[3].id]});});
test('cache-only songs are unavailable and losing the server skips a currently streaming song',async({page})=>{await setup(page);await page.evaluate(async tracks=>{const p='/src/lib/audio/PlayerEngine.ts',d='/src/lib/db.ts',db=await(await import(d)).getDB();await db.put('autoAudio',{trackId:tracks[2].id,asset:'fixture',size:320,cachedAt:Date.now(),lastPlayedAt:0,expires:Date.now()+60000});const e=(await import(p)).playerEngine;await e.playTrack(tracks[1],tracks);},tracks);await offline(page);await expect.poll(()=>page.evaluate(async()=>{const p='/src/lib/audio/PlayerEngine.ts';return(await import(p)).playerEngine.getState().currentTrack?.id;})).toBe(tracks[3].id);await page.evaluate(async track=>{const p='/src/lib/audio/PlayerEngine.ts';await(await import(p)).playerEngine.playTrack(track);},tracks[2]);expect(await page.evaluate(async()=>{const p='/src/lib/audio/PlayerEngine.ts';return(await import(p)).playerEngine.getState().currentTrack?.id;})).toBe(tracks[3].id);});
test('offline mode is detected on opening without a manual reconnect check',async({page})=>{await setup(page);await page.route('**/api/health?*',r=>r.fulfill({status:503,json:{error:'down'}}));await page.reload();await expect(page.locator('#offline-indicator-banner')).toBeVisible();expect(await page.evaluate(()=>navigator.onLine)).toBe(true);await expect(page.locator('#offline-indicator-banner')).toContainText('2 downloaded');});
test('an HTML fallback cannot masquerade as a healthy server',async({page})=>{await setup(page);await page.route('**/api/health?*',r=>r.fulfill({contentType:'text/html',body:'<html>Cached app shell</html>'}));await page.evaluate(async()=>{const p='/src/lib/serverConnection.ts';await(await import(p)).checkServerConnection();});await expect(page.locator('#offline-indicator-banner')).toBeVisible();});
test('device offline mode also preserves downloaded playback',async({page,context})=>{await setup(page);await page.getByRole('navigation').getByRole('button',{name:'Library',exact:true}).click();await page.getByRole('tab',{name:'Songs',exact:true}).click();await page.getByRole('group',{name:'Offline song 0 by Fixture',exact:true}).locator('.song-row-copy>div>p').click();await context.setOffline(true);await expect(page.locator('#offline-indicator-banner')).toBeVisible();await expect.poll(()=>page.evaluate(async()=>{const p='/src/lib/audio/PlayerEngine.ts';return(await import(p)).playerEngine.getState().isPlaying;})).toBe(true);await expect(page.getByRole('group',{name:'Offline song 1 by Fixture',exact:true})).toHaveAttribute('aria-disabled','true');});

test('an offline reopen restores the saved song after download records initialize', async ({ page, baseURL }) => {
  const harness = new URL('/resume-storage-test', baseURL).href;
  await page.route(harness, async route => {
    const shell = await route.fetch({ url: new URL('/', baseURL).href });
    const body = (await shell.text()).replace('<script type="module" src="/src/main.tsx"></script>', '');
    await route.fulfill({ response: shell, body });
  });
  await page.addInitScript(() => Object.defineProperty(navigator, 'onLine', { value: false }));
  await page.goto(harness);
  const track = tracks[3];
  await page.evaluate(async track => {
    const path = '/src/lib/db.ts';
    const { dbService } = await import(path);
    await dbService.saveTracks([track]);
    await dbService.saveDownloadState({
      trackId: track.id, status: 'completed', progress: 100, bytesDownloaded: 120, totalBytes: 120,
    });
    await dbService.setSetting('player_track', track);
    await dbService.setSetting('player_queue', [{ track, queueId: 'saved-queue-item' }]);
    await dbService.setSetting('player_queue_cursor', 'saved-queue-item');
    await dbService.setSetting('player_position', { trackId: track.id, position: 48 });
    const load = dbService.getAllDownloads.bind(dbService);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    dbService.getAllDownloads = async () => { await held; return load(); };
    const getSetting = dbService.getSetting.bind(dbService);
    let reachedResume!: () => void;
    const readResume = new Promise<void>(resolve => { reachedResume = resolve; });
    dbService.getSetting = async (...args: [string, unknown]) => {
      const value = await getSetting(...args);
      if (args[0] === 'player_position') reachedResume();
      return value;
    };
    const player = '/src/lib/audio/PlayerEngine.ts';
    await import(player);
    await readResume;
    await new Promise(resolve => setTimeout(resolve, 0));
    release();
  }, track);
  await expect.poll(() => page.evaluate(async () => {
    const path = '/src/lib/audio/PlayerEngine.ts';
    const state = (await import(path)).playerEngine.getState();
    return { trackId: state.currentTrack?.id, position: state.currentTime, playing: state.isPlaying };
  })).toEqual({ trackId: track.id, position: 48, playing: false });
});
