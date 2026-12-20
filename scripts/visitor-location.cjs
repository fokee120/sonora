const { randomUUID } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const { mkdir, readFile, rename, rm, stat } = require('node:fs/promises');
const { isIP } = require('node:net');
const path = require('node:path');
const { Readable } = require('node:stream');
const { text } = require('node:stream/consumers');
const { pipeline } = require('node:stream/promises');
const { createGunzip } = require('node:zlib');
const { Reader } = require('mmdb-lib');

const directory = path.join(__dirname, '..', '.sonora', 'geoip');
const database = path.join(directory, 'dbip-city-lite.mmdb');
const refreshInterval = 30 * 24 * 60 * 60 * 1000;

async function downloadDatabase() {
    await mkdir(directory, { recursive: true });
    const staging = path.join(directory, `${randomUUID()}.mmdb.tmp`);
    try {
        const now = new Date();
        const signal = AbortSignal.timeout(60_000);
        for (const offset of [0, 1]) {
            const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1));
            const edition = month.toISOString().slice(0, 7);
            const url = `https://download.db-ip.com/free/dbip-city-lite-${edition}.mmdb.gz`;
            const response = await fetch(url, { signal });
            if (response.status === 404) {
                await response.body?.cancel();
                continue;
            }
            if (!response.ok || !response.body) throw new Error('Location database download failed');
            await pipeline(Readable.fromWeb(response.body), createGunzip(), createWriteStream(staging, { flags: 'wx' }), { signal });
            const reader = new Reader(await readFile(staging));
            await rename(staging, database);
            return reader;
        }
        throw new Error('No recent location database is available');
    } finally {
        await rm(staging, { force: true });
    }
}

async function openDatabase() {
    let cached;
    try {
        const { mtimeMs } = await stat(database);
        cached = new Reader(await readFile(database));
        if (Date.now() - mtimeMs < refreshInterval) return cached;
    } catch {
        // A missing or unreadable copy can be replaced by the next download.
    }
    try {
        return await downloadDatabase();
    } catch (error) {
        if (cached) return cached;
        throw error;
    }
}

async function main() {
    const ip = (await text(process.stdin)).trim();
    if (!isIP(ip)) throw new Error('Invalid IP');
    const match = (await openDatabase()).get(ip);
    const parts = [match?.city?.names?.en, match?.subdivisions?.[0]?.names?.en, match?.country?.names?.en];
    const location = [...new Set(parts.filter(Boolean))].join(', ');
    process.stdout.write(JSON.stringify({ location }));
}

main().catch(() => {
    process.stdout.write(JSON.stringify({ error: 'Location lookup unavailable. Try again later.' }));
    process.exitCode = 1;
});
