import {test,expect} from '@playwright/test';test.use({serviceWorkers:'block',viewport:{width:402,height:874}});
for(const own of [true,false])test(`${own?'own':'other'} profile renders without waiting for connections or full library`,async({page})=>{
 let connectionRequests=0;const profileRequests:string[]=[];let release!:()=>void;const connectionGate=new Promise<void>(r=>release=r);await page.route('**/api/**',async r=>{const url=new URL(r.request().url());let data:any={songs:[],tracks:[],artists:[],albums:[]};if(url.pathname.endsWith('/session'))data={profile:{uid:'me',displayName:'My listener'},expiresAt:Date.now()+86400000};else if(url.pathname.endsWith('/library'))data={unchanged:true,revision:1};else if(url.pathname.includes('/people'))data=[{id:'other',name:'Another listener'}];else if(url.pathname.includes('/connections/')){connectionRequests++;await connectionGate;data={followers:[{id:'friend',name:'Friend'}],following:[]};}else if(url.pathname.includes('/profile/')){profileRequests.push(url.search);const id=url.pathname.split('/').pop();data={id,name:id==='me'?'My listener':'Another listener',picture:'',followers:1,following:0,playlists:[{id:'mix',title:'Large mix',trackCount:3000,tracks:[{id:'t',artworkUrl:'/icon.svg'}]}],recap:[],history:null,...(id==='me'?{settings:{name:'My listener',picture:'',publicPlaylists:['mix'],recapPublic:true,historyPublic:false}}:{})};}await r.fulfill({json:data});});
 await page.goto('/');if(own)await page.getByRole('button',{name:'Your profile',exact:true}).click();else{await page.getByRole('navigation').getByRole('button',{name:'Search',exact:true}).click();await page.getByRole('button',{name:'People',exact:true}).click();await page.getByLabel('Search people',{exact:true}).fill('Another');await page.locator('.social-person').click();}
 await expect(page.locator('.profile-design h1')).toHaveText(own?'My listener':'Another listener');await expect(page.locator('.profile-playlist-open')).toContainText('3000 songs');expect(profileRequests).toContain('?summary=1');expect(connectionRequests).toBe(0);await expect(page.locator('.profile-bottom-tabs').getByRole('button',{name:'History'})).toHaveCount(0);await page.getByRole('button',{name:'1 followers',exact:true}).click();await expect(page.getByRole('status').filter({hasText:'Loading connections'})).toBeVisible();expect(connectionRequests).toBe(1);release();await expect(page.locator('.profile-person-row')).toContainText('Friend');
});

test('warm Frutiger Aero profile reopens without a new request and fits narrow phones',async({page},testInfo)=>{
 let summaries=0;
 await page.route('**/api/**',route=>{
  const url=new URL(route.request().url());
  if(url.pathname.endsWith('/session'))return route.fulfill({json:{profile:{uid:'aero-fixture'},expiresAt:Date.now()+86400000}});
  if(url.pathname.endsWith('/profile/aero-fixture')){
   if(url.searchParams.get('summary')==='1')summaries++;
   const title='A long listener name with favorite songs';
   return route.fulfill({json:{id:'aero-fixture',name:title,picture:'',followers:10,following:22,
    playlists:[{id:'mix',title:'Favorite records',trackCount:290,tracks:[]}],recap:[],history:[],
    settings:{name:title,picture:'',publicPlaylists:['mix'],recapPublic:true,historyPublic:true}}});
  }
  return route.fulfill({json:{status:'ok',unchanged:true,revision:1,tracks:[],songs:[],artists:[],albums:[]}});
 });
 await page.goto('/');
 await page.evaluate(async()=>{const path='/src/lib/appearance.ts';(await import(path)).chooseTheme('aero');});
 await page.setViewportSize({width:320,height:780});
 const open=page.getByRole('button',{name:'Your profile',exact:true});
 await open.click();
 await expect(page.locator('.profile-hero h1')).toHaveText('A long listener name with favorite songs');
 await expect(page.locator('.profile-hero')).toHaveCSS('padding-left','16px');
 await expect(page.locator('.profile-bottom-tabs').getByRole('button')).toHaveCount(2);
 expect(await page.locator('#main-content-scroll').evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
 await page.screenshot({path:testInfo.outputPath('aero-profile-320.png')});
 await page.getByRole('button',{name:'Back',exact:true}).click();
 await open.click();
 await expect(page.locator('.profile-playlist-open')).toContainText('Favorite records');
 expect(summaries).toBe(1);
});

test('a cached profile photo appears before the profile response on a cold reopen', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
  });
  const avatar = 'https://lh3.googleusercontent.com/avatar-fixture';
  let downloaded = 0;
  let summaryGate: Promise<void> | undefined;
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/session')) return route.fulfill({ json: { profile: { uid: 'me' }, expiresAt: Date.now() + 86400000 } });
    if (url.pathname.endsWith('/profile/other')) {
      await summaryGate;
      return route.fulfill({ json: { id: 'other', name: 'Another listener', picture: avatar, playlists: [], followers: 0, following: 0, history: null, recap: null } });
    }
    if (url.pathname.endsWith('/artwork') && url.searchParams.get('url') === avatar) {
      downloaded++;
      return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><circle cx="32" cy="32" r="32" fill="steelblue"/></svg>' });
    }
    return route.fulfill({ json: { status: 'ok', unchanged: true, tracks: [], songs: [], albums: [], artists: [] } });
  });
  await page.goto('/?profile=other');
  const photo = page.locator('img.profile-avatar');
  await expect(photo).toHaveAttribute('src', /^blob:/);
  await expect.poll(() => photo.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(64);
  expect(downloaded).toBe(1);

  let release!: () => void;
  summaryGate = new Promise(resolve => { release = resolve; });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('status', { name: 'Loading profile' }).locator('img.profile-avatar')).toHaveAttribute('src', /^blob:/);
  await expect.poll(() => photo.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(64);
  expect(downloaded).toBe(1);
  release();
  await expect(page.locator('.profile-hero h1')).toHaveText('Another listener');
  await expect(photo).toHaveAttribute('src', /^blob:/);
  expect(downloaded).toBe(1);
});

test('a listening diary retries a failed request and caches the recovered response', async ({ page }) => {
  let diaryRequests = 0;
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/account/session') {
      return route.fulfill({ json: { profile: { uid: 'me' }, expiresAt: Date.now() + 86400000 } });
    }
    if (path === '/api/account/profile/other') {
      return route.fulfill({ json: { id: 'other', name: 'Another listener', picture: '', followers: 0, following: 0, playlists: [], recap: null, history: [] } });
    }
    if (path === '/api/account/listening/other') {
      diaryRequests++;
      if (diaryRequests === 1) return route.fulfill({ status: 503 });
      return route.fulfill({ json: { name: 'Another listener', recap: null, history: [] } });
    }
    return route.fulfill({ json: { status: 'ok', unchanged: true, tracks: [], songs: [], albums: [], artists: [] } });
  });
  await page.goto('/?profile=other');
  const history = page.locator('.profile-bottom-tabs').getByRole('button', { name: 'History', exact: true });
  await history.click();
  const error = page.getByRole('alert').filter({ hasText: 'Couldn’t load this listening diary.' });
  await expect(error).toBeVisible();
  await error.getByRole('button', { name: 'Try again' }).click({ timeout: 3000 });
  await expect(page.getByRole('heading', { name: 'Full history', exact: true })).toBeVisible();
  await expect(error).toHaveCount(0);
  expect(diaryRequests).toBe(2);

  await page.getByRole('button', { name: 'Back to profile' }).click();
  await history.click();
  await expect(page.getByRole('heading', { name: 'Full history', exact: true })).toBeVisible();
  expect(diaryRequests).toBe(2);
});
