import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import express from 'express';
import router, { requireAccount } from '../src/server/accounts/googleLibrary.js';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');

// Device tokens let the native app sync without Google sign-in: minted from a
// web session, presented as a bearer token (or sonora_session cookie), listed
// and revoked from the web. A device token must never manage tokens itself.
test('device tokens mint, authenticate, and revoke', async () => {
  const temp = mkdtempSync(path.join(tmpdir(), 'sonora-device-token-test-'));
  process.env.SONORA_ACCOUNT_FILE = path.join(temp, 'accounts.json');
  delete process.env.SONORA_DISABLE_AUTH;
  const sessionToken = 'web-session-token-for-test';
  const cookie = 'sonora_session=' + sessionToken;
  writeFileSync(process.env.SONORA_ACCOUNT_FILE, JSON.stringify({
    accounts: {
      owner: {
        profile: { uid: 'owner', email: 'owner@example.com', displayName: 'Owner' },
        access: 'approved', revision: 0, batches: [], collections: {},
      },
    },
    sessions: { [hash(sessionToken)]: { uid: 'owner', expires: Date.now() + 86400000 } },
  }));
  const app = express();
  app.use(requireAccount);
  app.use('/api/account', router);
  app.get('/api/ytmusic/stream/check', (_req, res) => res.send('audio'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(r => server.once('listening', r));
  const base = 'http://127.0.0.1:' + (server.address() as any).port;
  const url = base + '/api/account';
  const web = { Origin: 'http://localhost:3000', 'Content-Type': 'application/json', Cookie: cookie };
  try {
    // Minting needs the web session and an allowlisted origin.
    assert.equal((await fetch(url + '/device-token', { method: 'POST', headers: web, body: '{}' })).status, 201);
    const mint = await fetch(url + '/device-token', {
      method: 'POST', headers: web, body: JSON.stringify({ label: 'iPhone app' }),
    });
    assert.equal(mint.status, 201);
    const minted = await mint.json();
    assert.match(minted.token, /^sonora_dev_[a-f0-9]{48}$/);
    assert.equal(minted.label, 'iPhone app');
    assert.ok(minted.expiresAt > Date.now() + 300 * 86400000, 'roughly one year of validity');
    const bearer = { Authorization: 'Bearer ' + minted.token };

    // Only the hash is stored.
    const stored = readFileSync(process.env.SONORA_ACCOUNT_FILE, 'utf8');
    assert.ok(!stored.includes(minted.token), 'plaintext token must never be stored');
    assert.ok(stored.includes(hash(minted.token)));

    // Bearer authenticates /session and reports the device auth kind.
    const session = await (await fetch(url + '/session', { headers: bearer })).json();
    assert.equal(session.profile.uid, 'owner');
    assert.equal(session.access, 'approved');
    assert.equal(session.auth, 'device');
    assert.equal(session.expiresAt, minted.expiresAt);

    // Cookie-carried device token works too.
    const cookieSession = await (await fetch(url + '/session', {
      headers: { Cookie: 'sonora_session=' + minted.token },
    })).json();
    assert.equal(cookieSession.profile.uid, 'owner');
    assert.equal(cookieSession.auth, 'device');

    // Bearer passes the account gate and the origin check from the app origin.
    assert.equal((await fetch(base + '/api/ytmusic/stream/check', { headers: bearer })).status, 200);
    const library = await fetch(url + '/library', {
      method: 'POST',
      headers: { ...bearer, Origin: 'capacitor://localhost', 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountUid: 'owner', batch: 'device-1', changes: [] }),
    });
    assert.equal(library.status, 200);

    // An invalid bearer gets no origin bypass and no access.
    const bad = { Authorization: 'Bearer sonora_dev_' + '0'.repeat(48) };
    assert.equal((await fetch(url + '/library', {
      method: 'POST',
      headers: { ...bad, Origin: 'capacitor://localhost', 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountUid: 'owner', batch: 'device-2', changes: [] }),
    })).status, 401);
    assert.equal((await fetch(base + '/api/ytmusic/stream/check', { headers: bad })).status, 401);

    // A device token cannot mint, list, or revoke tokens.
    assert.equal((await fetch(url + '/device-token', {
      method: 'POST', headers: { ...bearer, Origin: 'http://localhost:3000', 'Content-Type': 'application/json' }, body: '{}',
    })).status, 401);
    assert.equal((await fetch(url + '/device-tokens', { headers: bearer })).status, 401);
    assert.equal((await fetch(url + '/device-token/' + minted.id, {
      method: 'DELETE', headers: { ...bearer, Origin: 'http://localhost:3000' },
    })).status, 401);

    // Listing shows metadata only, never the token.
    const list = await (await fetch(url + '/device-tokens', { headers: { Cookie: cookie } })).json();
    assert.equal(list.tokens.length, 2);
    assert.ok(list.tokens.every((t: any) => t.id.length === 12 && !('token' in t)));
    const listed = list.tokens.find((t: any) => t.id === minted.id);
    assert.equal(listed.label, 'iPhone app');
    assert.ok(listed.lastUsedAt > 0, 'use is recorded');

    // Revoke by id prefix; the token stops working immediately.
    assert.equal((await fetch(url + '/device-token/' + minted.id, {
      method: 'DELETE', headers: { Origin: 'http://localhost:3000', Cookie: cookie },
    })).status, 204);
    assert.equal((await fetch(base + '/api/ytmusic/stream/check', { headers: bearer })).status, 401);
    const after = await (await fetch(url + '/session', { headers: bearer })).json();
    assert.equal(after.profile, null);
    assert.equal((await fetch(url + '/device-token/' + minted.id, {
      method: 'DELETE', headers: { Origin: 'http://localhost:3000', Cookie: cookie },
    })).status, 404);

    // Logout with a bearer token revokes it.
    const second = await (await fetch(url + '/device-token', {
      method: 'POST', headers: web, body: JSON.stringify({ label: 'second' }),
    })).json();
    const secondBearer = { Authorization: 'Bearer ' + second.token };
    assert.equal((await fetch(base + '/api/ytmusic/stream/check', { headers: secondBearer })).status, 200);
    assert.equal((await fetch(url + '/logout', {
      method: 'POST', headers: { ...secondBearer, Origin: 'capacitor://localhost' },
    })).status, 204);
    assert.equal((await fetch(base + '/api/ytmusic/stream/check', { headers: secondBearer })).status, 401);

    // Cap: 10 live tokens per account (one from the first mint remains).
    for (let i = 0; i < 9; i++) {
      assert.equal((await fetch(url + '/device-token', { method: 'POST', headers: web, body: '{}' })).status, 201);
    }
    const over = await fetch(url + '/device-token', { method: 'POST', headers: web, body: '{}' });
    assert.equal(over.status, 409);
    assert.equal((await over.json()).error, 'device_token_limit');
  } finally {
    server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r()));
    delete process.env.SONORA_ACCOUNT_FILE;
    rmSync(temp, { recursive: true, force: true });
  }
});
