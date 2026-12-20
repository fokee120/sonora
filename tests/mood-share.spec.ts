import {test,expect} from '@playwright/test';import {mkdirSync,writeFileSync} from 'node:fs';
test.use({serviceWorkers:'block',viewport:{width:402,height:874}});
const words=['Meet me where the evening turns to blue','Let the city hum a softer tune','Leave a little light beside the door','We have never needed anything more','Paper moons above the avenue','Every quiet road comes back to you','Keep the little moments in your hands','Like the sea remembers grains of sand','Stay until the coffee loses steam','Let tomorrow wait inside a dream','One more star before we say goodnight','Carry home a pocketful of light'];
async function setup(page:any,plain=false){await page.route('**/api/**',(r:any)=>r.fulfill({json:r.request().url().includes('/account/session')?{profile:{uid:'fixture'},expiresAt:Date.now()+86400000}:{status:'ok',songs:[],tracks:[],artists:[],albums:[]}}));await page.goto('/');await page.evaluate(async({words,plain})=>{const p='/src/lib/db.ts',c='/src/lib/offline/AudioCache.ts';await(await import(c)).audioCache.setLimit(0);await(await import(p)).dbService.setSetting('player_track',{id:'ytm:moodfixture',title:'A softer tune',artist:'The Evening Hours',album:'Little moments',source:'ytmusic',sourceId:'moodfixture',cloudKey:'ytmusic://moodfixture',duration:180,lyrics:plain?words.join('\n'):words.map((text,i)=>'[00:'+String(i*4).padStart(2,'0')+'.00]'+text).join('\n')});const db=(await import(p)).dbService;await db.setSetting('player_queue',[{track:await db.getSetting('player_track',null),queueId:'mood-q'}]);},{words,plain});await page.reload();await page.locator('.mini-track').click();await page.getByRole('button',{name:'Lyrics',exact:true}).click();}
test('selects up to ten lines, exports adaptive PNGs and shares the image without downloads',async({page})=>{await setup(page);await page.evaluate(()=>{Object.defineProperty(navigator,'canShare',{configurable:true,value:({files}:any)=>files?.[0]?.type==='image/png'});Object.defineProperty(navigator,'share',{configurable:true,value:async({files}:any)=>{(window as any).__shared=files.map((f:File)=>({name:f.name,type:f.type,size:f.size}));}});});let downloads=0;page.on('download',()=>downloads++);await page.getByRole('button',{name:'Share the mood',exact:false}).click();const choices=page.locator('.mood-lyric-choice');await choices.first().click();await expect(page.getByRole('group',{name:'Card shape'})).toHaveCount(0);await page.getByRole('button',{name:'Preview card',exact:true}).click();const image=page.locator('.mood-card-image');await expect(image).toBeVisible();const single=await image.evaluate((el:HTMLImageElement)=>({width:el.naturalWidth,height:el.naturalHeight}));expect(single.width).toBe(1080);expect(single.height).toBeLessThan(760);await page.getByRole('button',{name:'Save / share photo',exact:true}).click();expect(await page.evaluate(()=>(window as any).__shared[0].type)).toBe('image/png');expect(downloads).toBe(0);await page.getByRole('button',{name:'Back to line selection',exact:true}).click();for(let i=1;i<10;i++)await choices.nth(i).click();await expect(choices.nth(10)).toBeDisabled();await choices.first().click();await expect(choices.nth(10)).toBeEnabled();await choices.nth(10).click();await page.getByRole('button',{name:'Preview card',exact:true}).click();await expect(image).toBeVisible();const portraitHeight=Number(await image.getAttribute('height'));expect(portraitHeight).toBeGreaterThan(single.height);await page.getByRole('button',{name:'Landscape',exact:true}).click();await expect(page.getByRole('button',{name:'Landscape',exact:true})).toHaveAttribute('aria-pressed','true');expect(Number(await image.getAttribute('height'))).toBeLessThan(1440);await page.getByRole('button',{name:'Portrait',exact:true}).click();await expect(page.getByRole('button',{name:'Portrait',exact:true})).toHaveAttribute('aria-pressed','true');await expect(image).toHaveAttribute('width','1080');await expect(image).toHaveAttribute('height',String(portraitHeight));expect(await page.locator('body').evaluate(e=>e.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);});
test('every theme renders original single-line and multi-line artwork with custom colors and Unicode',async({page,browserName})=>{await setup(page);mkdirSync('.sonora/qa/mood-cards',{recursive:true});for(const theme of ['classic','notebook','retro','gotham','pink','pink-dark'])for(const count of [1,3,10])for(const aspect of (count>2?['portrait','landscape']:['portrait'])){const result=await page.evaluate(async({theme,count,words,aspect})=>{const a='/src/lib/appearance.ts',r='/src/lib/mood/renderMoodCard.ts';const appearance=await import(a);appearance.chooseTheme(theme==='pink-dark'?'pink':theme);if(theme==='pink-dark')appearance.updateAppearance({pinkMode:'dark',...appearance.getThemeColors('pink','dark')});const data=await(await import(r)).renderMoodCard({lines:words.slice(0,count),title:'A softer tune',artist:'The Evening Hours',aspect,artworkUrl:'data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="168" height="168"><rect width="168" height="168" fill="#da7632"/><circle cx="84" cy="84" r="58" fill="#34284d"/></svg>'),appearance:JSON.parse(localStorage.getItem('sonora:appearance:v1')!)});const base64=await new Promise<string>(resolve=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(',')[1]);reader.readAsDataURL(data.blob);});return {width:data.width,height:data.height,base64};},{theme,count,words,aspect});if(aspect==='landscape'){expect(result.width).toBeGreaterThanOrEqual(960);expect(result.width).toBeLessThanOrEqual(1440);}else expect(result.width).toBe(1080);expect(result.height).toBeLessThan(count<=2?1801:aspect==='landscape'?1301:2401);const bytes=Buffer.from(result.base64,'base64');expect(Array.from(bytes.subarray(0,8))).toEqual([137,80,78,71,13,10,26,10]);if(browserName==='chromium')writeFileSync('.sonora/qa/mood-cards/'+theme+'-'+count+'-'+aspect+'.png',bytes);}
 await page.evaluate(async()=>{const a='/src/lib/appearance.ts';(await import(a)).updateAppearance({preset:'custom',accent:'#31736d',background:'#f6eee2'});const r='/src/lib/mood/renderMoodCard.ts';const card=await(await import(r)).renderMoodCard({lines:['على ضوء القمر نكتب الحكاية','A very long unbroken title '+ 'echo'.repeat(30)],title:'Moonlight / 夜の歌',artist:'أغنية',appearance:JSON.parse(localStorage.getItem('sonora:appearance:v1')!)});if(!card.blob.size)throw Error('Missing export');});});
test('plain lyrics support selection and fallback keeps the image in the page',async({page})=>{await setup(page,true);await page.getByRole('button',{name:'Share the mood',exact:false}).click();await page.locator('.mood-lyric-choice').first().click();await page.evaluate(()=>{Object.defineProperty(navigator,'canShare',{configurable:true,value:()=>false});});await page.getByRole('button',{name:'Preview card',exact:true}).click();await expect(page.locator('.mood-card-image')).toBeVisible();await expect(page.getByText(/Touch and hold the card/)).toBeVisible();await expect(page.locator('a[download]')).toHaveCount(0);});

test('song identity leads the card and cached album artwork exports without a network request',async({page})=>{
 await setup(page);
 const result=await page.evaluate(async()=>{
  const database='/src/lib/db.ts',renderer='/src/lib/mood/renderMoodCard.ts',appearance='/src/lib/appearance.ts';
  const art=document.createElement('canvas');art.width=art.height=100;const artContext=art.getContext('2d')!;artContext.fillStyle='#da7632';artContext.fillRect(0,0,100,100);
  const blob=await new Promise<Blob>(resolve=>art.toBlob(b=>resolve(b!),'image/png'));
  await(await(await import(database)).getDB()).put('artworks',{id:'hq:mood-cached-cover',bytes:await blob.arrayBuffer(),mimeType:'image/png',cachedAt:Date.now(),sourceUrl:''});
  const calls:{text:string;x:number;y:number;font:string;align:string}[]=[];
  const prototype=CanvasRenderingContext2D.prototype,original=prototype.fillText;
  prototype.fillText=function(text,x,y,...args){calls.push({text,x,y,font:this.font,align:this.textAlign});return original.call(this,text,x,y,...args);};
  let card;try{card=await(await import(renderer)).renderMoodCard({lines:['A quiet little moment'],title:'A softer tune',artist:'The Evening Hours',trackId:'mood-cached-cover',appearance:(await import(appearance)).getThemeColors('classic')});}finally{prototype.fillText=original;}
  const image=new Image(),url=URL.createObjectURL(card.blob);try{image.src=url;await image.decode();const check=document.createElement('canvas');check.width=card.width;check.height=card.height;const ctx=check.getContext('2d')!;ctx.drawImage(image,0,0);return {calls,pixel:Array.from(ctx.getImageData(130,120,1,1).data),width:card.width,height:card.height};}finally{URL.revokeObjectURL(url);}
 });
 const title=result.calls.find(c=>c.text==='A softer tune')!,artist=result.calls.find(c=>c.text==='The Evening Hours')!,lyric=result.calls.find(c=>c.text==='A quiet little moment')!,brand=result.calls.find(c=>c.text==='SONORA')!;
 const size=(font:string)=>Number(font.match(/([\d.]+)px/)![1]);
 expect(size(title.font)).toBeGreaterThan(size(lyric.font));expect(size(artist.font)).toBeGreaterThan(size(lyric.font));expect(title.font).toContain('800');expect(artist.font).toMatch(/700|bold/);expect(title.align).toBe('left');expect(title.x).toBeLessThan(result.width/2);expect(artist.y).toBeLessThan(lyric.y);expect(brand.align).toBe('right');expect(brand.x).toBeGreaterThan(result.width*.8);expect(brand.y).toBeGreaterThan(result.height-150);expect(brand.y).toBeLessThan(result.height-80);expect(result.pixel).toEqual([218,118,50,255]);
});

test('adaptive layouts keep text and the retro equalizer inside each themed frame',async({page})=>{
 await setup(page);
 const rendered=await page.evaluate(async({words})=>{
  const renderer='/src/lib/mood/renderMoodCard.ts',appearance='/src/lib/appearance.ts';const {renderMoodCard}=await import(renderer),themes=await import(appearance),output:any[]=[];
  for(const theme of ['classic','notebook','retro','gotham','pink','pink-dark'])for(const count of [1,3,10])for(const aspect of (count>2?['portrait','landscape']:['portrait'])){
   themes.chooseTheme(theme==='pink-dark'?'pink':theme);if(theme==='pink-dark')themes.updateAppearance({pinkMode:'dark',...themes.getThemeColors('pink','dark')});
   const text:any[]=[],bars:any[]=[],prototype=CanvasRenderingContext2D.prototype,fillText=prototype.fillText,fillRect=prototype.fillRect;
   prototype.fillText=function(value,x,y,...rest){const m=this.measureText(value);text.push({value,left:x-m.actualBoundingBoxLeft,right:x+m.actualBoundingBoxRight,top:y-m.actualBoundingBoxAscent,bottom:y+m.actualBoundingBoxDescent,size:Number(this.font.match(/([\d.]+)px/)?.[1])});return fillText.call(this,value,x,y,...rest);};
   prototype.fillRect=function(x,y,w,h){if(w===9&&h>=14&&h<=46)bars.push({left:x,right:x+w,top:y,bottom:y+h});return fillRect.call(this,x,y,w,h);};
   try{const card=await renderMoodCard({lines:words.slice(0,count),title:'A softer tune',artist:'The Evening Hours',aspect,appearance:JSON.parse(localStorage.getItem('sonora:appearance:v1')!)});output.push({theme,count,aspect,width:card.width,height:card.height,text,bars});}finally{prototype.fillText=fillText;prototype.fillRect=fillRect;}
  }
  return output;
 },{words});
 for(const card of rendered){
  for(const text of card.text){expect(text.left,card.theme+' '+text.value+' left').toBeGreaterThan(96);expect(text.right,card.theme+' '+text.value+' right').toBeLessThan(card.width-96);expect(text.top,card.theme+' '+text.value+' top').toBeGreaterThan(70);expect(text.bottom,card.theme+' '+text.value+' bottom').toBeLessThan(card.height-82);}
  const brand=card.text.find((t:any)=>t.value==='SONORA'),lyrics=card.text.filter((t:any)=>!['A softer tune','The Evening','Hours','The Evening Hours','SONORA'].includes(t.value));
  expect(card.height-Math.max(...lyrics.map((t:any)=>t.bottom))).toBeLessThan(340);
  if(card.theme==='retro'){expect(card.bars).toHaveLength(9);for(const bar of card.bars){expect(bar.right).toBeLessThan(brand.left-20);expect(bar.bottom).toBeLessThan(card.height-90);expect(bar.top).toBeGreaterThan(card.height-180);}}
 }
 for(const theme of ['classic','notebook','retro','gotham','pink','pink-dark']){const portrait=rendered.filter(c=>c.theme===theme&&c.aspect==='portrait');expect(portrait.find(c=>c.count===10).height).toBeGreaterThan(portrait.find(c=>c.count===3).height+200);}
});

test('Retro distributes all 23 supplied PNG sprites with crisp pixels in every card shape',async({page})=>{
 await setup(page);let legacyRequests=0;await page.route('**/mood-overlays/retro-v3.webp',route=>{legacyRequests++;return route.abort();});
 const cards=await page.evaluate(async({words})=>{
  const r='/src/lib/mood/renderMoodCard.ts',a='/src/lib/appearance.ts';const {renderMoodCard}=await import(r),appearance=await import(a);appearance.chooseTheme('retro');
  const results:any[]=[];
  for(const count of [1,3,10])for(const aspect of (count>2?['portrait','landscape']:['portrait'])){
   const sprites:any[]=[],prototype=CanvasRenderingContext2D.prototype,original=prototype.drawImage;
   prototype.drawImage=function(...args:any[]){const image=args[0] as HTMLImageElement;if(image.dataset?.moodSprite)sprites.push({file:image.dataset.moodSprite,x:args[1],y:args[2],width:args[3],height:args[4],nativeWidth:image.naturalWidth,nativeHeight:image.naturalHeight,smoothing:this.imageSmoothingEnabled});return original.apply(this,args as any);};
   try{const card=await renderMoodCard({lines:words.slice(0,count),title:'A softer tune',artist:'The Evening Hours',aspect,appearance:JSON.parse(localStorage.getItem('sonora:appearance:v1')!)});results.push({count,aspect,width:card.width,height:card.height,sprites});}finally{prototype.drawImage=original;}
  }
  return results;
 },{words});
 expect(legacyRequests).toBe(0);
 for(const card of cards){
  const cabinet=card.sprites.find((s:any)=>s.file.startsWith('01_')),platform=card.sprites.find((s:any)=>s.file.startsWith('22_'));expect(Math.abs((cabinet.x+cabinet.width/2)-(platform.x+platform.width/2))).toBeLessThan(8);expect(cabinet.y+cabinet.height-platform.y).toBeGreaterThan(8);expect(cabinet.y+cabinet.height-platform.y).toBeLessThan(12);expect(card.sprites).toHaveLength(23);expect(new Set(card.sprites.map((s:any)=>s.file)).size).toBe(23);
  for(const sprite of card.sprites){expect(sprite.smoothing).toBe(false);expect(sprite.x).toBeGreaterThanOrEqual(18);expect(sprite.y).toBeGreaterThanOrEqual(18);expect(sprite.x+sprite.width).toBeLessThanOrEqual(card.width-18);expect(sprite.y+sprite.height).toBeLessThanOrEqual(card.height-18);expect(Math.abs(sprite.height-sprite.width*sprite.nativeHeight/sprite.nativeWidth)).toBeLessThanOrEqual(.51);}
  const positions=card.sprites.map((s:any)=>({x:(s.x+s.width/2)/card.width,y:(s.y+s.height/2)/card.height}));expect(positions.some((p:any)=>p.y<.2)).toBe(true);expect(positions.some((p:any)=>p.y>.75)).toBe(true);expect(positions.some((p:any)=>p.y>.25&&p.y<.7&&p.x<.2)).toBe(true);expect(positions.some((p:any)=>p.y>.25&&p.y<.7&&p.x>.8)).toBe(true);
 }
});

test('Gotham falls back to the skyline and lamp when the illustration is unavailable',async({page})=>{
 await page.route('**/themes/gotham/*.webp',route=>route.abort());
 await setup(page);const result=await page.evaluate(async()=>{const r='/src/lib/mood/renderMoodCard.ts',a='/src/lib/appearance.ts';const appearance=await import(a);appearance.chooseTheme('gotham');const cards:any[]=[];
 for(const lines of [['Stay here','Hold on','Come home'],['Meet me where the evening turns to blue and the city lights are glowing','Let the quiet avenues remember every little song we used to know','Leave a little light beside the door until the morning comes']]){
 const sprites:any[]=[],p=CanvasRenderingContext2D.prototype,original=p.drawImage;p.drawImage=function(...args:any[]){const image=args[0] as HTMLImageElement;if(image.dataset?.moodSprite)sprites.push({file:image.dataset.moodSprite,x:args[1],y:args[2],w:args[3],h:args[4]});return original.apply(this,args as any);};try{const card=await(await import(r)).renderMoodCard({lines,title:'A softer tune',artist:'The Evening Hours',aspect:'landscape',appearance:JSON.parse(localStorage.getItem('sonora:appearance:v1')!)});cards.push({width:card.width,height:card.height,sprites});}finally{p.drawImage=original;}}
 return cards;});expect(result[0].width).toBeLessThan(result[1].width);
 for(const card of result){expect(card.sprites).toHaveLength(10);expect(new Set(card.sprites.map((s:any)=>s.file)).size).toBe(10);for(const s of card.sprites){expect(s.x).toBeGreaterThanOrEqual(18);expect(s.y).toBeGreaterThanOrEqual(18);expect(s.x+s.w).toBeLessThanOrEqual(card.width-18);expect(s.y+s.h).toBeLessThanOrEqual(card.height-18);}expect(card.sprites.some((s:any)=>/^(10|11|12|13|14|15|16)_/.test(s.file))).toBe(false);for(const prefix of ['01_','02_','03_']){const sprite=card.sprites.find((s:any)=>s.file.startsWith(prefix));expect(Math.abs(sprite.y+sprite.h-(card.height-76))).toBeLessThanOrEqual(1);}expect(card.sprites.findIndex((s:any)=>s.file.startsWith('03_'))).toBeLessThan(card.sprites.findIndex((s:any)=>s.file.startsWith('01_')));}
});

test('lyrics reaches every viewport edge in every theme',async({page})=>{
  await setup(page);
  const lyrics=page.getByRole('dialog',{name:'Lyrics',exact:true});
  await expect(lyrics).toBeVisible();
  for(const theme of ['classic','spotify','aero','notebook','retro','gotham','pink','comics']){
    await page.evaluate(async theme=>{
      const appearancePath='/src/lib/appearance.ts';
      (await import(appearancePath)).chooseTheme(theme);
    },theme);
    for(const [width,height] of [[390,844],[1280,720]]){
      await page.setViewportSize({width,height});
      await expect.poll(async()=>{
        const bounds=await lyrics.boundingBox();
        return bounds&&[bounds.x,bounds.y,bounds.width,bounds.height].map(Math.round);
      },{message:theme}).toEqual([0,0,width,height]);
      await expect(lyrics).toHaveCSS('border-top-width','0px');
      await expect(lyrics.getByRole('button',{name:'Close lyrics'})).toBeInViewport();
    }
  }
});
