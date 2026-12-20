import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { requireAccount } from '../src/server/accounts/googleLibrary.js';
import { studioPublishingRouter } from '../src/server/accounts/studioPublishing.js';

test('only the configured approved account can write an origin-checked server theme', async () => {
  const folder = mkdtempSync(path.join(tmpdir(),'sonora-theme-auth-'));
  const accounts = path.join(folder,'accounts.json');
  const published = path.join(folder,'published.json');
  const prior = Object.fromEntries(['SONORA_THEME_OWNER_UID','SONORA_ACCOUNT_FILE','SONORA_PUBLIC_ORIGIN'].map(key=>[key,process.env[key]]));
  process.env.SONORA_THEME_OWNER_UID = 'owner-fixture';
  process.env.SONORA_ACCOUNT_FILE = accounts;
  delete process.env.SONORA_PUBLIC_ORIGIN;
  const session = (token:string) => createHash('sha256').update(token).digest('hex');
  writeFileSync(accounts, JSON.stringify({
    accounts:{ 'owner-fixture':{access:'approved'}, 'other-fixture':{access:'approved'}, 'pending-fixture':{access:'pending'} },
    sessions:{
      [session('owner-token')]:{uid:'owner-fixture',expires:Date.now()+60_000},
      [session('other-token')]:{uid:'other-fixture',expires:Date.now()+60_000},
      [session('pending-token')]:{uid:'pending-fixture',expires:Date.now()+60_000},
    },
  }));
  const server = express().use(requireAccount).use('/api/theme-studio',express.json(),studioPublishingRouter(published)).listen(0,'127.0.0.1');
  await new Promise<void>(resolve=>server.once('listening',resolve));
  try {
    const origin = 'http://127.0.0.1:' + (server.address() as {port:number}).port;
    const theme = { id:'studio-fixture',name:'Shared forest',base:'classic',accent:'#bbeedd',background:'#001122',tokens:{},
      rules:[{selector:'#nav-search',label:'Search',viewport:'all',state:'normal',
        styles:{translate:'12px 18px',width:'140px',order:'1','background-image':'url(https://invalid.test/image.png)'}}] };
    const fetchTheme = (method:string,token?:string,body?:unknown,requestOrigin=origin) => fetch(origin+'/api/theme-studio/published',{
      method,headers:{...(token?{cookie:'sonora_session='+token}:{}),origin:requestOrigin,
        ...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{}),
    });
    assert.equal((await fetchTheme('GET')).status,401);
    assert.equal((await fetchTheme('PUT','pending-token',{theme,revision:null})).status,403);
    assert.equal((await fetchTheme('PUT','other-token',{theme,revision:null})).status,403);
    assert.equal((await fetchTheme('PUT','owner-token',{theme,revision:null},'https://foreign.test')).status,403);
    assert.equal((await fetchTheme('GET','other-token').then(response=>response.json())).canPublish,false);
    assert.equal((await fetchTheme('GET','owner-token').then(response=>response.json())).canPublish,true);
    writeFileSync(published,JSON.stringify({theme:{...theme,id:'retro-fixture',base:'retro'},revision:'legacy'}));
    const result = await fetchTheme('PUT','owner-token',{theme,revision:'legacy'});
    assert.equal(result.status,200);
    const saved = await result.json();
    const listener = await fetchTheme('GET','other-token').then(response=>response.json());
    assert.deepEqual(listener.themes.map((item: {base:string})=>item.base),['retro','classic']);
    assert.equal(listener.themes[1].name,theme.name);
    assert.deepEqual(listener.themes[1].rules[0].styles,{translate:'12px 18px',width:'140px',order:'1'});
    assert.equal((await fetchTheme('DELETE','other-token',{revision:saved.revision})).status,403);
    assert.equal((await fetchTheme('DELETE','owner-token',{revision:null})).status,409);
    assert.equal((await fetchTheme('DELETE','owner-token',{revision:saved.revision,base:'classic'})).status,200);
    assert.deepEqual((await fetchTheme('GET','other-token').then(response=>response.json())).themes.map((item: {base:string})=>item.base),['retro']);
  } finally {
    server.close();
    server.closeAllConnections();
    for(const [key,value] of Object.entries(prior)) {
      if(value===undefined)delete process.env[key];
      else process.env[key]=value;
    }
    for(const file of [accounts,published,published+'.tmp'])rmSync(file,{force:true});
    rmdirSync(folder);
  }
});
