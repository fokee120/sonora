import {playbackRooms} from '../src/server/accounts/PlaybackRooms.js';
import {test,expect} from '@playwright/test';
import express from 'express';import {playbackRouter} from '../src/server/accounts/playbackRoutes.js';import {mkdtemp,writeFile,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
let server:any,base:string,dir:string;
test.beforeAll(async()=>{dir=await mkdtemp(join(tmpdir(),'sonora-device-ui-'));process.env.SONORA_ACCOUNT_FILE=join(dir,'accounts.json');await writeFile(process.env.SONORA_ACCOUNT_FILE,JSON.stringify({accounts:{fixture:{experimentalSharedPlayback:true,profile:{uid:'fixture'}}},sessions:{}}));const app=express();app.use((_,res,next)=>{res.locals.account={uid:'fixture'};next();});app.use('/api/playback',playbackRouter);server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));base='http://127.0.0.1:'+server.address().port;});
test.beforeEach(()=>{const r=playbackRooms.room('fixture');r.devices.clear();r.owner=null;r.snapshot=null;r.transfer=null;});
test.afterAll(async()=>{await new Promise<void>(r=>server.close(()=>r()));delete process.env.SONORA_ACCOUNT_FILE;await rm(dir,{recursive:true,force:true});});
async function prepare(page:any,signed=true){await page.route('**/api/**',async(r:any)=>{const url=new URL(r.request().url());if(url.pathname==='/api/playback'){const response=await fetch(base+'/api/playback',{method:'POST',headers:{Origin:'http://127.0.0.1:4175','Content-Type':'application/json'},body:r.request().postData()});return r.fulfill({status:response.status,json:await response.json()});}return r.fulfill({json:url.pathname==='/api/account/session'?{profile:signed?{uid:'fixture',displayName:'Enzo',email:'fixture@example.test'}:null,expiresAt:Date.now()+86400000}:url.pathname==='/api/account/library'?{unchanged:true}:{status:'ok',tracks:[],artists:[],albums:[],songs:[]}});});await page.addInitScript(()=>{(window as any).Audio=class extends EventTarget{src='';currentTime=0;duration=180;volume=1;paused=true;ended=false;error=null;readyState=4;playbackRate=1;buffered={length:0,end:()=>0};play(){if(this.src.startsWith('blob:')&&(window as any).__blockSilentAutoplay){(window as any).__silentAttempts++;if(!(window as any).__allowSilentActivation)return Promise.reject(new DOMException('Tap required','NotAllowedError'));(window as any).__silentStarts++;}this.paused=false;queueMicrotask(()=>{this.dispatchEvent(new Event('play'));this.dispatchEvent(new Event('playing'));});return Promise.resolve();}pause(){if(this.paused)return;this.paused=true;this.dispatchEvent(new Event('pause'));}load(){}removeAttribute(){this.src='';}};});await page.goto('/');}
test('guest gets sign-in only and cannot start the player',async({page})=>{await prepare(page,false);await expect(page.getByText('Welcome to Sonora')).toBeVisible();await expect(page.getByRole('navigation')).toHaveCount(0);const playing=await page.evaluate(async()=>{const p='/src/lib/audio/PlayerEngine.ts',e=(await import(p)).playerEngine;await e.playTrack({id:'ytm:abcdefghijk',source:'ytmusic',sourceId:'abcdefghijk',cloudKey:'ytmusic://abcdefghijk',title:'Fixture',artist:'Artist',album:'Album',duration:180});return e.getState().isPlaying;});expect(playing).toBe(false);});
test('two devices mirror one player, remote pause and transfer without concurrent output',async({browser})=>{const a=await browser.newContext(),b=await browser.newContext(),phone=await a.newPage(),pc=await b.newPage();try{await prepare(phone);await prepare(pc);await expect(phone.getByRole('navigation')).toBeVisible();await expect(pc.getByRole('navigation')).toBeVisible();await phone.evaluate(async()=>{const p='/src/lib/audio/PlayerEngine.ts';await(await import(p)).playerEngine.playTrack({id:'ytm:abcdefghijk',source:'ytmusic',sourceId:'abcdefghijk',cloudKey:'ytmusic://abcdefghijk',title:'Shared fixture',artist:'Artist',album:'Album',duration:180});});const local=(p:any)=>p.evaluate(async()=>{const e='/src/lib/audio/PlayerEngine.ts';return(await import(e)).playerEngine.getState().isPlaying;});await expect.poll(()=>local(phone)).toBe(true);await expect(pc.getByRole('button',{name:'Open player for Shared fixture'})).toBeVisible();expect(await local(pc)).toBe(false);await pc.locator('.mini-play').click();await expect.poll(()=>local(phone)).toBe(false);await pc.locator('.mini-play').click();await expect.poll(()=>local(phone)).toBe(true);await pc.evaluate(async()=>{const p='/src/lib/sharedPlayback.ts',m=await import(p);await m.selectPlaybackDevice(m.getPlaybackDeviceId());});await expect.poll(()=>local(pc),{timeout:15000}).toBe(true);expect(await local(phone)).toBe(false);}finally{await a.close();await b.close();}});
test('settings layout fits iPhone and desktop widths',async({page})=>{await prepare(page);await expect(page.getByRole('button',{name:'Settings',exact:true})).toBeVisible();await page.getByRole('button',{name:'Settings',exact:true}).click();for(const width of [402,1280]){await page.setViewportSize({width,height:874});await expect(page.getByRole('navigation',{name:'Settings pages'}).getByRole('button')).toHaveCount(4);expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await page.screenshot({path:'.sonora/settings-'+width+'.png',fullPage:true});}});

test('immersive mode hides and reveals controls without replacing the audio player',async({page})=>{await page.addInitScript(()=>{Element.prototype.requestFullscreen=()=>Promise.reject(Error('Exercise the PWA fullscreen fallback'));});await prepare(page);await expect(page.getByRole('navigation')).toBeVisible();await page.evaluate(async()=>{const p='/src/lib/audio/PlayerEngine.ts',e=(await import(p)).playerEngine;await e.playTrack({id:'ytm:abcdefghijk',source:'ytmusic',sourceId:'abcdefghijk',cloudKey:'ytmusic://abcdefghijk',title:'Immersive fixture',artist:'Sonora artist',album:'Album',duration:180,artworkUrl:'/pwa-512x512.png'});(window as any).__originalAudio=(e as any).audio;});await page.getByRole('button',{name:'Open fullscreen listening',exact:true}).click();const dialog=page.getByRole('dialog',{name:'Fullscreen listening'});await expect(dialog).toBeVisible();await expect(dialog.getByRole('heading',{name:'Immersive fixture'})).toBeVisible();await expect(dialog.locator('.immersive-scene')).toHaveAttribute('data-controls','hidden',{timeout:7000});await page.mouse.move(260,200);await expect(dialog.locator('.immersive-scene')).toHaveAttribute('data-controls','visible');await expect(dialog.getByRole('slider',{name:'Seek'})).toBeVisible();for(const width of [1280,402]){await page.setViewportSize({width,height:874});await page.screenshot({path:'.sonora/immersive-'+width+'.png'});expect(await dialog.locator('.immersive-scene').evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);}await dialog.getByRole('button',{name:'Exit fullscreen listening'}).click();await expect(dialog).toHaveCount(0);expect(await page.evaluate(async()=>{const p='/src/lib/audio/PlayerEngine.ts',e=(await import(p)).playerEngine;return (e as any).audio===(window as any).__originalAudio&&e.getState().isPlaying;})).toBe(true);});

test('immersive default icons, synced lyrics and landscape controls remain separate',async({page})=>{
 await page.addInitScript(()=>{Element.prototype.requestFullscreen=()=>Promise.reject(Error('PWA fallback'));});await page.setViewportSize({width:874,height:402});await prepare(page);await expect(page.getByRole('navigation')).toBeVisible();
 await page.evaluate(async()=>{const p='/src/lib/audio/PlayerEngine.ts';await(await import(p)).playerEngine.playTrack({id:'ytm:abcdefghijk',source:'ytmusic',sourceId:'abcdefghijk',cloudKey:'ytmusic://abcdefghijk',title:'Agyp — A song with descenders',artist:'Artist',album:'Album',duration:180,lyrics:'[00:00]First fixture line\n[00:20]Second fixture line'});});
 await page.getByRole('button',{name:'Open fullscreen listening',exact:true}).click();const dialog=page.getByRole('dialog',{name:'Fullscreen listening'});await expect(dialog.getByRole('region',{name:'Song lyrics'})).toBeVisible();await expect(dialog.getByRole('button',{name:'Seek to lyric: First fixture line'})).toHaveAttribute('aria-current','true');
 for(const theme of ['retro','notebook','gotham','pink','classic']){await page.evaluate(async theme=>{const p='/src/lib/appearance.ts';(await import(p)).chooseTheme(theme);},theme);expect(await dialog.locator('.pixel-icon').count()).toBe(0);}
 await dialog.getByRole('button',{name:'Seek to lyric: Second fixture line'}).click();await expect(dialog.getByRole('button',{name:'Seek to lyric: Second fixture line'})).toHaveAttribute('aria-current','true');
 for(const height of [402,300]){await page.setViewportSize({width:874,height});await page.mouse.move(300,120);const controls=(await dialog.locator('.immersive-controls').boundingBox())!,timeline=(await dialog.locator('.immersive-timeline').boundingBox())!;expect(controls.y+controls.height).toBeLessThan(timeline.y-10);await page.screenshot({path:'.sonora/immersive-landscape-'+height+'.png'});}
 await page.setViewportSize({width:402,height:874});await expect(dialog.getByRole('button',{name:'Show fullscreen lyrics'})).toBeVisible();await dialog.getByRole('button',{name:'Show fullscreen lyrics'}).click();await expect(dialog.getByRole('region',{name:'Song lyrics'})).toBeVisible();
});

test('background taps and Space toggle controls while idle lyrics remain visible and landscape art stays centered',async({browser})=>{
 const context=await browser.newContext({viewport:{width:874,height:402},hasTouch:true});const page=await context.newPage();try{
 await page.addInitScript(()=>{Element.prototype.requestFullscreen=()=>Promise.reject(Error('PWA fallback'));});await prepare(page);await expect(page.getByRole('navigation')).toBeVisible();await page.evaluate(async()=>{const p='/src/lib/audio/PlayerEngine.ts';await(await import(p)).playerEngine.playTrack({id:'ytm:abcdefghijk',source:'ytmusic',sourceId:'abcdefghijk',cloudKey:'ytmusic://abcdefghijk',title:'Idle landscape',artist:'Artist',album:'Album',duration:180,lyrics:'[00:00]Always visible lyrics\n[00:20]Another line'});});
 await page.getByRole('button',{name:'Open fullscreen listening',exact:true}).click();const scene=page.locator('.immersive-scene'),lyrics=page.getByRole('region',{name:'Song lyrics'});await expect(lyrics).toBeVisible();
 await page.touchscreen.tap(860,200);await expect(scene).toHaveAttribute('data-controls','hidden');await expect(lyrics).toHaveCSS('opacity','1');
 await page.touchscreen.tap(860,200);await expect(scene).toHaveAttribute('data-controls','visible');
 await scene.focus();await page.keyboard.press('Space');await expect(scene).toHaveAttribute('data-controls','hidden');await page.keyboard.press('Space');await expect(scene).toHaveAttribute('data-controls','visible');
 await expect(scene).toHaveAttribute('data-controls','hidden',{timeout:7000});await expect(lyrics).toHaveCSS('opacity','1');const box=(await page.locator('.immersive-composition').boundingBox())!;expect(Math.abs(box.y+box.height/2-201)).toBeLessThan(2);const cover=(await page.locator('.immersive-cover').boundingBox())!;expect(cover.x+cover.width/2).toBeLessThan(437);const brand=(await page.locator('.immersive-brand').boundingBox())!;expect(Math.abs(cover.x-brand.x)).toBeLessThan(1);
 await page.screenshot({path:'.sonora/immersive-idle-landscape.png'});expect(await page.evaluate(async()=>{const p='/src/lib/audio/PlayerEngine.ts';return(await import(p)).playerEngine.getState().isPlaying;})).toBe(true);
 }finally{await context.close();}
});

test('fullscreen desktop controls follow cover width and standard player header stays centered',async({page})=>{
 await page.addInitScript(()=>{Element.prototype.requestFullscreen=()=>Promise.reject(Error('PWA fallback'));});await page.setViewportSize({width:1440,height:1000});await prepare(page);await expect(page.getByRole('navigation')).toBeVisible();await page.evaluate(async()=>{const p='/src/lib/audio/PlayerEngine.ts';await(await import(p)).playerEngine.playTrack({id:'ytm:abcdefghijk',source:'ytmusic',sourceId:'abcdefghijk',cloudKey:'ytmusic://abcdefghijk',title:'Aligned fixture',artist:'Artist',album:'Album',duration:180,artworkUrl:'/pwa-512x512.png',lyrics:'[00:00]First line\n[00:05]\n[00:20]Second line'});});
 await page.getByRole('button',{name:'Open fullscreen listening',exact:true}).click();const cover=(await page.locator('.immersive-cover').boundingBox())!,controls=(await page.locator('.immersive-controls').boundingBox())!;expect(Math.abs(cover.x+cover.width/2-controls.x-controls.width/2)).toBeLessThan(1);expect(controls.y).toBeGreaterThan(cover.y+cover.height);
 await page.locator('.immersive-controls').getByRole('button',{name:'Shuffle',exact:true}).click();await expect(page.locator('.immersive-controls').getByRole('button',{name:'Shuffle',exact:true})).toHaveCSS('box-shadow','none');
 await page.evaluate(async()=>{const p='/src/lib/audio/PlayerEngine.ts';(await import(p)).playerEngine.seek(10);});await expect(page.getByRole('button',{name:'Seek to lyric: First line'})).toHaveAttribute('aria-current','true');
 await page.getByRole('button',{name:'Exit fullscreen listening'}).click();await page.setViewportSize({width:402,height:874});await page.getByRole('button',{name:'Open player for Aligned fixture'}).click();const header=page.locator('.now-playing-header');await expect(header).toBeVisible();const h=(await header.boundingBox())!,label=(await header.locator(':scope > div').first().boundingBox())!;expect(Math.abs(h.x+h.width/2-label.x-label.width/2)).toBeLessThan(1);
});

test('controller stays loading until the owner starts, projects time, and routes media commands', async ({ browser }) => {
  const pcContext=await browser.newContext(), phoneContext=await browser.newContext({viewport:{width:402,height:874},hasTouch:true});
  const pc=await pcContext.newPage(), phone=await phoneContext.newPage();
  try {
    await phone.addInitScript(() => {
      const handlers: Record<string,(details?:unknown)=>void> = {};
      const controls = {
        handlers, playbackState:'none', metadata:null, setPositionState(){},
        setActionHandler(action:string, handler:(details?:unknown)=>void){handlers[action]=handler;},
      };
      Object.defineProperty(navigator,'mediaSession',{value:controls});
      (window as any).__controls=controls;
    });
    await Promise.all([prepare(pc),prepare(phone)]);
    await pc.getByRole('navigation').first().waitFor();
    await pc.evaluate(async () => {
      const path='/src/lib/audio/PlayerEngine.ts';
      const {playerEngine}=await import(path);
      await playerEngine.playTrack({ id:'ytm:abcdefghijk',source:'ytmusic',sourceId:'abcdefghijk',
        cloudKey:'ytmusic://abcdefghijk',title:'Remote clock fixture',artist:'Fixture',album:'Album',duration:180 });
    });
    const transport=phone.locator('#bottom-player-bar .mini-play');
    await expect(transport).toHaveAttribute('aria-label','Pause');
    await transport.click();
    await expect(transport).toHaveAttribute('aria-label','Play');
    await pc.evaluate(async () => {
      const path='/src/lib/audio/PlayerEngine.ts';
      const audio=(await import(path)).playerEngine.audio;
      const play=audio.play.bind(audio);
      audio.play=()=>new Promise<void>(resolve=>{
        (window as any).__releaseAudio=()=>{audio.play=play;resolve(play());};
      });
    });
    await transport.click();
    await expect(transport).toHaveAttribute('aria-label','Cancel loading');
    await expect.poll(()=>pc.evaluate(()=>typeof (window as any).__releaseAudio)).toBe('function');
    // Read the still-pending display after the command has reached the owner.
    await expect(transport).toHaveAttribute('aria-label','Cancel loading');
    await pc.evaluate(()=>(window as any).__releaseAudio());
    await expect(transport).toHaveAttribute('aria-label','Pause');
    const seek=phone.locator('#bottom-player-bar input[type=range]');
    await expect.poll(async()=>Number(await seek.getAttribute('aria-valuenow'))).toBeGreaterThan(0.5);
    expect(await phone.evaluate(()=>(window as any).__controls.metadata?.title)).toBe('Remote clock fixture');
    await phone.evaluate(()=>(window as any).__controls.handlers.pause());
    await expect(transport).toHaveAttribute('aria-label','Play');
    expect(await phone.evaluate(()=>(window as any).__controls.playbackState)).toBe('paused');
  } finally { await pcContext.close();await phoneContext.close(); }
});

test('PC playback is confirmed while the phone command reply and an earlier PC update are held', async ({ browser }) => {
  const pcContext=await browser.newContext(), phoneContext=await browser.newContext({hasTouch:true, viewport:{width:402,height:874}});
  const pc=await pcContext.newPage(), phone=await phoneContext.newPage();
  let releaseOwner!:()=>void, releasePhone!:()=>void;
  const ownerGate=new Promise<void>(resolve=>{releaseOwner=resolve;});
  const phoneGate=new Promise<void>(resolve=>{releasePhone=resolve;});
  let delayedCommand=false, delayedOwner=false;
  try {
    await Promise.all([prepare(pc),prepare(phone)]);
    await expect(pc.getByRole('navigation').first()).toBeVisible();
    await pc.evaluate(async()=>{
      const path='/src/lib/audio/PlayerEngine.ts';
      await (await import(path)).playerEngine.playTrack({id:'ytm:abcdefghijk',source:'ytmusic',sourceId:'abcdefghijk',
        cloudKey:'ytmusic://abcdefghijk',title:'Delayed receipts fixture',artist:'Fixture',album:'Album',duration:180});
    });
    const transport=phone.locator('#bottom-player-bar .mini-play');
    await expect(transport).toHaveAttribute('aria-label','Pause');
    await transport.click();
    await expect(transport).toHaveAttribute('aria-label','Play');

    await pc.route('**/api/playback',async route=>{
      const payload=route.request().postDataJSON();
      if(!delayedOwner && payload.action==='heartbeat' && payload.snapshot?.loading){
        delayedOwner=true;
        await ownerGate;
      }
      await route.fallback().catch(()=>{});
    });
    await phone.route('**/api/playback',async route=>{
      const payload=route.request().postDataJSON();
      if(payload.command?.action!=='play')return route.fallback();
      await fetch(base+'/api/playback',{method:'POST',headers:{Origin:'http://127.0.0.1:4175','Content-Type':'application/json'},body:route.request().postData()});
      delayedCommand=true;
      await phoneGate;
      await route.abort('connectionreset').catch(()=>{});
    });
    await pc.evaluate(async()=>{
      const path='/src/lib/audio/PlayerEngine.ts',audio=(await import(path)).playerEngine.audio;
      const play=audio.play.bind(audio);
      audio.play=()=>new Promise<void>(resolve=>{
        (window as any).__startAudio=()=>{audio.play=play;resolve(play());};
      });
    });
    await transport.click();
    await expect.poll(()=>delayedCommand&&delayedOwner).toBe(true);
    await expect(transport).toHaveAttribute('aria-label','Cancel loading');
    await pc.evaluate(()=>(window as any).__startAudio());
    await expect(transport).toHaveAttribute('aria-label','Pause',{timeout:2000});
    await transport.click();
    await expect(transport).toHaveAttribute('aria-label','Play',{timeout:2000});
    releaseOwner();
    releasePhone();
    expect(await pc.evaluate(async()=>{
      const path='/src/lib/audio/PlayerEngine.ts';
      return (await import(path)).playerEngine.getState().isPlaying;
    })).toBe(false);
    await expect(phone.getByText('Couldn’t confirm that your playback device received the command.')).toHaveCount(0);
  } finally {releaseOwner();releasePhone();await pcContext.close();await phoneContext.close();}
});

test('opening onto PC playback arms phone media controls on the first normal tap when autoplay is blocked', async ({ browser }) => {
  const pcContext=await browser.newContext(), phoneContext=await browser.newContext({hasTouch:true,viewport:{width:402,height:874}});
  const pc=await pcContext.newPage(), phone=await phoneContext.newPage();
  try {
    await prepare(pc);
    await expect(pc.getByRole('navigation').first()).toBeVisible();
    await pc.evaluate(async()=>{
      const path='/src/lib/audio/PlayerEngine.ts';
      await (await import(path)).playerEngine.playTrack({id:'ytm:abcdefghijk',source:'ytmusic',sourceId:'abcdefghijk',
        cloudKey:'ytmusic://abcdefghijk',title:'Already playing fixture',artist:'Fixture',album:'Album',duration:180});
    });
    await expect(pc.locator('#bottom-player-bar .mini-play')).toHaveAttribute('aria-label','Pause');
    await phone.addInitScript(()=>{
      (window as any).__blockSilentAutoplay=true;
      document.addEventListener('touchend',event=>{
        if(event.isTrusted)(window as any).__allowSilentActivation=true;
      },{capture:true,once:true});
      (window as any).__silentAttempts=0;
      (window as any).__silentStarts=0;
      const controls={playbackState:'none',metadata:null,setPositionState(){},setActionHandler(){}};
      Object.defineProperty(navigator,'mediaSession',{value:controls});
      (window as any).__controls=controls;
    });
    await prepare(phone);
    await expect(phone.locator('#bottom-player-bar .mini-play')).toHaveAttribute('aria-label','Pause');
    await expect.poll(()=>phone.evaluate(()=>(window as any).__silentAttempts)).toBe(1);
    expect(await phone.evaluate(()=>(window as any).__silentStarts)).toBe(0);
    await phone.getByRole('button',{name:'Open player for Already playing fixture'}).tap();
    await expect.poll(()=>phone.evaluate(()=>(window as any).__silentStarts)).toBe(1);
    expect(await phone.evaluate(()=>(window as any).__controls.metadata?.title)).toBe('Already playing fixture');
    await expect(pc.locator('#bottom-player-bar .mini-play')).toHaveAttribute('aria-label','Pause');
  } finally {await pcContext.close();await phoneContext.close();}
});

test('remote lock-screen uses the full song clock and high-resolution cover', async ({ page }) => {
  await prepare(page);
  await page.route('**/api/artwork?*', route => route.fulfill({status:404}));
  await page.route('https://lh3.googleusercontent.com/**', route => route.fulfill({status:404}));
  const result=await page.evaluate(async()=>{
    const path='/src/lib/audio/sharedPlaybackMedia.ts';
    const {activateRemoteMediaSession,updateRemoteMediaSession,closeRemoteMediaSession}=await import(path);
    const originalAudio=window.Audio;
    let audio:HTMLAudioElement|null=null;
    window.Audio=class extends originalAudio {
      constructor(){super();audio=this;}
    };
    const track={id:'remote-sample',title:'Full song clock',artist:'Fixture',album:'Album',cloudKey:'fixture',
      artworkUrl:'https://lh3.googleusercontent.com/remote-cover=w60-h60-l90-rj',duration:187};
    const snapshot={track,queue:[],position:85,playing:true};
    try{
      activateRemoteMediaSession(snapshot,85,()=>{},true);
      const silent=audio!;
      const bytes=await (await fetch(silent.src)).blob();
      const cover=navigator.mediaSession.metadata?.artwork[0]?.src;
      updateRemoteMediaSession({...snapshot,positionRevision:1},118);
      return {bytes:bytes.size,contentType:bytes.type,currentTime:silent.currentTime,cover};
    }finally{closeRemoteMediaSession();window.Audio=originalAudio;}
  });
  expect(result).toMatchObject({contentType:'audio/mpeg',currentTime:118});
  expect(result.bytes).toBeGreaterThan(370000);
  expect(result.cover).toContain('w1200-h1200');
});

test('fullscreen layouts fit and keep the album at the center of each original theme',async({page},testInfo)=>{
  await page.addInitScript(()=>{
    Object.defineProperty(Element.prototype,'requestFullscreen',{value:undefined});
  });
  await page.setViewportSize({width:1440,height:900});
  await prepare(page);
  await expect(page.getByRole('navigation')).toBeVisible();
  await page.evaluate(async()=>{
    const path='/src/lib/audio/PlayerEngine.ts';
    await (await import(path)).playerEngine.playTrack({
      id:'ytm:abcdefghijk',source:'ytmusic',sourceId:'abcdefghijk',cloudKey:'ytmusic://abcdefghijk',
      title:'Somewhere Beyond the Last Light',artist:'The Night Postal Service',album:'After Hours',duration:225,
      artworkUrl:'/themes/aero/meadow.webp',
      lyrics:'[00:00]Turn down the lights and listen\n[00:07]We followed the river to where the city sleeps\n[00:21]Everything echoes tonight\n[00:34]There is a song in the silence',
    });
  });
  await page.getByRole('button',{name:'Open fullscreen listening',exact:true}).click();
  const scene=page.locator('.immersive-scene'), cover=scene.locator('.immersive-cover'),
    timeline=scene.locator('.immersive-timeline'), transport=scene.locator('.immersive-controls'),
    lyrics=scene.getByRole('region',{name:'Song lyrics'});
  const modes=[
    {theme:'classic', name:'Default', layer:'.listening-glass'},
    {theme:'notebook', name:'Notebook', layer:'.listening-paper'},
    {theme:'retro', name:'Retro', layer:'.listening-retro-robot'},
    {theme:'gotham', name:'Gotham Nights', layer:'.listening-environment .noir-vinyl img'},
    {theme:'pink', name:'Pink Energy', layer:'.listening-cat'},
    {theme:'pink', name:'Pink Energy dark', layer:'.listening-cat'},
  ];
  for (const mode of modes){
    await page.evaluate(async mode=>{
      const path='/src/lib/appearance.ts';
      const {chooseTheme,setPinkMode}=await import(path);
      chooseTheme(mode.theme);
      if(mode.theme==='pink')setPinkMode(mode.name.endsWith('dark')?'dark':'light');
    },mode);
    await expect(scene).toHaveAttribute('data-listening-style',mode.theme);
    await expect(scene.locator(mode.layer).first()).toBeAttached();

    for(const viewport of [{width:1440,height:900},{width:956,height:440},{width:390,height:700}]){
      await page.setViewportSize(viewport);
      await page.evaluate(viewport=>{
        let inset=document.getElementById('test-listening-insets');
        if(!inset){inset=document.createElement('style');inset.id='test-listening-insets';document.head.append(inset);}
        inset.textContent=viewport.height===440
          ? ':root{--safe-top:0px;--safe-right:59px;--safe-left:59px;--safe-bottom:21px;}'
          : viewport.width===390 ? ':root{--safe-top:41px;--safe-right:0px;--safe-left:0px;--safe-bottom:25px;}'
          : ':root{--safe-top:0px;--safe-right:0px;--safe-left:0px;--safe-bottom:0px;}';
      },viewport);
      await page.mouse.move(30,27);
      const toggle=scene.getByRole('button',{name:'Show fullscreen lyrics'});
      if(await toggle.getAttribute('aria-pressed')!=='true')await toggle.click();
      await expect(lyrics).toBeVisible();
      await expect(cover).toBeInViewport({ratio:1});
      await expect(scene.locator('.immersive-label h1')).toBeInViewport({ratio:1});
      await expect(timeline).toBeInViewport({ratio:1});
      const card=(await cover.boundingBox())!, controls=(await transport.boundingBox())!, bar=(await timeline.boundingBox())!;
      expect(card.width).toBeGreaterThan(viewport.width===390?85:viewport.height*.30);
      expect(bar.y-controls.y-controls.height).toBeGreaterThan(8);
      expect(Math.abs(controls.x+controls.width/2-card.x-card.width/2)).toBeLessThan(2);
      await expect(lyrics).toHaveCSS('background-color','rgba(0, 0, 0, 0)');
      expect(await scene.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
      await page.evaluate(()=>document.fonts.ready);
      await page.screenshot({path:testInfo.outputPath(mode.name.replaceAll(' ','-')+'-'+viewport.width+'.png'),animations:'disabled'});
      if (viewport.width===956 || viewport.width===390) {
        await toggle.click();
        await expect(lyrics).toHaveCount(0);
        await expect(cover).toBeInViewport({ratio:1});
        await expect(timeline).toBeInViewport({ratio:1});
        const solo=(await cover.boundingBox())!;
        expect(solo.width).toBeGreaterThan(viewport.width===390?205:180);
        if (mode.theme==='gotham'||mode.theme==='notebook') {
          await page.screenshot({path:testInfo.outputPath(mode.name+'-cover-'+viewport.width+'.png'),animations:'disabled'});
        }
      }
    }
  }
});
