import {test, expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {wave} from './fixtures/bridge-media';

test.use({serviceWorkers:'block',viewport:{width:390,height:844}});

test('Home opens an independent listening hub with a playable friend post and comments', async ({page}, info) => {
  const track = {id:'ytm:abcdefghijk',source:'ytmusic',sourceId:'abcdefghijk',cloudKey:'ytmusic://abcdefghijk',title:'Blue hour',artworkUrl:'https://lh3.googleusercontent.com/cover=w80-h80',artist:'Test artist',album:'Test album',duration:30};
  const author = {id:'friend',name:'Ari'};
  const clip = readFileSync('tests/fixtures/offline-complete.mp3');
  const nextTrack = {...track,id:'ytm:mnopqrstuvw',sourceId:'mnopqrstuvw',cloudKey:'ytmusic://mnopqrstuvw',title:'After hours'};
  const artworkSizes: string[] = [];
  const artwork = '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="1200"><rect width="1200" height="1200" fill="#284772"/></svg>';
  await page.route('https://lh3.googleusercontent.com/**', route => {
    artworkSizes.push(route.request().url());
    return route.fulfill({contentType:'image/svg+xml',body:artwork});
  });
  let previewRequests = 0;
  let feedRequests = 0;
  const stamps: {id:string;reaction:string;author:{id:string;name:string};mine:boolean;x:number;y:number;rotation:number}[] = [];
  stamps.push({id:'someone-elses-reaction',reaction:'heart',author:author,mine:false,x:0,y:.31,rotation:2});
  const avatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jvxkAAAAASUVORK5CYII=';
  let comments: {id:string;text:string;author:typeof author;createdAt:number}[] = [];
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/artwork') return route.fulfill({contentType:'image/svg+xml',body:artwork});
    if (path.startsWith('/api/account/profile/')) return route.fulfill({json:{picture:avatar}});
    if (path === '/api/account/session') return route.fulfill({json:{profile:{uid:'viewer'},expiresAt:Date.now()+86400000}});
    if (path === '/api/account/listening-feed') {
      feedRequests++;
      return route.fulfill({json:{posts:[{id:'one',author,track,playedAt:Date.now(),previewable:true,
        liked:false,likes:0,stamps,comments:comments.length},
        {id:'two',author:{id:'another',name:'Sam'},track:nextTrack,playedAt:Date.now(),previewable:true,liked:false,likes:0,comments:0}]}});
    }
    if (path === '/api/account/listening-feed/friend/one') {
      if (route.request().method() === 'POST') {
        const body = route.request().postDataJSON();
        if (body.stamp && !stamps.some(stamp => stamp.id === body.stamp.id)) {
          const previous = stamps.findIndex(stamp => stamp.mine);
          if (previous >= 0) stamps.splice(previous,1);
          if (body.stamp.reaction) stamps.push({...body.stamp,author:{id:'viewer',name:'Listener'},
            mine:true,x:body.stamp.reaction === 'fire' ? 1 : .65,y:body.stamp.reaction === 'fire' ? .65 : 0,rotation:-5});
        }
        if (body.text) comments = [{id:body.id,text:body.text,author,createdAt:Date.now()}];
      }
      return route.fulfill({json:{liked:false,likes:0,stamps,comments}});
    }
    if (path.startsWith('/api/ytmusic/preview/')) {
      previewRequests++;
      return route.fulfill({contentType:'audio/mpeg', headers:{'content-length':String(clip.length)}, body:clip});
    }
    if (path.startsWith('/api/ytmusic/stream/')) return route.fulfill({contentType:'audio/wav',body:wave(30)});
    return route.fulfill({json:{status:'ok',unchanged:true,tracks:[],artists:[],albums:[],enabled:false}});
  });
  await page.goto('/');
  await expect(page.getByRole('button',{name:'Listening Recap'})).toBeVisible();
  await expect(page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name:'Recap',exact:true})).toHaveCount(0);
  await page.evaluate(async track => {
    const module = '/src/lib/audio/PlayerEngine.ts';
    await (await import(module)).playerEngine.playTrack(track,[track]);
  },track);
  await expect(page.locator('#bottom-player-bar')).toBeVisible();
  await page.getByRole('button',{name:/Listening Recap/}).click();
  await expect(page.locator('#bottom-player-bar')).toHaveCount(0);
  await expect.poll(() => page.evaluate(async () => {
    const module = '/src/lib/audio/PlayerEngine.ts';
    return (await import(module)).playerEngine.getState().isPlaying;
  })).toBe(false);
  await expect(page.getByRole('navigation',{name:'Main navigation'})).toBeHidden();
  const post = page.getByRole('article').filter({hasText:'Blue hour'});
  await expect(post).toContainText('Ari');
  await expect(page.getByRole('heading',{name:'Friends',exact:true})).toHaveCount(0);
  await expect(page.getByRole('button',{name:/Refresh friends/})).toHaveCount(0);
  await expect.poll(() => artworkSizes.some(url => url.includes('w1200-h1200'))).toBe(true);
  await expect.poll(() => post.getByRole('img',{name:'Test album'}).evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1200);
  const nav = page.getByRole('navigation',{name:'Listening Recap'});
  const navBox = (await nav.boundingBox())!;
  expect(navBox.y + navBox.height).toBeGreaterThan(830);
  const artworkBox = (await post.locator('.listening-cover').boundingBox())!;
  expect(artworkBox.x + artworkBox.width / 2).toBeCloseTo(195,0);
  const strip = page.getByRole('group',{name:'Reactions'});
  await expect.poll(async () => {
    const stripBox = (await strip.boundingBox())!;
    const currentNav = (await nav.boundingBox())!;
    return Math.abs(stripBox.y + stripBox.height - currentNav.y);
  }).toBeLessThan(1);
  await expect(page.getByRole('button',{name:'Next listen'})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Previous listen'})).toHaveCount(0);
  await page.screenshot({path:info.outputPath('friends-feed.png'),animations:'disabled'});
  const getPreview = () => page.evaluate(async () => {
    const module = '/src/lib/audio/PlayerEngine.ts';
    return (await import(module)).playerEngine.getPreviewState();
  });
  await expect.poll(() => previewRequests).toBe(2);
  expect((await getPreview()).status).toBe('idle');
  await post.getByRole('button',{name:'Unmute previews'}).click();
  await expect.poll(getPreview).toMatchObject({id:track.id,status:'playing'});
  const reel = page.locator('.listening-reel');
  await reel.focus();
  await reel.press('ArrowDown');
  await expect.poll(() => reel.evaluate(node => Math.round(node.scrollTop / node.clientHeight))).toBe(1);
  await expect.poll(getPreview).toMatchObject({id:nextTrack.id,status:'playing'});
  await reel.focus();
  await reel.press('ArrowUp');
  await expect.poll(() => reel.evaluate(node => node.scrollTop)).toBe(0);
  await expect.poll(getPreview).toMatchObject({id:track.id,status:'playing'});
  expect(previewRequests).toBe(2);
  await post.getByRole('button',{name:'Mute previews'}).click();
  await expect.poll(getPreview).toMatchObject({status:'idle'});
  const blocksPinch = (selector: string) => page.locator(selector).evaluate(node => {
    const pinch = new Event('gesturestart',{bubbles:true,cancelable:true});
    const touch = new Event('touchstart',{bubbles:true,cancelable:true});
    Object.defineProperty(touch,'touches',{value:[{},{}]});
    return !node.dispatchEvent(pinch) && !node.dispatchEvent(touch);
  });
  expect(await blocksPinch('.listening-hub-nav')).toBe(true);
  const save = post.getByRole('button',{name:'Save to Liked Songs'});
  await save.click();
  await expect(post.getByRole('button',{name:'Remove from Liked Songs'})).toHaveAttribute('aria-pressed','true');
  expect(await strip.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
  const fire = strip.getByRole('button',{name:'React with Fire',exact:true});
  await fire.click();
  await expect(page.locator('.listening-stamp-flight')).toBeVisible();
  const placed = post.getByRole('button',{name:'Listener reacted with Fire'});
  await expect(placed).toHaveCount(1);
  const artFrame = (await post.locator('.listening-cover').boundingBox())!;
  const fireStamp = (await placed.boundingBox())!;
  expect(fireStamp.width).toBeGreaterThan(50);
  expect(artFrame.x + artFrame.width - (fireStamp.x + fireStamp.width)).toBeCloseTo(3,0);
  expect(fireStamp.x).toBeGreaterThan(artFrame.x);
  await expect(fire).toHaveAttribute('aria-pressed','true');
  await placed.click();
  const reactionDetails = page.getByRole('dialog',{name:'Reactions on this listen'});
  await expect(reactionDetails.getByRole('listitem')).toHaveCount(2);
  await expect(reactionDetails.getByRole('listitem').filter({hasText:'Ari'}).getByLabel('Love')).toBeVisible();
  await expect(reactionDetails.getByRole('listitem').filter({hasText:'Listener'}).getByLabel('Fire')).toBeVisible();
  await expect(reactionDetails.locator('img.listening-avatar')).toHaveCount(2);
  await reactionDetails.getByRole('button',{name:'Close reaction details'}).click();
  const love = strip.getByRole('button',{name:'React with Love',exact:true});
  await love.click();
  await expect(placed).toHaveCount(0);
  await expect(post.getByRole('button',{name:'Listener reacted with Love'})).toBeVisible();
  await love.click();
  await expect(post.getByRole('button',{name:'Listener reacted with Love'})).toHaveCount(0);
  await expect(love).toHaveAttribute('aria-pressed','false');
  await expect(post.getByRole('button',{name:'Ari reacted with Love'})).toBeVisible();
  await fire.click();
  await expect(placed).toHaveCount(1);
  const position = await placed.getAttribute('style');
  await post.getByRole('button',{name:'Options for Blue hour'}).click();
  const options = page.getByRole('dialog',{name:'Options for Blue hour'});
  await options.getByRole('button',{name:'Add to Queue'}).click();
  await expect.poll(() => page.evaluate(async () => {
    const module = '/src/lib/audio/PlayerEngine.ts';
    return (await import(module)).playerEngine.getQueue().some((item: {track:{title:string};manual?:boolean})=>item.track.title==='Blue hour' && item.manual);
  })).toBe(true);
  await post.getByRole('button',{name:'Options for Blue hour'}).click();
  await options.getByRole('button',{name:'Add to Playlist'}).click();
  const picker = page.getByRole('dialog',{name:'Add to playlist'});
  await expect(picker).toBeVisible();
  await page.keyboard.press('Escape');
  await post.getByRole('button',{name:'Open comments'}).click();
  const dialog = page.getByRole('dialog',{name:'Comments'});
  const composer = dialog.getByRole('textbox');
  await composer.fill('Love this track');
  expect(await blocksPinch('.overlay-comments .dialog-sheet')).toBe(true);
  const closedKeyboard = (await dialog.boundingBox())!;
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    const height = viewport.height;
    Object.defineProperty(viewport,'height',{configurable:true,get:()=>height-310});
    viewport.dispatchEvent(new Event('resize'));
  });
  await expect.poll(async () => (await dialog.boundingBox())!.y + (await dialog.boundingBox())!.height)
    .toBeLessThan(closedKeyboard.y + closedKeyboard.height - 280);
  await expect(composer).toBeFocused();
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Reflect.deleteProperty(viewport,'height');
    viewport.dispatchEvent(new Event('resize'));
  });
  await dialog.getByRole('button',{name:'Post',exact:true}).click();
  await expect(dialog.getByText('Love this track')).toBeVisible();
  await dialog.getByRole('button',{name:'Close comments'}).click();
  await post.getByRole('button',{name:'Unmute previews'}).click();
  await expect.poll(getPreview).toMatchObject({status:'playing'});
  await reel.hover();
  await page.mouse.wheel(0, Math.ceil(await reel.evaluate(node => node.clientHeight * .67)));
  await expect.poll(() => reel.evaluate(node => Math.round(node.scrollTop / node.clientHeight))).toBe(1);
  await page.getByRole('button',{name:'My recap'}).click();
  await expect(page.getByRole('region',{name:'Daily recap'})).toBeVisible();
  await expect.poll(getPreview).toMatchObject({status:'idle'});
  await page.getByRole('button',{name:'Friends',exact:true}).click();
  await expect.poll(() => reel.evaluate(node => Math.round(node.scrollTop / node.clientHeight))).toBe(1);
  expect(feedRequests).toBe(1);
  await reel.focus();
  await reel.press('ArrowUp');
  await expect.poll(() => reel.evaluate(node => node.scrollTop)).toBe(0);
  await expect(fire).toHaveAttribute('aria-pressed','true');
  await expect(post.getByRole('button',{name:'Mute previews'})).toBeVisible();
  await expect(post.getByRole('button',{name:'Open comments'})).toContainText('1');
  await page.setViewportSize({width:320,height:800});
  expect(await page.locator('#main-content-scroll').evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);
  await page.getByRole('button',{name:'Home',exact:true}).click();
  await expect(page.getByRole('navigation',{name:'Main navigation'})).toBeVisible();
  await expect(page.locator('#bottom-player-bar')).toBeVisible();
  await page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name:'Library',exact:true}).click();
  await page.locator('.playlist-library-list').getByRole('button',{name:'Liked Songs',exact:true}).click();
  await expect(page.locator('#playlist-detail-view')).toContainText('Blue hour');
  await page.reload();
  await page.getByRole('button',{name:'Listening Recap'}).click();
  await expect(post.getByRole('button',{name:'Unmute previews'})).toBeVisible();
  await expect(placed).toHaveCount(1);
  expect(await placed.getAttribute('style')).toBe(position);
});
