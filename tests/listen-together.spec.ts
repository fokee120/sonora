import {test, expect} from '@playwright/test';
import express from 'express';
import {once} from 'node:events';
import {listenTogetherRouter} from '../src/server/accounts/listenTogether.js';

test('keeps one room through buffering, pause, seeks, disconnect, skip and leadership transfer', async ({browser}) => {
  test.setTimeout(85_000);
  const app = express();
  app.use((req, res, next) => {
    const name = req.get('x-fixture-listener') || '';
    res.locals.account = {uid: name, name, access: 'approved'};
    next();
  });
  app.use('/api/listen-together', listenTogetherRouter);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing test address');
  const origin = 'http://127.0.0.1:4173';
  const audio = Buffer.alloc(44 + 30 * 8000, 128);
  audio.write('RIFF'); audio.writeUInt32LE(audio.length - 8, 4); audio.write('WAVEfmt ', 8);
  audio.writeUInt32LE(16, 16); audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(8000, 24); audio.writeUInt32LE(8000, 28); audio.writeUInt16LE(1, 32);
  audio.writeUInt16LE(8, 34); audio.write('data', 36); audio.writeUInt32LE(audio.length - 44, 40);
  let unblockGuest!: () => void;
  const guestBuffer = new Promise<void>(resolve => {unblockGuest = resolve;});
  const contexts = [];
  const streamRequests = {Alex: 0, Sam: 0};
  const roomIds = new Set<string>();
  let failGuestPollUntil = 0;
  let droppedPrepare = false;
  try {
    const pages = [];
    for (const name of ['Alex', 'Sam'] as const) {
      const context = await browser.newContext({serviceWorkers:'block', viewport:{width:402,height:874}});
      contexts.push(context);
      const page = await context.newPage();
      pages.push(page);
      await page.route('**/api/**', async route => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/api/listen-together') {
          const body = route.request().postDataJSON();
          if (name === 'Sam' && body.action === 'poll' && Date.now() < failGuestPollUntil) return route.abort('connectionfailed');
          if (name === 'Alex' && body.action === 'prepare' && body.position > 10 && !droppedPrepare) {
            droppedPrepare = true;
            return route.abort('connectionfailed');
          }
          const response = await fetch('http://127.0.0.1:' + address.port + path, {
            method:'POST', headers:{'Content-Type':'application/json', Origin:origin, 'x-fixture-listener':name},
            body: route.request().postData(),
          });
          const payload = await response.json();
          if (payload.room) roomIds.add(payload.room.id);
          return route.fulfill({status:response.status, json:payload});
        }
        if (path.startsWith('/api/ytmusic/stream/')) {
          streamRequests[name]++;
          if (name === 'Sam') await guestBuffer;
          const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range || '');
          if (!range) return route.fulfill({contentType:'audio/wav', headers:{'Accept-Ranges':'bytes'}, body:audio});
          const start = Number(range[1]);
          const end = range[2] ? Math.min(Number(range[2]), audio.length - 1) : audio.length - 1;
          return route.fulfill({status:206, contentType:'audio/wav', body:audio.subarray(start,end+1),
            headers:{'Accept-Ranges':'bytes', 'Content-Range': 'bytes ' + start + '-' + end + '/' + audio.length}});
        }
        return route.fulfill({json:path === '/api/account/session' ? {
          profile:{uid:name, displayName:name}, expiresAt:Date.now()+86400000,
        } : {status:'ok', enabled:false, unchanged:true, tracks:[], songs:[], albums:[], artists:[]}});
      });
      await page.goto(origin);
    }
    const [leader, guest] = pages;
    await leader.getByRole('button', {name:'Listen Together', exact:true}).click();
    const panel = leader.getByRole('dialog', {name:'Listen Together'});
    await expect(panel.getByText('Sam', {exact:true})).toBeVisible({timeout:15000});
    await panel.getByRole('button', {name:'Invite', exact:true}).click();
    await guest.getByRole('button', {name:/Listen Together, 1 pending/}).click({timeout:15000});
    const guestPanel = guest.getByRole('dialog', {name:'Listen Together'});
    await guestPanel.getByRole('button', {name:'Join', exact:true}).click();
    await leader.evaluate(async () => {
      const file = '/src/hooks/usePlayer.ts';
      const {playTrack} = await import(file);
      void playTrack({id:'ytm:fixture1234', title:'Together fixture', artist:'Test', album:'',
        source:'ytmusic', cloudKey:'ytmusic://fixture1234', duration:30});
    });
    await expect(panel.getByRole('status')).toContainText('1 of 2 ready', {timeout:12000});
    const position = (page: typeof leader) => page.evaluate(async () => {
      const file = '/src/lib/audio/PlayerEngine.ts';
      return (await import(file)).playerEngine.getState().currentTime as number;
    });
    expect(await position(leader)).toBeLessThan(.1);
    unblockGuest();
    await expect.poll(() => position(guest), {timeout:12000}).toBeGreaterThan(.4);
    expect(Math.abs(await position(leader) - await position(guest))).toBeLessThan(.55);
    const transport = (page: typeof leader, command: 'pause' | 'play' | 'seek' | 'next', seconds?: number) =>
      page.evaluate(async ({command, seconds}) => {
        const file = '/src/lib/audio/PlayerEngine.ts';
        const {playerEngine} = await import(file);
        if (command === 'seek') playerEngine.seek(seconds);
        else void playerEngine[command]();
      }, {command, seconds});
    const initialStreams = {...streamRequests};
    await transport(leader, 'pause');
    await expect(guestPanel.getByRole('status')).toContainText('Playback paused');
    await transport(leader, 'seek', 4);
    await expect.poll(() => position(guest)).toBeCloseTo(4, 1);
    await transport(leader, 'play');
    await expect.poll(() => position(guest), {timeout:10000}).toBeGreaterThan(4.4);
    await transport(leader, 'seek', 13);
    await expect.poll(() => position(guest), {timeout:12000}).toBeGreaterThan(13.25);
    expect(droppedPrepare).toBe(true);
    await transport(leader, 'seek', 3);
    await expect.poll(() => position(guest), {timeout:9000}).toBeLessThan(6);
    expect(streamRequests).toEqual(initialStreams);
    failGuestPollUntil = Date.now() + 6800;
    await expect.poll(() => position(leader), {timeout:10000}).toBeGreaterThan(10);
    await expect(guestPanel.getByText('Following Alex')).toBeVisible();
    await expect.poll(() => position(guest), {timeout:14000}).toBeGreaterThan(10);
    await leader.evaluate(async () => {
      const file = '/src/lib/audio/PlayerEngine.ts';
      const {playerEngine} = await import(file);
      playerEngine.playNext({id:'ytm:fixture5678', title:'Next fixture', artist:'Test', album:'',
        source:'ytmusic', cloudKey:'ytmusic://fixture5678', duration:30});
      playerEngine.next();
    });
    await expect(guestPanel.getByRole('status')).toContainText('Next fixture');
    await expect.poll(() => position(guest), {timeout:10000}).toBeGreaterThan(.3);
    expect(roomIds.size).toBe(1);
    await panel.getByRole('button', {name:'Make leader'}).click();
    await expect(guestPanel.getByText('You lead playback')).toBeVisible();
    await expect(panel.getByText('Following Sam')).toBeVisible();
    await leader.evaluate(async () => {
      const file = '/src/lib/audio/PlayerEngine.ts';
      (await import(file)).playerEngine.pause();
    });
    await expect.poll(() => position(leader)).toBeGreaterThan(1.2);
    await guest.evaluate(async () => {
      const file = '/src/lib/audio/PlayerEngine.ts';
      (await import(file)).playerEngine.pause();
    });
    await expect(panel.getByRole('status')).toContainText('Playback paused');
  } finally {
    unblockGuest();
    await Promise.all(contexts.map(context => context.close()));
    server.close();
  }
});
