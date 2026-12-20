import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pruneAbandonedDownloadStaging } from '../src/server/bridge/DownloadStaging.js';

test('prunes old staging folders owned by an exited process and preserves other files', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sonora-staging-')));
  const owner = spawn(process.execPath, ['-e', ''], { windowsHide: true });
  const activeOwner = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { windowsHide: true });
  try {
    const [exit] = await once(owner, 'exit');
    assert.equal(exit, 0);
    assert.ok(owner.pid && activeOwner.pid);
    const abandoned = 'direct-' + owner.pid + '-aaaaaa';
    const recent = 'download-' + owner.pid + '-bbbbbb';
    const active = 'direct-' + activeOwner.pid + '-cccccc';
    const legacy = 'direct-dddddd';
    const other = 'keep-me';
    const names = [abandoned, recent, active, legacy, other];
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    for (const name of names) {
      const path = join(root, name);
      await mkdir(path);
      await writeFile(join(path, 'source.part'), 'fixture');
      if (name !== recent) await utimes(path, old, old);
    }
    const linked = 'direct-' + owner.pid + '-eeeeee';
    await symlink(join(root, other), join(root, linked), process.platform === 'win32' ? 'junction' : 'dir');

    const alias = join(root, 'redirected-root');
    await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await pruneAbandonedDownloadStaging(alias);
    assert.ok((await readdir(root)).includes(abandoned));

    await pruneAbandonedDownloadStaging(root);

    assert.deepEqual((await readdir(root)).sort(), [...names.slice(1), linked, 'redirected-root'].sort());
    assert.deepEqual(await readdir(join(root, other)), ['source.part']);
  } finally {
    if (activeOwner.exitCode === null && activeOwner.signalCode === null) {
      const ended = once(activeOwner, 'exit');
      activeOwner.kill();
      await ended;
    }
    const path = await realpath(root);
    assert.equal(path, root);
    assert.equal(join(path, '..'), await realpath(tmpdir()));
    await rm(path, { recursive: true, force: true });
  }
});

test('prunes only stale, recognized legacy staging artifacts', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sonora-staging-legacy-')));
  const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
  const create = async (name: string, files: string[], fileAge = old) => {
    const directory = join(root, name);
    await mkdir(directory);
    for (const file of files) {
      const path = join(directory, file);
      if (file.endsWith('/')) await mkdir(path);
      else await writeFile(path, 'fixture');
      if (!file.endsWith('/')) await utimes(path, fileAge, fileAge);
    }
    await utimes(directory, old, old);
  };
  try {
    await create('direct-aaaaaa', ['source.info.json', 'source.webm.part']);
    await create('download-bbbbbb', ['audio.mp3']);
    await create('direct-cccccc', ['audio.webm'], new Date());
    await create('download-dddddd', ['unknown.bin']);
    await create('direct-eeeeee', ['nested/']);

    await pruneAbandonedDownloadStaging(root);

    assert.deepEqual((await readdir(root)).sort(), ['direct-cccccc', 'direct-eeeeee', 'download-dddddd'].sort());
    assert.deepEqual(await readdir(join(root, 'direct-cccccc')), ['audio.webm']);
    assert.deepEqual(await readdir(join(root, 'download-dddddd')), ['unknown.bin']);
    assert.deepEqual(await readdir(join(root, 'direct-eeeeee')), ['nested']);
  } finally {
    assert.equal(await realpath(root), root);
    assert.equal(join(root, '..'), await realpath(tmpdir()));
    await rm(root, { recursive: true, force: true });
  }
});


test('Windows staging cleanup retries a file lock released during the sweep', {
  skip: process.platform !== 'win32',
  timeout: 10000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sonora-staging-lock-')));
  const owner = spawn(process.execPath, ['-e', ''], { windowsHide: true });
  let locker: ReturnType<typeof spawn> | undefined;
  let release: ReturnType<typeof setTimeout> | undefined;
  try {
    const [exit] = await once(owner, 'exit');
    assert.equal(exit, 0);
    assert.ok(owner.pid);
    const name = 'direct-' + owner.pid + '-ffffff';
    const directory = join(root, name);
    const file = join(directory, 'source.part');
    await mkdir(directory);
    await writeFile(file, 'fixture');
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await utimes(directory, old, old);
    const powerShell = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const lockFile = '$file = [IO.File]::Open($env:SONORA_TEST_LOCK, "Open", "ReadWrite", "None"); try { [Console]::WriteLine("locked"); $null = [Console]::ReadLine() } finally { $file.Dispose() }';
    locker = spawn(powerShell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(lockFile, 'utf16le').toString('base64')], {
      windowsHide: true, env: { ...process.env, SONORA_TEST_LOCK: file }, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const locked = await Promise.race([
      once(locker.stdout!, 'data').then(([data]) => String(data).trim()),
      once(locker, 'exit').then(([code]) => 'unexpected locker exit: ' + code),
    ]);
    assert.equal(locked, 'locked');
    await assert.rejects(rm(file), (error: NodeJS.ErrnoException) => ['EBUSY', 'EPERM'].includes(error.code ?? ''));
    release = setTimeout(() => locker!.stdin!.end(), 140);
    await pruneAbandonedDownloadStaging(root);
    assert.deepEqual(await readdir(root), []);
  } finally {
    if (release) clearTimeout(release);
    if (locker && locker.exitCode === null && locker.signalCode === null) {
      const exited = once(locker, 'exit');
      locker.stdin!.end();
      await exited;
    }
    assert.equal(await realpath(root), root);
    assert.equal(join(root, '..'), await realpath(tmpdir()));
    await rm(root, { recursive: true, force: true });
  }
});
