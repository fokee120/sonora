import { test, expect, type Page } from '@playwright/test';

test.use({ serviceWorkers: 'block', viewport: { width: 402, height: 874 } });

async function mockAccount(page: Page) {
  const fixture = { reachable: true, signedIn: true, libraryRequests: 0, access: 'approved', googleEnabled: false };
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (!fixture.reachable) return route.fulfill({ status: 503 });
    if (path === '/api/account/session') {
      return route.fulfill({ json: {
        profile: fixture.signedIn ? { uid: 'session-fixture' } : null,
        expiresAt: fixture.signedIn ? Date.now() + 86_400_000 : 0,
        access: fixture.signedIn ? fixture.access : null,
        ...(fixture.googleEnabled && { clientId: 'fixture', nonce: 'fixture-nonce' }),
      } });
    }
    if (path === '/api/account/logout') {
      fixture.signedIn = false;
      return route.fulfill({ status: 204 });
    }
    if (path === '/api/account/google' && fixture.googleEnabled) {
      fixture.signedIn = true;
      return route.fulfill({ json: { profile: { uid: 'session-fixture' }, expiresAt: Date.now() + 86_400_000, access: fixture.access } });
    }
    if (path === '/api/account/library') {
      if (fixture.access !== 'approved') return route.fulfill({ status: 403, json: { error: fixture.access === 'blocked' ? 'access_blocked' : 'approval_required' } });
      fixture.libraryRequests++;
      return route.fulfill({ json: { revision: 1, collections: {
        playlists: { sessionMix: { id: 'sessionMix', title: 'Session mix', trackIds: [], createdAt: 1, updatedAt: 1 } },
      } } });
    }
    return route.fulfill({ json: { status: 'ok', tracks: [], artists: [], albums: [], songs: [] } });
  });
  return fixture;
}

test('a reachable server syncs the signed-in library when the device flag is stale', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'onLine', { value: false }));
  await mockAccount(page);
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Library' }).click();
  await expect(page.getByRole('button', { name: /^Session mix Playlist/ })).toBeVisible();
});

test('offline reopen honors the verified session deadline and recovers after recheck', async ({ page }) => {
  const fixture = await mockAccount(page);
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  await expect.poll(() => fixture.libraryRequests).toBeGreaterThan(0);

  fixture.reachable = false;
  await page.reload();
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();

  await page.evaluate(async () => {
    const path = '/src/lib/db.ts';
    const { dbService } = await import(path);
    await dbService.setSetting('cloud:verified-until', Date.now() - 1);
  });
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Waiting for Sonora' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toHaveCount(0);

  fixture.reachable = true;
  await page.getByRole('button', { name: 'Check connection again' }).click();
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();

  fixture.signedIn = false;
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Welcome to Sonora' })).toBeVisible();
  fixture.reachable = false;
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Waiting for Sonora' })).toBeVisible();
});

test('keeps concurrent playlist edits when a library sync response arrives', async ({ page }) => {
  await mockAccount(page);
  const playlist = { id: 'sessionMix', title: 'Session mix', trackIds: ['a', 'b'], createdAt: 1, updatedAt: 1 };
  let releaseResponse!: () => void;
  const responseGate = new Promise<void>(resolve => { releaseResponse = resolve; });
  let syncStarted!: () => void;
  const pendingResponse = new Promise<void>(resolve => { syncStarted = resolve; });
  let respondWithChanges = false;
  await page.route('**/api/account/library', async route => {
    const { revision } = route.request().postDataJSON();
    if (respondWithChanges) {
      respondWithChanges = false;
      syncStarted();
      await responseGate;
      return route.fulfill({ json: { revision: 2, collections: { playlists: {
        sessionMix: { ...playlist, title: 'Remote rename', trackIds: ['b', 'c'] },
      } } } });
    }
    if (revision >= 1) return route.fulfill({ json: { unchanged: true, revision } });
    return route.fulfill({ json: { revision: 1, collections: { playlists: { sessionMix: playlist } } } });
  });

  await page.goto('/');
  const dbModule = '/src/lib/db.ts';
  const cloudModule = '/src/lib/cloudAccount.ts';
  const readPlaylist = () => page.evaluate(async path => (await import(path)).dbService.getPlaylist('sessionMix'), dbModule);
  await expect.poll(readPlaylist).toMatchObject(playlist);
  respondWithChanges = true;
  const sync = page.evaluate(async path => (await import(path)).syncCloudLibrary(), cloudModule);
  try {
    await pendingResponse;
    await page.evaluate(async path => {
      const { dbService } = await import(path);
      await dbService.mutatePlaylist('sessionMix', current => ({
        ...current,
        description: 'Local notes',
        trackIds: [...current.trackIds, 'd'],
      }));
    }, dbModule);
  } finally {
    releaseResponse();
  }
  await sync;
  expect(await readPlaylist()).toMatchObject({
    title: 'Remote rename', description: 'Local notes', trackIds: ['b', 'c', 'd'],
  });
});
test('adopting an account with its sync baseline but no local backup does not delete the server library', async ({ page }) => {
  const fixture = await mockAccount(page);
  fixture.signedIn = false;
  const playlist = { id: 'protectedMix', title: 'Protected mix', trackIds: [], createdAt: 1, updatedAt: 1 };
  let deleted = false;
  let synced = false;
  await page.route('**/api/account/library', route => {
    const request = route.request().postDataJSON();
    deleted ||= request.changes.some((change: { collection: string; id: string; value: unknown }) =>
      change.collection === 'playlists' && change.id === playlist.id && change.value === null);
    synced = true;
    return route.fulfill({ json: { revision: 2, collections: {
      playlists: deleted ? {} : { [playlist.id]: playlist },
    } } });
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Welcome to Sonora' })).toBeVisible();
  await page.evaluate(async playlist => {
    const path = '/src/lib/db.ts';
    const { dbService } = await import(path);
    await dbService.setSetting('cloud:baseline:session-fixture', { playlists: { [playlist.id]: playlist } });
    await dbService.setSetting('cloud:revision:session-fixture', 1);
  }, playlist);

  fixture.signedIn = true;
  await page.reload();
  await expect.poll(() => synced).toBe(true);
  expect(deleted).toBe(false);
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Library' }).click();
  await expect(page.getByRole('button', { name: /^Protected mix Playlist/ })).toBeVisible();
});

test('Google sign-in waits for approval and later revocation locks the library', async ({ page }) => {
  const fixture = await mockAccount(page);
  fixture.signedIn = false;
  fixture.googleEnabled = true;
  fixture.access = 'pending';
  await page.route('https://accounts.google.com/gsi/client', route => route.fulfill({
    contentType: 'text/javascript',
    body: 'window.google={accounts:{id:{initialize(config){this.config=config},renderButton(host){' +
      'const button=document.createElement("button");button.textContent="Google test sign-in";' +
      'button.onclick=()=>this.config.callback({credential:"fixture"});host.append(button);}}}}',
  }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Google test sign-in' }).click();
  const waitlist = page.getByRole('heading', { name: 'You’re on the waitlist' });
  const navigation = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(waitlist).toBeVisible();
  await expect(navigation).toHaveCount(0);
  expect(fixture.libraryRequests).toBe(0);
  await page.reload();
  await expect(waitlist).toBeVisible();

  fixture.access = 'approved';
  await page.getByRole('button', { name: 'Check status' }).click();
  await expect(navigation).toBeVisible();
  await navigation.getByRole('button', { name: 'Library' }).click();
  await expect(page.getByRole('button', { name: /^Session mix Playlist/ })).toBeVisible();

  fixture.access = 'blocked';
  await page.evaluate(async () => {
    const modulePath = '/src/lib/cloudAccount.ts';
    await (await import(modulePath)).syncCloudLibrary();
  });
  await expect(page.getByRole('heading', { name: 'Access blocked' })).toBeVisible();
  await expect(navigation).toHaveCount(0);
  await expect.poll(() => page.evaluate(async () => {
    const modulePath = '/src/lib/db.ts';
    const { dbService } = await import(modulePath);
    return {
      verifiedUntil: await dbService.getSetting('cloud:verified-until', -1),
      playlist: (await dbService.getPlaylist('sessionMix'))?.title,
    };
  })).toEqual({ verifiedUntil: 0, playlist: 'Session mix' });
  await Promise.all([
    page.waitForEvent('framenavigated', { predicate: frame => frame === page.mainFrame() }),
    page.getByRole('button', { name: 'Sign out', exact: true }).click(),
  ]);
  await expect(page.getByRole('heading', { name: 'Welcome to Sonora' })).toBeVisible();
  expect(await page.evaluate(async () => {
    const modulePath = '/src/lib/db.ts';
    return (await (await import(modulePath)).dbService.getPlaylist('sessionMix'))?.title;
  })).toBe('Session mix');
});

test('a late library response cannot restore records removed by a newer sync in another tab', async ({ page }) => {
  await mockAccount(page);
  const playlist = { id: 'sessionMix', title: 'Session mix', trackIds: [], createdAt: 1, updatedAt: 1 };
  const removed = { ...playlist, id: 'removedMix', title: 'Removed on another tab' };
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const requested = new Promise<void>(resolve => { started = resolve; });
  let hold = false;
  await page.route('**/api/account/library', async route => {
    const { revision } = route.request().postDataJSON();
    if (hold) {
      hold = false;
      started();
      await gate;
      return route.fulfill({ json: { revision: 2, collections: { playlists: { sessionMix: playlist, removedMix: removed } } } });
    }
    if (revision >= 1) return route.fulfill({ json: { unchanged: true, revision } });
    return route.fulfill({ json: { revision: 1, collections: { playlists: { sessionMix: playlist } } } });
  });
  await page.goto('/');
  const readLibrary = () => page.evaluate(async () => {
    const path = '/src/lib/db.ts';
    const { dbService } = await import(path);
    return {
      titles: (await dbService.getAllPlaylists()).map((playlist: { title: string }) => playlist.title),
      revision: await dbService.getSetting('cloud:revision:session-fixture', -1),
    };
  });
  await expect.poll(readLibrary).toEqual({ titles: ['Session mix'], revision: 1 });
  hold = true;
  const sync = page.evaluate(async () => {
    const path = '/src/lib/cloudAccount.ts';
    await (await import(path)).syncCloudLibrary();
  });
  try {
    await requested;
    await page.evaluate(async playlist => {
      // Another tab has already applied revision 3 with the playlist removed.
      const path = '/src/lib/db.ts';
      const { getDB } = await import(path);
      const tx = (await getDB()).transaction('settings', 'readwrite');
      await tx.store.put({ key: 'cloud:revision:session-fixture', value: 3, updatedAt: Date.now() });
      await tx.store.put({ key: 'cloud:baseline:session-fixture', value: { playlists: { sessionMix: playlist } }, updatedAt: Date.now() });
      await tx.done;
    }, playlist);
  } finally { release(); }
  await sync;
  expect(await readLibrary()).toEqual({ titles: ['Session mix'], revision: 3 });
});

test('sync writes only the changed playlist in a large local library', async ({ page }) => {
  await mockAccount(page);
  const playlists = Object.fromEntries(Array.from({ length: 250 }, (_, index) => {
    const id = 'mix-' + index;
    return [id, { id, title: 'Mix ' + index, trackIds: [], createdAt: 1, updatedAt: 1 }];
  }));
  let revision = 1;
  await page.route('**/api/account/library', route => {
    const current = route.request().postDataJSON().revision;
    return route.fulfill({ json: current === revision
      ? { unchanged: true, revision }
      : { revision, collections: { playlists } } });
  });
  await page.goto('/');
  const database = '/src/lib/db.ts';
  await expect.poll(() => page.evaluate(async path => {
    const { dbService } = await import(path);
    return (await dbService.getAllPlaylists()).length;
  }, database)).toBe(250);
  revision = 2;
  playlists['mix-100'].title = 'Updated mix';
  const operations = await page.evaluate(async () => {
    const prototype = IDBObjectStore.prototype;
    const originalClear = prototype.clear;
    const originalPut = prototype.put;
    const counts = { clears: 0, writes: 0 };
    prototype.clear = function () {
      if (this.name !== 'settings') counts.clears++;
      return originalClear.call(this);
    };
    prototype.put = function (...args) {
      if (this.name !== 'settings') counts.writes++;
      return originalPut.apply(this, args);
    };
    try {
      const path = '/src/lib/cloudAccount.ts';
      await (await import(path)).syncCloudLibrary();
      return counts;
    } finally {
      prototype.clear = originalClear;
      prototype.put = originalPut;
    }
  });
  expect(await page.evaluate(async path => {
    const { dbService } = await import(path);
    return { size: (await dbService.getAllPlaylists()).length, renamed: (await dbService.getPlaylist('mix-100'))?.title };
  }, database)).toEqual({ size: 250, renamed: 'Updated mix' });
  expect(operations).toEqual({ clears: 0, writes: 1 });
});

test('a stale tab cannot mix one Google account’s library with another after switching', async ({ page, context }) => {
  await mockAccount(page);
  const first = { id: 'firstMix', title: 'First account', trackIds: [], createdAt: 1, updatedAt: 1 };
  const late = { ...first, id: 'lateMix', title: 'First account late response' };
  const second = { ...first, id: 'secondMix', title: 'Second account' };
  const nextUid = 'session-fixture-second';
  let switchStarted!: () => void;
  let release!: () => void;
  const requested = new Promise<void>(resolve => { switchStarted = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let hold = false;
  let switched = false;
  const staleUploads: string[] = [];

  await page.route('**/api/account/session', route => route.fulfill({ json: {
    profile: { uid: switched ? nextUid : 'session-fixture' }, access: 'approved', expiresAt: Date.now() + 86_400_000,
  } }));
  await page.route('**/api/account/library', async route => {
    const { accountUid, revision, changes } = route.request().postDataJSON();
    if (accountUid === nextUid) return route.fulfill({ json: { revision: 1, collections: { playlists: { secondMix: second } } } });
    if (hold) {
      hold = false;
      switchStarted();
      await gate;
      return route.fulfill({ json: { revision: 2, collections: { playlists: { firstMix: first, lateMix: late } } } });
    }
    if (switched) {
      staleUploads.push(...changes.filter((change: { id: string }) => change.id === second.id).map(() => second.id));
      return route.fulfill({ status: 401 });
    }
    return route.fulfill({ json: revision === 1 ? { unchanged: true, revision } : {
      revision: 1, collections: { playlists: { firstMix: first } },
    } });
  });

  await page.goto('/');
  const library = () => page.evaluate(async () => {
    const path = '/src/lib/db.ts';
    const { dbService } = await import(path);
    return {
      owner: await dbService.getSetting('cloud:owner', null),
      playlistIds: (await dbService.getAllPlaylists()).map((item: { id: string }) => item.id).sort(),
    };
  });
  await expect.poll(library).toEqual({ owner: 'session-fixture', playlistIds: ['firstMix'] });

  const other = await context.newPage();
  await other.route('**/account-switch-fixture', route => route.fulfill({ contentType: 'text/html', body: '<html lang="en"><title>Account switch fixture</title></html>' }));
  await other.route('**/api/account/library', route => route.fulfill({ json: { revision: 1, collections: { playlists: { secondMix: second } } } }));
  await other.goto('/account-switch-fixture');
  hold = true;
  const sync = () => page.evaluate(async () => {
    const path = '/src/lib/cloudAccount.ts';
    await (await import(path)).syncCloudLibrary();
  });
  const inFlight = sync();
  try {
    await requested;
    switched = true;
    await other.evaluate(async uid => {
      const path = '/src/lib/cloudAccount.ts';
      const cloud = await import(path);
      await cloud.beginCloudSignIn();
      void cloud.acceptCloudSession({ uid }, Date.now() + 86_400_000, 'approved');
    }, nextUid);
    await expect.poll(library).toEqual({ owner: nextUid, playlistIds: ['secondMix'] });
    await expect.poll(() => page.evaluate(async () => {
      const path = '/src/lib/cloudAccount.ts';
      return (await import(path)).accountSnapshot().profile?.uid;
    })).toBe(nextUid);
  } finally { release(); }
  await inFlight;
  expect(await library()).toEqual({ owner: nextUid, playlistIds: ['secondMix'] });
  await sync();
  expect(staleUploads).toEqual([]);
  expect(await library()).toEqual({ owner: nextUid, playlistIds: ['secondMix'] });
});

test('a tab with a stale session does not send the newly selected account’s records', async ({ page }) => {
  const fixture = await mockAccount(page);
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(nav).toBeVisible();
  await expect.poll(() => fixture.libraryRequests).toBeGreaterThan(0);
  const newUid = 'outgoing-second-account';
  const requests: string[] = [];
  await page.route('**/api/account/session', route => route.fulfill({ json: {
    profile: { uid: newUid }, access: 'approved', expiresAt: Date.now() + 86_400_000,
  } }));
  await page.route('**/api/account/library', route => {
    const { accountUid, changes } = route.request().postDataJSON();
    if (changes.some((change: { id: string }) => change.id === 'private-other')) requests.push(accountUid);
    return route.fulfill({ json: { unchanged: true } });
  });
  await page.evaluate(async uid => {
    const dbPath = '/src/lib/db.ts';
    const cloudPath = '/src/lib/cloudAccount.ts';
    const { getDB } = await import(dbPath);
    const tx = (await getDB()).transaction(['playlists', 'settings'], 'readwrite');
    await tx.objectStore('playlists').clear();
    await tx.objectStore('playlists').put({ id: 'private-other', title: 'Other account', trackIds: [], createdAt: 1, updatedAt: 1 });
    await tx.objectStore('settings').put({ key: 'cloud:owner', value: uid, updatedAt: 1 });
    await tx.objectStore('settings').put({ key: 'cloud:profile', value: { uid }, updatedAt: 1 });
    await tx.done;
    await (await import(cloudPath)).syncCloudLibrary();
  }, newUid);
  await expect.poll(() => page.evaluate(async () => {
    const path = '/src/lib/cloudAccount.ts';
    return (await import(path)).accountSnapshot().profile?.uid;
  })).toBe(newUid);
  expect(requests).not.toContain('session-fixture');
});

test('a transition rechecks the session after invalidating an in-flight refresh', async ({ page }) => {
  await mockAccount(page);
  await page.goto('/');
  await expect.poll(() => page.evaluate(async () => {
    const path = '/src/lib/cloudAccount.ts';
    return (await import(path)).accountSnapshot().profile?.uid;
  })).toBe('session-fixture');
  await expect.poll(() => page.evaluate(async () => {
    const path = '/src/lib/cloudAccount.ts';
    return (await import(path)).accountSnapshot().status;
  })).toBe('Library up to date');

  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const requested = new Promise<void>(resolve => { started = resolve; });
  let hold = true;
  let sessionCalls = 0;
  const nextUid = 'transition-session-second';
  await page.route('**/api/account/session', async route => {
    sessionCalls++;
    if (hold) {
      hold = false;
      started();
      await gate;
      return route.fulfill({ json: { profile: { uid: 'session-fixture' }, access: 'approved', expiresAt: Date.now() + 86_400_000 } });
    }
    return route.fulfill({ json: { profile: { uid: nextUid }, access: 'approved', expiresAt: Date.now() + 86_400_000 } });
  });

  const refresh = page.evaluate(async () => {
    const path = '/src/lib/cloudAccount.ts';
    await (await import(path)).refreshCloudSession();
  });
  try {
    await requested;
    await page.evaluate(() => {
      const channel = new BroadcastChannel('sonora:account-session');
      channel.postMessage({ type: 'transition-started', id: 'fixture-transition' });
      channel.postMessage({ type: 'transition-finished', id: 'fixture-transition' });
      channel.close();
    });
  } finally { release(); }
  await refresh;
  await expect.poll(() => page.evaluate(async () => {
    const path = '/src/lib/cloudAccount.ts';
    return (await import(path)).accountSnapshot().profile?.uid;
  })).toBe(nextUid);
  expect(sessionCalls).toBeGreaterThanOrEqual(2);
});

test('a stale tab cannot write into the new account after the owner transaction commits', async ({ page }) => {
  await mockAccount(page);
  await page.goto('/');
  await expect.poll(() => page.evaluate(async () => {
    const path = '/src/lib/db.ts';
    return (await import(path)).dbService.getSetting('cloud:owner', null);
  })).toBe('session-fixture');

  await page.evaluate(() => {
    const channel = new BroadcastChannel('sonora:account-session');
    (window as any).__accountTransitionFixture = channel;
    channel.postMessage({ type: 'transition-started', id: 'owner-fence-fixture' });
  });
  await expect.poll(() => page.evaluate(async () => {
    const path = '/src/lib/cloudAccount.ts';
    return (await import(path)).accountSnapshot().profile?.uid;
  })).toBeUndefined();

  const result = await page.evaluate(async () => {
    const path = '/src/lib/db.ts';
    const { getDB, dbService } = await import(path);
    const tx = (await getDB()).transaction(['settings', 'playlists'], 'readwrite');
    await tx.objectStore('playlists').clear();
    await tx.objectStore('playlists').put({ id: 'second-account-mix', title: 'Second account', trackIds: [], createdAt: 1, updatedAt: 1 });
    await tx.objectStore('settings').put({ key: 'cloud:owner', value: 'session-fixture-second', updatedAt: Date.now() });
    await tx.done;
    let playlistError = '';
    try {
      await dbService.savePlaylist({ id: 'stale-first-account-write', title: 'Must not leak', trackIds: [], createdAt: 1, updatedAt: 1 });
      playlistError = 'playlist write unexpectedly succeeded';
    } catch (error) {
      playlistError = error instanceof Error ? error.message : String(error);
    }
    let preferencesError = '';
    try {
      await dbService.setSetting('sonora:account:preferences', { listening: 'stale-account-data' });
      preferencesError = 'preferences write unexpectedly succeeded';
    } catch (error) {
      preferencesError = error instanceof Error ? error.message : String(error);
    }
    return { playlistError, preferencesError };
  });
  expect(result.playlistError).toContain('account changed in another tab');
  expect(result.preferencesError).toContain('account changed in another tab');
  expect(await page.evaluate(async () => {
    const path = '/src/lib/db.ts';
    return (await import(path)).dbService.getPlaylist('stale-first-account-write');
  })).toBeUndefined();
  expect(await page.evaluate(async () => {
    const path = '/src/lib/db.ts';
    return (await import(path)).dbService.getSetting('sonora:account:preferences', null);
  })).toBeNull();

  await page.route('**/api/account/session', route => route.fulfill({ json: {
    profile: { uid: 'session-fixture-second' }, access: 'approved', expiresAt: Date.now() + 86_400_000,
  } }));
  await page.evaluate(() => {
    (window as any).__accountTransitionFixture.postMessage({ type: 'transition-finished', id: 'owner-fence-fixture' });
    (window as any).__accountTransitionFixture.close();
  });
  await expect.poll(() => page.evaluate(async () => {
    const path = '/src/lib/cloudAccount.ts';
    return (await import(path)).accountSnapshot().profile?.uid;
  })).toBe('session-fixture-second');
});
