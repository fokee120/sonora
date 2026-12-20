import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import aiChat from '../src/server/aiChat.js';

test('the Studio relays selection metadata to an owner’s local model and rejects other callers', async t => {
  const owner = process.env.SONORA_THEME_OWNER_UID;
  process.env.SONORA_THEME_OWNER_UID = 'fixture-owner';
  const server = express().use(express.json()).use((req, res, next) => {
    res.locals.account = { access:'approved', uid:req.get('x-test-uid') };
    next();
  }).use(aiChat).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    if (owner === undefined) delete process.env.SONORA_THEME_OWNER_UID;
    else process.env.SONORA_THEME_OWNER_UID = owner;
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const endpoint = `http://127.0.0.1:${address.port}`;
  const localFetch = globalThis.fetch;
  const context = JSON.stringify({request:'Open Settings',selection:{selector:'#nav-search',canBindAction:true}});
  const edit = {motion:'Pulse',action:'settings'};
  const upstream = t.mock.method(globalThis, 'fetch', async (url: string, request: RequestInit) => {
    assert.ok(['http://127.0.0.1:11434/api/chat','http://127.0.0.1:1234/v1/chat/completions'].includes(url));
    assert.equal(request.redirect,'error');
    const body = JSON.parse(String(request.body));
    assert.equal(body.messages[1].content,context);
    assert.equal(body.model,'fixture:latest');
    if (url.endsWith('/chat/completions')) {
      assert.equal(body.stream,false);
      return Response.json({choices:[{message:{content:JSON.stringify(edit)}}]});
    }
    assert.equal(body.format,'json');
    return Response.json({message:{content:JSON.stringify(edit)}});
  });
  const send = (uid:string, origin=endpoint, modelEndpoint?:string) => localFetch(endpoint+'/api/ai/studio',{
    method:'POST', headers:{'Content-Type':'application/json','Origin':origin,'x-test-uid':uid},
    body:JSON.stringify({provider:'local',model:'fixture:latest',context,endpoint:modelEndpoint}),
  });
  assert.equal((await send('visitor')).status,403);
  assert.equal((await send('fixture-owner','https://elsewhere.invalid')).status,403);
  assert.equal((await send('fixture-owner',endpoint,'http://169.254.169.254/v1/chat/completions')).status,400);
  assert.equal(upstream.mock.callCount(),0);
  const response = await send('fixture-owner');
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),edit);
  const compatible = await send('fixture-owner',endpoint,'http://localhost:1234/v1');
  assert.equal(compatible.status,200);
  assert.deepEqual(await compatible.json(),edit);
  assert.equal(upstream.mock.callCount(),2);
});

test('AI chat creates an explicitly named playlist and leaves Nemotron room to return curated actions', async t => {
  const server = express().use(express.json()).use(aiChat).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const localFetch = globalThis.fetch;
  const requests: Record<string, any>[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, request: RequestInit) => {
    assert.equal(url, 'https://integrate.api.nvidia.com/v1/chat/completions');
    const body = JSON.parse(String(request.body));
    requests.push(body);
    if (body.chat_template_kwargs?.enable_thinking !== false || body.max_tokens <= 2200) {
      return Response.json({ choices: [{ finish_reason: 'length', message: { content: null, reasoning_content: 'thinking' } }] });
    }
    return Response.json({ choices: [{ finish_reason: 'stop', message: {
      content: [{ type: 'text', text: JSON.stringify({ message: 'I’ll create your mix.', actions: [
        { type: 'create_playlist', title: 'Evening Jazz', songs: [{ title: 'Blue in Green', artist: 'Miles Davis' }] },
      ] }) }],
    } }] });
  });
  const send = (content: string) => localFetch(`http://127.0.0.1:${address.port}/api/ai/chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: 'nvidia', model: 'nvidia/nemotron-3.5-super-vl-120b-a12b', key: 'fixture-key', autoApply: true,
      context: '{}', messages: [{ role: 'user', content }],
    }),
  });
  const named = await send('Create a playlist called “Road Trip”');
  assert.equal(named.status, 200);
  assert.deepEqual((await named.json()).actions, [{ type: 'create_playlist', title: 'Road Trip', songs: [] }]);
  assert.equal(requests.length, 0);

  const curated = await send('Create a playlist called Evening Jazz with songs like Blue in Green');
  assert.equal(curated.status, 200);
  const result = await curated.json();
  assert.equal(result.actions[0].type, 'create_playlist');
  assert.equal(result.actions[0].title, 'Evening Jazz');
  assert.equal(result.actions[0].songs[0].title, 'Blue in Green');
  assert.deepEqual(requests[0].response_format, { type: 'json_object' });
});
