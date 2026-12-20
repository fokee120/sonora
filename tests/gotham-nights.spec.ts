import { expect, test } from '@playwright/test';
import { wave } from './fixtures/bridge-media';

test.use({serviceWorkers:'block'});
test.describe.configure({mode:'parallel'});
for (const [width,height] of [[1440,900],[1024,640],[768,1024],[390,844],[320,568],[844,390]]) {
  test(`Gotham listening rooms at ${width}x${height}`,async({page,browserName},testInfo)=>{
    test.setTimeout(90000);
    page.setDefaultTimeout(7500);
    page.setDefaultNavigationTimeout(25000);
    await page.setViewportSize({width,height});
    const errors:string[]=[];
    let stage='seeding';
    page.on('pageerror',error=>errors.push(stage+' '+error.message.slice(-122)));
    const artist='Randy Crawford',album='Secret Combination',artworkUrl='data:image/svg+xml,'+encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><rect width="512" height="512" fill="#26364b"/><circle cx="310" cy="223" r="151" fill="#f7ac72"/><path fill="#b75a40" d="M0 320L240 175 400 312 512 238V512H0Z"/><path fill="#251d28" d="M0 311L185 370 512 273V512H0Z"/><text x="31" y="442" font-size="44" font-family="Georgia" fill="#fae6c5">Secret Combination</text><text x="34" y="476" font-size="18" letter-spacing="5" fill="#ffa67c">RANDY CRAWFORD</text></svg>'
    );
    const songs=['You Might Need Somebody','Rainy Night in Georgia','Rio de Janeiro Blue','Secret Combination'].map((title,i)=>({
      videoId:String(i+1).padStart(11,'0'),title,artist,artistId:'UCfixture',album,albumId:'MPREfixture',durationSeconds:90,artworkUrl,
    }));
    let releaseLyrics = () => {};
    const delayedLyrics = new Promise<void>(resolve => { releaseLyrics = resolve; });
    const fixtureLyrics = '[00:00] When the lights go down\n[00:22] And the last train leaves\n[00:33] Meet me by the corner\n[00:44] As the city sleeps';
    await page.route('**/api/**',async route=>{
      const url=route.request().url();
      if(url.includes('/api/lyrics?')){
        await delayedLyrics;
        return route.fulfill({json:{text:fixtureLyrics}});
      }
      if(url.includes('/ytmusic/stream/'))return route.fulfill({contentType:'audio/wav',body:wave(90)});
      const isArtist=url.includes('UCfixture');
      return route.fulfill({json:url.includes('/account/session')?{profile:{uid:'fixture',displayName:'Morgan'},expiresAt:Date.now()+86400000}
        :url.includes('/account/library')?{unchanged:true}
        :url.includes('/browse/')?{browseId:isArtist?'UCfixture':'MPREfixture',kind:isArtist?'artist':'album',artist,title:isArtist?artist:album,artworkUrl,songs,albums:[],description:'A fixture artist biography.'}
        :{status:'ok',tracks:[],albums:[],artists:[],enabled:false}});
    });
    // The Windows WebKit build can advertise WAV support and reject even a
    // standalone PCM data URL. Keep checking the layout in its error state.
    const mediaAvailable=browserName!=='webkit'||process.platform!=='win32'||await page.evaluate(async data=>{
      const audio=new Audio('data:audio/wav;base64,'+data);
      try { await audio.play(); audio.pause(); return true; } catch { return false; }
    },wave(.25).toString('base64'));
    if(!mediaAvailable)testInfo.annotations.push({type:'Media limitation',description:'Windows WebKit rejected raw PCM. Layout and error state only.'});
    await page.goto('/');
    await expect(page.getByRole('navigation')).toBeVisible();
    const tracks=songs.map((s,index)=>({...s,id:'ytm:'+s.videoId,source:'ytmusic',sourceId:s.videoId,cloudKey:'ytmusic://'+s.videoId,duration:90,
      lyrics:index===1?undefined:fixtureLyrics}));
    await page.evaluate(async tracks=>{
      const dbPath='/src/lib/db.ts',appearancePath='/src/lib/appearance.ts';
      const cachePath='/src/lib/offline/AudioCache.ts';
      await (await import(cachePath)).audioCache.setLimit(0);
      const db=(await import(dbPath)).dbService;
      await db.saveTracks(tracks);
      const artPath='/src/lib/artwork.ts';
      const {cacheArtwork}=await import(artPath);
      await Promise.all(tracks.map(track=>cacheArtwork(track)));
      await db.savePlaylist({id:'noir',title:'After Midnight',trackIds:tracks.map(t=>t.id),createdAt:1,updatedAt:1});
      (await import(appearancePath)).chooseTheme('gotham');
    },tracks);
    stage='reloading';
    await page.reload();
    stage='launch';
    const launch=page.getByRole('button',{name:'Open Sonora'});
    if(await launch.isVisible())await launch.click();
    await expect(page.locator('.noir-selection')).toBeVisible();
    const shot=async(name:string)=>{
      stage=name;
      await page.waitForTimeout(410);
      await page.screenshot({path:testInfo.outputPath(name+'.jpg'),quality:90});
      const excess=await page.locator('#main-content-scroll .page-stack:visible,.player-sheet:visible,.now-playing-content:visible,.lyrics-full-view:visible,.immersive-scene:visible,.bottom-player-bar:visible').evaluateAll(els=>els.filter(e=>e.scrollWidth>e.clientWidth+2).map(e=>e.className+' '+(e.scrollWidth-e.clientWidth)));
      expect.soft(excess,name).toEqual([]);
    };
    const nav=async(name:string)=>page.getByRole('navigation').getByRole('button',{name,exact:true}).click();
    const open=async()=>page.locator('#bottom-player-bar .mini-track').click();
    await shot('feature');
    await page.locator('.noir-program button').click();
    await expect(page.locator('.mini-play')).toHaveAttribute('aria-label',mediaAvailable?'Pause':'Retry playback');
    await shot('home');
    await expect(page.locator('#home-view .noir-feature .noir-rooftop img')).toHaveAttribute('src','/themes/gotham/rooftop.webp');
    await expect(page.locator('.collection-shortcuts button').first().locator('img')).toHaveAttribute('src','/themes/gotham/diner.webp');
    if(width>=1024) {
      const level=page.locator('.mini-utilities input[aria-label=Volume]');
      await level.fill('0.5');
      await page.locator('.mini-utilities [aria-label=Mute]').click();
      await expect(level).toHaveValue('0');
      await page.locator('.mini-utilities [aria-label=Unmute]').click();
      await expect(level).toHaveValue('0.5');
    }
    await nav('Search');await shot('search');
    await nav('Library');await shot('library');
    const libraryTabs=page.locator('#library-view header').getByRole('tablist',{name:'Library categories'});
    await expect(libraryTabs.getByRole('tab')).toHaveCount(5);
    await libraryTabs.getByRole('tab',{name:'Artists',exact:true}).click();
    await expect(libraryTabs.getByRole('tab',{name:'Artists',exact:true})).toHaveAttribute('aria-selected','true');
    await libraryTabs.getByRole('tab',{name:'Playlists',exact:true}).click();
    await expect(libraryTabs.getByRole('tab',{name:'Playlists',exact:true})).toHaveAttribute('aria-selected','true');
    await page.locator('#library-view').getByText('After Midnight',{exact:true}).click();
    await shot('playlist');
    await page.locator('#playlist-detail-view [title="More options"]').first().click();
    await expect(page.getByLabel('Close song options')).toBeVisible();
    await shot('song-options');
    await page.getByLabel('Close song options').click();
    await open();await shot('player');
    if(width<768 || height<=500){
      const portrait=width<height;
      await expect(page.locator(portrait?'.now-playing-content':'.player-art-stage')).toHaveCSS('background-image',/piano.webp/);
      await expect(page.locator('.noir-disc')).toBeVisible();
      if(portrait){
        const cover=await page.locator('.player-artwork').boundingBox();
        const transport=await page.locator('.player-transport').boundingBox();
        const disc=await page.locator('.noir-disc').boundingBox();
        expect(cover!.width).toBeGreaterThan(width*.48);
        expect(disc!.x+disc!.width).toBeGreaterThan(cover!.x+cover!.width+width*.10);
        expect(transport!.y).toBeGreaterThan(cover!.y+cover!.height);
        if(mediaAvailable){
          const sleeve=page.locator('.player-artwork');
          const tilt=()=>sleeve.evaluate(el=>(el as HTMLElement).style.getPropertyValue('--artwork-tilt'));
          const original=await tilt();
          expect(original).toMatch(/deg$/);
          await expect(sleeve).not.toHaveCSS('transform','none');
          const lyricsButton=page.locator('.lyrics-preview');
          await expect(lyricsButton).toBeVisible();
          const artStage=page.locator('.player-art-stage');
          await page.locator('.player-sheet [title="Next track"]').scrollIntoViewIfNeeded();
          const stageHeight=await artStage.evaluate(node=>node.getBoundingClientRect().height);
          try {
            await page.locator('.player-sheet [title="Next track"]').click();
            await expect.poll(tilt).not.toBe(original);
            await expect(lyricsButton).toHaveCount(0);
            expect(await artStage.evaluate(node=>node.getBoundingClientRect().height)).toBeCloseTo(stageHeight,0);
          } finally { releaseLyrics(); }
          await expect(lyricsButton).toBeVisible();
          expect(await artStage.evaluate(node=>node.getBoundingClientRect().height)).toBeCloseTo(stageHeight,0);
        }
      }
    }
    if(mediaAvailable)await page.locator('.player-main-play').click();
    await expect(page.locator('.noir-disc')).toHaveCSS('animation-play-state','paused');
    await page.emulateMedia({reducedMotion:'reduce'});
    await expect(page.locator('.noir-disc')).toHaveCSS('animation-name','none');
    await page.emulateMedia({reducedMotion:'no-preference'});
    if(mediaAvailable)await page.locator('.player-main-play').click();
    const preview = page.getByRole('button',{name:'Lyrics',exact:true});
    await expect(preview).toBeVisible();
    expect(await preview.evaluate(node=>Array.from(node.querySelectorAll('.lyrics-preview-lines > span')).filter(line=>line.getClientRects().length).every(line=>line.getBoundingClientRect().bottom<=node.getBoundingClientRect().bottom))).toBe(true);
    await preview.click();await shot('lyrics');
    const lyricsScreen=page.getByRole('dialog',{name:'Lyrics',exact:true});
    await expect.poll(async()=>{
      const bounds=await lyricsScreen.boundingBox();
      return bounds&&[bounds.x,bounds.y,bounds.width,bounds.height].map(Math.round);
    }).toEqual([0,0,width,height]);
    await expect(page.getByRole('dialog',{name:'Lyrics',exact:true}).getByRole('heading',{name:'Lyrics',exact:true})).toBeVisible();
    await page.locator('.mood-start').click();
    for(let i=0;i<3;i++)await page.locator('.mood-lyric-choice').nth(i).click();
    await page.getByText('Preview card',{exact:true}).click();
    await expect(page.locator('.mood-card-image')).toBeVisible();await shot('preview');
    // WebKit rounds the intersection to device pixels, even at fractional heights.
    await expect(page.locator('.mood-card-image')).toBeInViewport({ratio:.998});
    await page.getByRole('button',{name:'Landscape'}).click();
    await shot('landscape');
    await page.getByLabel('Close lyrics').click();
    await page.locator('.player-sheet [title="Queue"]').click();await shot('queue');
    await page.getByLabel('Close queue').click();
    await open();await page.locator('.player-sheet [aria-label="Open fullscreen listening"]').click();
    const scene=page.locator('.immersive-scene');
    await expect(scene).toBeVisible();
    await shot('full');
    await expect.poll(()=>scene.locator('.noir-scene img').evaluate((img:HTMLImageElement)=>img.currentSrc)).toContain(height>width?'penthouse.webp':'vinyl.webp');
    await scene.getByLabel('Show fullscreen lyrics').click();await shot('full-toggle');
    await scene.getByLabel('Exit fullscreen listening').click();
    await open();await page.locator('.player-cover-link').click();await shot('album');
    await page.locator('.album-artist-link').click();await shot('artist');
    await nav('Home');
    await page.getByRole('button',{name:'Settings',exact:true}).click();
    await shot('settings');
    await page.getByRole('button',{name:'Appearance',exact:true}).click();
    await shot('appearance');
    await page.getByLabel('Back to Settings',{exact:true}).click();
    await page.getByLabel('Back to Home',{exact:true}).click();
    await page.locator('.collection-shortcuts button').last().click();
    await shot('downloads');
    await page.evaluate(async()=>{const path='/src/lib/appearance.ts';(await import(path)).chooseTheme('classic');});
    await expect(page.locator('.noir-scene')).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}
