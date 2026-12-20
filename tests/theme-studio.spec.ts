import { readFile } from 'node:fs/promises';
import { test, expect } from '@playwright/test';

test.use({ viewport: { width: 1440, height: 960 }, serviceWorkers: 'block' });

test.beforeEach(async ({ page }) => {
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/account/session') return route.fulfill({ json: { profile: { uid: 'studio-fixture', displayName: 'Listener' }, expiresAt: Date.now() + 86_400_000 } });
    if (path === '/api/account/library') return route.fulfill({ json: { revision: 1, collections: {} } });
    return route.fulfill({ json: { status: 'ok', songs: [], albums: [], artists: [], enabled: false } });
  });
});

test('inspects the real Sonora interface and applies a saved responsive theme', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings', exact: true }).first().click();
  await page.getByRole('button', { name: 'Appearance', exact: true }).click();
  await page.getByRole('link', { name: 'Open Theme Studio' }).click();
  await expect(page.getByRole('heading', { name: 'Theme Studio', exact: true })).toBeVisible();

  const frame = page.frameLocator('iframe[title="Live Sonora preview"]');
  const search = frame.locator('#nav-search');
  await expect(search).toBeVisible();
  const originalFill = await search.evaluate(element => getComputedStyle(element).backgroundColor);
  await search.click();
  await expect(page.getByRole('heading', { name: 'Search', exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: 'Fill', exact: true }).fill('#246b54');
  await expect(search).toHaveCSS('background-color', 'rgb(36, 107, 84)');
  await page.screenshot({ path: test.info().outputPath('studio-desktop.png') });
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(search).toHaveCSS('background-color', originalFill);
  await page.getByRole('button', { name: 'Redo', exact: true }).click();
  await expect(search).toHaveCSS('background-color', 'rgb(36, 107, 84)');
  await page.getByLabel('Element state').selectOption('hover');
  await page.getByRole('textbox', { name: 'Fill', exact: true }).fill('#163d2e');
  await expect(search).toHaveCSS('background-color', 'rgb(22, 61, 46)');
  await page.getByLabel('Element state').selectOption('normal');
  await expect(search).toHaveCSS('background-color', 'rgb(36, 107, 84)');

  await page.getByRole('button', { name: 'Interact with Sonora' }).click();
  await search.click();
  await expect(frame.getByRole('searchbox', { name: 'Search songs' })).toBeVisible();

  await page.getByRole('button', { name: 'Phone preview' }).click();
  await expect(frame.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  await page.getByRole('button', { name: 'Desktop preview' }).click();
  await page.getByRole('button', { name: 'Theme', exact: true }).click();
  await page.getByRole('textbox', { name: 'Theme name' }).fill('Forest glow');
  await page.getByRole('button', { name: 'Save theme' }).click();
  await expect(page.getByRole('status')).toContainText('Theme saved');

  await page.getByRole('button', { name: 'Export theme' }).click();
  const [artifact] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Sonora theme (.json)' }).click(),
  ]);
  const exported = JSON.parse(await readFile((await artifact.path())!, 'utf8'));
  expect(exported.name).toBe('Forest glow');
  expect(exported.rules).toEqual(expect.arrayContaining([
    expect.objectContaining({ selector: '#nav-search', styles: { 'background-color': '#246b54' } }),
  ]));

  await page.getByRole('button', { name: 'Apply theme', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Applied to Sonora');
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-sonora-studio-theme', exported.id);
  await expect(page.locator('#nav-search')).toHaveCSS('background-color', 'rgb(36, 107, 84)');

  await page.goto('/theme-studio');
  exported.name = 'Imported glow';
  await page.getByLabel('Sonora theme file').setInputFiles({
    name: 'import.sonora-theme.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(exported)),
  });
  await expect(page.getByRole('textbox', { name: 'Theme name' })).toHaveValue('Imported glow');
  await expect(page.getByRole('button', { name: 'Imported glow' })).toBeVisible();
  await page.getByRole('button', { name: 'Restore built-in appearance' }).click();
  await page.goto('/');
  await expect(page.locator('html')).not.toHaveAttribute('data-sonora-studio-theme', /./);
});


test('removes and restores elements and applies an assistant edit to the selected button', async ({ page }) => {
  await page.route('**/api/ai/studio/source/history', route=>route.fulfill({json:[]}));
  await page.route('**/api/theme-studio/published', route => route.fulfill({
    json:{theme:null,revision:null,canPublish:true,canUseCodex:true},
  }));
  await page.route('**/api/ai/studio', route => {
    const body = route.request().postDataJSON();
    expect(body.provider).toBe('codex');
    expect(JSON.parse(body.context)).toMatchObject({
      request: 'Make this button pulse and open Settings',
      selection: {selector:'#nav-search', tag:'BUTTON', canBindAction:true, state:'normal', viewport:'all'},
    });
    return route.fulfill({json:{
      message:'The button now pulses and opens Settings.',
      styles:{'animation-duration':'1.2s','animation-timing-function':'linear'},
      motion:'Pulse',
      action:'settings',
    }});
  });
  await page.goto('/theme-studio');
  const frame = page.frameLocator('iframe[title="Live Sonora preview"]');
  const search = frame.locator('#nav-search');
  await search.click();
  await page.getByRole('button',{name:'Remove element',exact:true}).click();
  await expect(search).toBeHidden();
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  await expect(search).toBeVisible();
  await page.getByRole('button',{name:'Redo',exact:true}).click();
  await expect(search).toBeHidden();
  await page.getByRole('button',{name:'Restore element',exact:true}).click();
  await expect(search).toBeVisible();
  await page.getByText('AI assistant',{exact:true}).click();
  await expect(page.getByLabel('AI connection')).toHaveValue('codex');
  await page.getByLabel('Ask AI to edit selection').fill('Make this button pulse and open Settings');
  await page.getByRole('button',{name:'Apply AI changes'}).click();
  await expect(page.getByRole('status')).toHaveText('The button now pulses and opens Settings.');
  await expect(search).toHaveCSS('animation-name','sonora-studio-pulse');
  await expect(search).toHaveCSS('animation-duration','1.2s');
  await expect(search).toHaveCSS('animation-timing-function','linear');
  await expect(page.getByLabel('Button action')).toHaveValue('settings');
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  await expect(page.getByLabel('Button action')).toHaveValue('');
  await page.getByRole('button',{name:'Redo',exact:true}).click();
  await search.click();
  await expect(page.getByRole('heading',{name:'Search',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Interact with Sonora'}).click();
  await search.click();
  await expect(frame.getByRole('button',{name:'Appearance',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Apply theme',exact:true}).click();
  await page.goto('/');
  await page.locator('#nav-search').click();
  await expect(page.getByRole('button',{name:'Appearance',exact:true})).toBeVisible();
  await page.goto('/theme-studio');
  await page.getByRole('button',{name:'AI change history',exact:true}).click();
  const history = page.getByRole('dialog',{name:'AI change history'});
  await expect(history.getByText('Make this button pulse and open Settings',{exact:true})).toBeVisible();
  await history.getByRole('button',{name:'Revert theme edit'}).click();
  await expect(history.getByText(/· Reverted/)).toBeVisible();
  await page.goto('/');
  await page.locator('#nav-search').click();
  await expect(page.getByRole('searchbox',{name:'Search songs'})).toBeVisible();
});

test('queues separate selections and deploys their reviewed patches in one batch', async ({ page }) => {
  await page.route('**/api/theme-studio/published', route => route.fulfill({
    json:{themes:[],revision:null,canPublish:true,canUseCodex:true},
  }));
  const queued:Array<{id:string;prompt:string;selection:string;status:string;patch?:string;files?:string[];review:string}> = [];
  await page.route('**/api/ai/studio/source/queue', route => {
    if (route.request().method()==='GET') return route.fulfill({json:queued});
    const body = route.request().postDataJSON();
    const {request,selection} = JSON.parse(body.context);
    expect(selection.selector).toBe(queued.length?'#nav-library':'#nav-search');
    const id = queued.length?'next-fixture':'source-fixture';
    queued.push({id,prompt:request,selection:selection.label,status:'review',review:id+'-revision',
      patch:'--- a/src/example.tsx\n+++ b/src/example.tsx',files:['src/example.tsx']});
    return route.fulfill({status:202,json:{id}});
  });
  let applied = false;
  await page.route('**/api/ai/studio/source/batch', route => {
    expect(route.request().postDataJSON()).toEqual({reviews:[
      {id:'source-fixture',revision:'source-fixture-revision'},
      {id:'next-fixture',revision:'next-fixture-revision'},
    ]});
    applied = true;
    queued[0].status = 'deployed';
    queued[1].status = 'deployed';
    return route.fulfill({status:202,json:{id:'batch-fixture',phase:'checking'}});
  });
  await page.route('**/api/ai/studio/source/deployment?*', route=>route.fulfill({
    json:{id:'batch-fixture',phase:'published',entry:'index-fixture.js'},
  }));
  await page.goto('/theme-studio');
  const frame = page.frameLocator('iframe[title="Live Sonora preview"]');
  await frame.locator('#nav-search').click();
  await page.getByText('AI assistant',{exact:true}).click();
  await page.getByLabel('AI edit mode').selectOption('source');
  await page.getByLabel('Ask AI to edit selection').fill('Update how this button opens search.');
  await page.getByRole('button',{name:'Queue source change'}).click();
  await expect(page.getByRole('status')).toHaveText('Source change queued.');
  await frame.locator('#nav-library').click();
  await page.getByLabel('Ask AI to edit selection').fill('Update how this button opens Library.');
  await page.getByRole('button',{name:'Queue source change'}).click();
  await expect.poll(()=>queued.length).toBe(2);
  await page.reload();
  await page.getByRole('button',{name:'Source change queue',exact:true}).click();
  const queue = page.getByRole('dialog',{name:'Source change queue'});
  await expect(queue.locator('pre').first()).toContainText('+++ b/src/example.tsx');
  await expect(queue.getByText('Library · Ready for review')).toBeVisible();
  expect(applied).toBe(false);
  await queue.getByRole('button',{name:'Apply batch (2)'}).click();
  await expect(page.getByRole('status')).toContainText('Source batch deployed');
  expect(applied).toBe(true);
  await expect(queue.getByText('Library · Deployed')).toBeVisible();
});

test('moves, resizes, and reorders live layout with one undo entry per drag', async ({ page }) => {
  await page.goto('/theme-studio');
  const frame = page.frameLocator('iframe[title="Live Sonora preview"]');
  const item = frame.locator('#nav-search');
  await item.click();
  const drag = async (label: string, move: (from: {x:number;y:number; width:number;height:number}) => {x:number;y:number}) => {
    const handle = frame.getByRole('button', { name:label,exact:true });
    await expect(handle).toBeVisible();
    const from = (await handle.boundingBox())!;
    const destination = move(from);
    await page.mouse.move(from.x+from.width/2,from.y+from.height/2);
    await page.mouse.down();
    await page.mouse.move(destination.x,destination.y,{steps:8});
    await page.mouse.up();
  };
  await drag('Move selected element', rect=>({x:rect.x+rect.width/2+28,y:rect.y+rect.height/2+9}));
  await expect.poll(() => item.evaluate(node=>getComputedStyle(node).translate)).not.toBe('none');
  const moved = await item.evaluate(node=>getComputedStyle(node).translate);
  const selected=(await item.boundingBox())!;
  const oldWidth=selected.width;
  const corner=(await frame.getByRole('button',{name:'Resize from bottom right',exact:true}).boundingBox())!;
  expect(Math.abs((corner.x+corner.width/2)-(selected.x+selected.width))).toBeLessThan(2);
  expect(Math.abs((corner.y+corner.height/2)-(selected.y+selected.height))).toBeLessThan(2);
  await drag('Resize from bottom right', rect=>({x:rect.x+rect.width/2+36,y:rect.y+rect.height/2+12}));
  await expect.poll(async () => (await item.boundingBox())!.width).toBeGreaterThan(oldWidth+15);
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  await expect.poll(async () => (await item.boundingBox())!.width).toBeCloseTo(oldWidth,0);
  await expect(item).toHaveCSS('translate',moved);
  await page.getByRole('button',{name:'Redo',exact:true}).click();
  const first = (await frame.locator('#nav-home').boundingBox())!;
  await drag('Reorder selected element',()=>({x:first.x+first.width/2,y:first.y+3}));
  await expect(frame.locator('#nav-home')).toHaveCSS('order','1');
  await expect(item).toHaveCSS('order','0');
  await page.getByRole('button',{name:'Save theme',exact:true}).click();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('sonora:theme-studio:v1')!).themes[0]);
  expect(saved.rules).toEqual(expect.arrayContaining([
    expect.objectContaining({selector:'#nav-search',styles:expect.objectContaining({translate:expect.any(String),width:expect.any(String),order:'0'})}),
    expect.objectContaining({selector:'#nav-home',styles:{order:'1'}}),
  ]));
});



test('published edits follow the listener’s selected theme without changing it', async ({ page, browser, baseURL }) => {
  let published: {id:string; name:string; base:string}[] = [];
  let revision:string|null = null;
  const listenerContext=await browser.newContext({serviceWorkers:'block'});
  try {
    const relay = (owner: boolean) => async (route: import('@playwright/test').Route) => {
      const request=route.request();
      if(request.method()!=='GET') {
        expect(owner).toBe(true);
        const body=request.postDataJSON();
        expect(body.revision).toBe(revision);
        const base = body.theme?.base ?? body.base;
        published=published.filter(theme=>theme.base!==base);
        if(request.method()==='PUT') published.push(body.theme);
        revision=String(Number(revision || 0)+1);
      }
      await route.fulfill({json:{themes:published,revision,canPublish:owner}});
    };
    await page.route('**/api/theme-studio/published',relay(true));
    await listenerContext.route('**/api/**',route=>{
      const resource=new URL(route.request().url()).pathname;
      if(resource==='/api/account/session')return route.fulfill({json:{profile:{uid:'other-listener'},expiresAt:Date.now()+86_400_000}});
      return route.fulfill({json:{status:'ok',songs:[],albums:[],artists:[],enabled:false}});
    });
    await listenerContext.route('**/api/theme-studio/published',relay(false));
    await listenerContext.addInitScript(()=>{
      if(!localStorage.getItem('sonora:appearance:v1'))localStorage.setItem('sonora:appearance:v1',JSON.stringify({style:'retro',preset:'default'}));
    });
    const listener=await listenerContext.newPage();
    await listener.goto(baseURL!);
    await expect(listener.locator('html')).toHaveAttribute('data-style','retro');

    await page.goto('/theme-studio');
    await page.getByRole('combobox',{name:'Start from a Sonora theme'}).selectOption('aero');
    await page.getByRole('textbox',{name:'Theme name'}).fill('Server Aero colors');
    await page.getByRole('button',{name:'Publish theme to server'}).click();
    expect(published).toEqual([]);
    await page.getByRole('button',{name:'Publish edits',exact:true}).click();
    await expect(page.getByRole('status')).toContainText('Theme published');
    await listener.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await expect.poll(()=>listener.evaluate(()=>localStorage.getItem('sonora:published-theme:v2'))).toContain('Server Aero colors');
    await expect(listener.locator('html')).toHaveAttribute('data-style','retro');
    await expect(listener.locator('html')).not.toHaveAttribute('data-sonora-studio-theme',/./);
    await listener.goto(new URL('/theme-studio',baseURL).href);
    await expect(listener.locator('.studio-server-theme').getByText('Frutiger Aero',{exact:true})).toBeVisible();
    await expect(listener.getByRole('button',{name:'Publish theme to server'})).toHaveCount(0);
    await expect(listener.getByRole('button',{name:'Apply theme',exact:true})).toBeEnabled();
    await listener.goto(baseURL!);
    await listener.getByRole('button',{name:'Settings',exact:true}).first().click();
    await listener.getByRole('button',{name:'Appearance',exact:true}).click();
    await listener.getByRole('button',{name:'Frutiger Aero theme',exact:true}).click();
    await expect(listener.locator('html')).toHaveAttribute('data-style','aero');
    await expect(listener.locator('html')).toHaveAttribute('data-sonora-studio-theme',published[0].id);
    await listener.reload();
    await expect(listener.locator('html')).toHaveAttribute('data-style','aero');
    await expect(listener.locator('html')).toHaveAttribute('data-sonora-studio-theme',published[0].id);

    await page.getByRole('button',{name:'Unpublish Frutiger Aero',exact:true}).click();
    await page.getByRole('button',{name:'Unpublish edits',exact:true}).click();
    await expect(page.getByRole('status')).toContainText('Published edits removed');
    await listener.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await expect(listener.locator('html')).toHaveAttribute('data-style','aero');
    await expect(listener.locator('html')).not.toHaveAttribute('data-sonora-studio-theme',/./);
  } finally { await listenerContext.close(); }
});

