import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs,{mkdtempSync,rmSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import path from 'node:path';import express from 'express';
import {OAuth2Client} from 'google-auth-library';
import {VisitorAccess} from '../src/server/admin/VisitorAccess.js';
import router,{requireAccount} from '../src/server/accounts/googleLibrary.js';
test('Google auth verifies nonce, isolates accounts and merges concurrent playlist changes',async()=>{
 const temp=mkdtempSync(path.join(tmpdir(),'sonora-account-test-'));process.env.SONORA_ACCOUNT_FILE=path.join(temp,'accounts.json');process.env.GOOGLE_CLIENT_ID='fixture.apps.googleusercontent.com';const original=OAuth2Client.prototype.verifyIdToken;let payload:any;
 writeFileSync(process.env.SONORA_ACCOUNT_FILE,JSON.stringify({accounts:{legacy:{profile:{uid:'legacy'},revision:0,batches:[],collections:{}}},sessions:{}}));
 const admin=new VisitorAccess(temp);
 (OAuth2Client.prototype as any).verifyIdToken=async()=>({getPayload:()=>payload});const app=express();app.use('/admin',admin.adminRouter());app.use(requireAccount);app.use(admin.middleware);app.use('/api/account',router);app.get('/api/ytmusic/stream/check',(_req,res)=>res.send('audio'));const server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));const url='http://127.0.0.1:'+(server.address() as any).port+'/api/account';
 const owners=new Map<string,string>();
 const request=(route:string,body:any,cookie='')=>fetch(url+route,{method:'POST',headers:{Origin:'http://localhost:3000','Content-Type':'application/json',Cookie:cookie},body:JSON.stringify({...body,accountUid:owners.get(cookie)})});
 async function login(uid:string){const session=await fetch(url+'/session');const {nonce}=await session.json();payload={sub:uid,email_verified:true,nonce,email:uid+'@example.com'};const response=await request('/google',{credential:'fixture'},'sonora_nonce='+nonce);assert.equal(response.status,200);const cookie=response.headers.get('set-cookie')!.match(/sonora_session=([^;]+)/)![0];owners.set(cookie,uid);return {cookie,access:(await response.json()).access};}
 try{
  assert.equal((await request('/library',{batch:'unauthorized',changes:[]})).status,401);payload={sub:'x',email_verified:true};assert.equal((await request('/google',{credential:'fixture'})).status,401);
  const adminURL=url.replace('/api/account','/admin');
  const changeAccess=(uid:string,access:string,origin?:string)=>fetch(adminURL+'/account-access',{
   method:'POST',headers:{'X-Sonora-Admin':admin.token,'Content-Type':'application/json',...(origin&&{Origin:origin})},body:JSON.stringify({uid,access}),
  });
  const stream=(cookie:string,base=url.replace('/api/account',''))=>fetch(base+'/api/ytmusic/stream/check',{headers:{Cookie:cookie}});
  const getSession=(cookie:string)=>fetch(url+'/session',{headers:{Cookie:cookie}}).then(res=>res.json());
  const old=await login('legacy');assert.equal(old.access,'approved');assert.equal((await stream(old.cookie)).status,200);
  const pending=await login('account-a');const a=pending.cookie;assert.equal(pending.access,'pending');
  const originalRead=fs.readFileSync;let repeatedSessionReads=0;(fs as any).readFileSync=function(file:any,...args:any[]){if(path.resolve(String(file))===path.resolve(process.env.SONORA_ACCOUNT_FILE!))repeatedSessionReads++;return originalRead.call(this,file,...args);};
  try{assert.equal((await getSession(a)).access,'pending');assert.equal((await getSession(a)).access,'pending');assert.equal(repeatedSessionReads,0,'unchanged session polling should reuse the existing account identity cache');}finally{(fs as any).readFileSync=originalRead;}
  assert.equal((await login('account-a')).access,'pending');
  assert.equal((await getSession(a)).access,'pending');
  for(const endpoint of ['/api/ytmusic/stream/check','/API/YTMUSIC/STREAM/CHECK/']){
   const denied=await fetch(url.replace('/api/account','')+endpoint,{headers:{Cookie:a}});
   assert.equal(denied.status,403);assert.equal((await denied.json()).error,'approval_required');
  }
  assert.equal((await request('/library',{batch:'waitlist',changes:[]},a)).status,403);
  assert.equal((await fetch(url+'/profile/account-a',{headers:{Cookie:old.cookie}})).status,404);
  assert.equal((await fetch(adminURL+'/users')).status,403);
  assert.equal((await changeAccess('account-a','approved','https://other.example')).status,403);
  const listed=(await(await fetch(adminURL+'/users',{headers:{'X-Sonora-Admin':admin.token}})).json()).accounts;
  assert.ok(listed.some((account:any)=>account.uid==='account-a'&&account.access==='pending'&&account.email==='account-a@example.com'&&account.requestedAt>0));
  assert.equal((await changeAccess('account-a','approved')).status,200);
  assert.equal((await getSession(a)).access,'approved');assert.equal((await stream(a)).status,200);
  assert.equal((await changeAccess('account-a','pending')).status,200);assert.equal((await stream(a)).status,403);
  assert.equal((await changeAccess('account-a','blocked')).status,200);assert.equal((await getSession(a)).access,'blocked');
  assert.equal((await login('account-a')).access,'blocked');
  assert.equal((await changeAccess('account-a','approved')).status,200);assert.equal((await stream(a)).status,200);
  const b=(await login('account-b')).cookie;assert.equal((await changeAccess('account-b','approved')).status,200);
  const value={id:'p',title:'One',trackIds:['a','b']};const initial=await request('/library',{batch:'one',changes:[{collection:'playlists',id:'p',value}]},a);assert.equal(initial.status,200);
  let other=await(await request('/library',{batch:'empty',changes:[]},b)).json();assert.deepEqual(other.collections,{});
  await request('/library',{batch:'second-device',changes:[{collection:'playlists',id:'p',base:value,value:{...value,trackIds:['a','b','c']}}]},a);
  const merged=await(await request('/library',{batch:'first-device',changes:[{collection:'playlists',id:'p',base:value,value:{...value,trackIds:['b','d']}}]},a)).json();assert.deepEqual(merged.collections.playlists.p.trackIds,['b','c','d']);
  const retry=await(await request('/library',{batch:'first-device',changes:[{collection:'playlists',id:'p',value:null}]},a)).json();assert.ok(retry.collections.playlists.p);
  const renamed=await(await request('/library',{batch:'stale-rename',changes:[{collection:'playlists',id:'p',base:value,value:{...value,title:'Renamed',trackIds:['a','b','e']}}]},a)).json();
  assert.equal(renamed.collections.playlists.p.title,'Renamed');
  assert.deepEqual(renamed.collections.playlists.p.trackIds,['b','c','d','e']);
  const poisoned=await request('/library',{batch:'bad',changes:[{collection:'playlists',id:'__proto__',value:{}}]},a);assert.equal(poisoned.status,400);
  const get=(route:string,cookie:string)=>fetch(url+route,{headers:{Cookie:cookie}});
  const privateView=await(await get('/profile/account-a',b)).json();assert.deepEqual(privateView.playlists,[]);assert.equal(privateView.history,null);assert.equal(privateView.recap,null);assert.equal(privateView.email,undefined);
  assert.equal((await request('/profile',{name:'Alice',picture:'',recapPublic:true,historyPublic:false,publicPlaylists:['p']},a)).status,200);
  const publicView=await(await get('/profile/account-a',b)).json();assert.equal(publicView.name,'Alice');assert.equal(publicView.playlists.length,1);assert.ok(Array.isArray(publicView.recap));assert.equal(publicView.history,null);
  assert.equal((await request('/follow/account-a',{follow:true},b)).status,200);const connections=await(await get('/connections/account-a',a)).json();assert.equal(connections.followers[0].id,'account-b');
  assert.equal((await get('/people','')).status,401);assert.equal((await request('/profile',{name:'X',picture:'',recapPublic:false,historyPublic:false,publicPlaylists:['missing']},a)).status,400);
  const publicSongs = ['b', 'c', 'd', 'e'].map(id => ({ collection: 'tracks', id, value: { id, title: id, artist: 'Alice', duration: 1 } }));
  await request('/library', { batch: 'owner-published-songs', changes: [
    ...publicSongs,
    { collection: 'playlists', id: 'p', base: renamed.collections.playlists.p, value: {
      ...renamed.collections.playlists.p, playback: { sort: 'custom' }, customOrder: ['e', 'd', 'c', 'b'],
    } },
  ] }, a);
  const original = await (await get('/profile/account-a?playlist=p', b)).json();
  assert.deepEqual(original.playlists[0].tracks.map((track: { id: string }) => track.id), ['e', 'd', 'c', 'b']);

  const followed = { ...value, id: 'followed', savedFrom: { profileId: 'account-a', playlistId: 'p', ownerName: 'Alice', snapshotAt: 1 } };
  assert.equal((await request('/library', { batch: 'followed-first', changes: [{ collection: 'playlists', id: followed.id, value: followed }] }, b)).status, 200);
  assert.equal((await request('/profile', { name: 'Bob', picture: '', recapPublic: false, historyPublic: false, publicPlaylists: [followed.id] }, b)).status, 400);
  assert.equal((await get('/profile/account-b?playlist=followed', a)).status, 404);
  const refreshed = { ...followed, title: 'Owner update', trackIds: ['b', 'c'], savedFrom: { ...followed.savedFrom, snapshotAt: 2 } };
  await request('/library', { batch: 'followed-owner-update', changes: [{ collection: 'playlists', id: followed.id, base: followed, value: refreshed }] }, b);
  const later = await (await request('/library', { batch: 'followed-stale-pin', changes: [{
    collection: 'playlists', id: followed.id, base: followed, value: { ...followed, trackIds: ['a', 'd'], pinnedAt: 10 },
  }] }, b)).json();
  assert.deepEqual(later.collections.playlists.followed.trackIds, ['b', 'c']);
  assert.equal(later.collections.playlists.followed.title, 'Owner update');
  assert.equal(later.collections.playlists.followed.pinnedAt, 10);

  const listening=await(await get('/listening/account-a',b)).json();assert.ok(Array.isArray(listening.recap));assert.equal(listening.history,null);
  const oldPlay={id:'old-play',trackId:'a',playedAt:Date.parse('2026-10-20T10:34:56Z'),track:{id:'a',title:'Frozen song',artist:'A'}};
  await request('/library',{batch:'weekly-history',changes:[{collection:'history',id:'old-play',value:oldPlay}]},a);
  const weeks=await(await get('/weekly/account-a?offset=180',b)).json();assert.ok(weeks.length);assert.equal(weeks[0].entries.length,1);assert.notEqual(weeks[0].entries[0].playedAt,oldPlay.playedAt);assert.notEqual(weeks[0].entries[0].id,oldPlay.id);
  await request('/library',{batch:'late-weekly-history',changes:[{collection:'history',id:'late',value:{...oldPlay,id:'late'}}]},a);
  const frozen=await(await get('/weekly/account-a?offset=180',a)).json();assert.equal(frozen[0].entries.length,1);
  assert.equal((await get('/weekly/account-b',a)).status,403);
  await request('/logout',{},a);assert.equal((await request('/library',{batch:'after-logout',changes:[]},a)).status,401);
 }finally{admin.close();OAuth2Client.prototype.verifyIdToken=original;server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));delete process.env.SONORA_ACCOUNT_FILE;rmSync(temp,{recursive:true,force:true});}
});
