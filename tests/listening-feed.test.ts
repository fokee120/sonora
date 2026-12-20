import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import express from 'express';
import accounts from '../src/server/accounts/googleLibrary.js';

test('listening feed respects sharing and follows, keeps newest plays first, and persists interactions', async () => {
  const dir = await mkdtemp(join(tmpdir(),'sonora-feed-'));
  const file = join(dir,'accounts.json');
  process.env.SONORA_ACCOUNT_FILE = file;
  const now = Date.now();
  const play = (id:string, playedAt:number) => ({trackId:'ytm:'+id,playedAt,track:{id:'ytm:'+id,title:id,lyrics:'private',cloudKey:'private'}});
  const profile = (name:string, historyPublic:boolean, following:string[] = [], history:object = {}) => ({
    social:{name,historyPublic,following,picture:''}, collections:{history},
  });
  const users = {
    viewer:profile('Viewer',false,['ari','bea','private']),
    ari:profile('Ari',true,[],{old:play('old22222222',now-8000),new:play('new11111111',now-4000),repeat:play('new11111111',now-5000),expired:play('exp44444444',now-8*86400000)}),
    bea:profile('Bea',true,[],{first:play('bea11111111',now-2000)}),
    private:profile('Private',false,[],{private:play('pri11111111',now-4000)}),
    stranger:profile('Stranger',true,[],{first:play('str11111111',now-4000)}),
  };
  Object.assign(users.ari,{feedInteractions:{old:{until:now+60000,likes:[],comments:[],stamps:[
    {uid:'viewer',id:'old-first',reaction:'heart',x:.55,y:.45,rotation:-13},
    {uid:'viewer',id:'old-last',reaction:'sparkles',x:.79,y:.48,rotation:13},
  ]}}});
  const sessions = Object.fromEntries(Object.keys(users).map(uid => [createHash('sha256').update(uid).digest('hex'),{uid,expires:now+60000}]));
  await writeFile(file,JSON.stringify({accounts:users,sessions}));
  const app = express();
  app.use('/api/account',accounts);
  const server = app.listen(0,'127.0.0.1');
  await new Promise<void>(resolve => server.once('listening',resolve));
  const base = 'http://127.0.0.1:'+(server.address() as {port:number}).port+'/api/account';
  const get = (path:string, uid='viewer') => fetch(base+path,{headers:{Cookie:'sonora_session='+uid}});
  const post = (path:string, body:object, uid='viewer', origin='http://localhost:3000') => fetch(base+path,{
    method:'POST', headers:{Cookie:'sonora_session='+uid,Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body),
  });
  try {
    const feed = await get('/listening-feed');
    assert.equal(feed.status,200);
    assert.match(feed.headers.get('cache-control')!,/no-store/);
    const {posts} = await feed.json();
    assert.deepEqual(new Set(posts.slice(0,2).map(p=>p.author.id)),new Set(['ari','bea']));
    assert.equal(posts.length,3);
    assert.equal(posts.at(-1).id,'old');
    assert.equal(posts.find(p=>p.id==='new').track.lyrics,undefined);
    const path = '/listening-feed/ari/new';
    assert.equal((await post(path,{liked:true},'stranger')).status,404);
    assert.equal((await post(path,{liked:true},'viewer','https://stranger.example')).status,403);
    assert.equal((await post(path,{liked:true})).status,200);
    assert.equal((await post(path,{liked:true})).status,200);
    const comment = {id:randomUUID(),text:'  Great track  '};
    await post(path,comment);
    await post(path,comment);
    const ownerThread = await (await get(path,'ari')).json();
    assert.equal(ownerThread.likes,1);
    assert.equal(ownerThread.comments.length,1);
    assert.equal(ownerThread.comments[0].text,'Great track');
    const reacted = await (await post(path,{reaction:'fire'})).json();
    assert.equal(reacted.liked,false);
    assert.equal(reacted.reaction,'fire');
    assert.deepEqual(reacted.reactions,{fire:1});
    const repeated = await (await post(path,{reaction:'fire'})).json();
    assert.deepEqual(repeated.reactions,{fire:1});
    const persisted = (await (await get('/listening-feed')).json()).posts.find(p=>p.id==='new');
    assert.equal(persisted.reaction,'fire');
    assert.deepEqual(persisted.reactions,{fire:1});
    assert.equal((await post(path,{reaction:'unknown'})).status,400);
    assert.equal((await post(path,{reaction:'sparkles'},'stranger')).status,404);
    const cleared = await (await post(path,{reaction:null})).json();
    assert.equal(cleared.reaction,null);
    assert.deepEqual(cleared.reactions,{});
    const stamp = {id:randomUUID(),reaction:'fire'};
    const stamped = await (await post(path,{stamp})).json();
    assert.equal(stamped.stamps.length,1);
    assert.equal(stamped.stamps[0].author.name,'Viewer');
    assert.equal(stamped.stamps[0].mine,true);
    const atEdge = ({x,y}:{x:number;y:number}) =>
      ([0,1].includes(x) && y >= .12 && y <= .88) || ([0,1].includes(y) && x >= .12 && x <= .88);
    assert.ok(atEdge(stamped.stamps[0]));
    const retried = await (await post(path,{stamp})).json();
    assert.deepEqual(retried.stamps,stamped.stamps);
    const same = await (await post(path,{stamp:{...stamp,id:randomUUID()}})).json();
    assert.deepEqual(same.stamps,stamped.stamps,'an explicit request for the same reaction leaves it where it was');
    const second = await (await post(path,{stamp:{id:randomUUID(),reaction:'dance'}})).json();
    assert.equal(second.stamps.length,1);
    assert.equal(second.stamps[0].reaction,'dance');
    assert.ok(atEdge(second.stamps[0]));
    assert.notDeepEqual([second.stamps[0].x,second.stamps[0].y],[stamped.stamps[0].x,stamped.stamps[0].y]);
    const owner = await (await get(path,'ari')).json();
    assert.deepEqual(owner.stamps,second.stamps.map(reaction=>({...reaction,mine:false})));
    const beforeClear = await (await get('/listening-feed/ari/old')).json();
    assert.equal(beforeClear.stamps.length,1);
    assert.equal(beforeClear.stamps[0].id,'old-last');
    assert.equal(beforeClear.stamps[0].x,1);
    const removed = await (await post(path,{stamp:{id:randomUUID(),reaction:null}})).json();
    assert.deepEqual(removed.stamps,[]);
    assert.equal(removed.reaction,null);
    assert.deepEqual((await (await get(path)).json()).stamps,[]);

    const ownFeed = await (await get('/listening-feed','ari')).json();
    assert.equal(ownFeed.ownPosts[0].id,'new');
    assert.equal((await get('/listening-feed/private/private')).status,404);
    await post('/profile',{name:'Ari',picture:'',historyPublic:false,recapPublic:true,publicPlaylists:[]},'ari');
    assert.equal((await get(path)).status,404);
    assert.deepEqual((await (await get('/listening-feed')).json()).posts.map(p=>p.author.id),['bea']);
  } finally {
    await new Promise<void>(resolve => server.close(()=>resolve()));
    delete process.env.SONORA_ACCOUNT_FILE;
    await rm(dir,{recursive:true,force:true});
  }
});
