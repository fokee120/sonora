import { lstat, mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const minimumAge = 24 * 60 * 60 * 1000;
const sweepInterval = 60 * 60 * 1000;
const lastSweep = new Map<string, number>();
const ownedName = /^(?:direct|download)-([1-9]\d{0,9})-[a-z\d]{6}$/i;
// Before staging folders carried their owning PID, yt-dlp used a six-character
// random suffix. Only these known temporary artifacts are eligible for legacy
// cleanup; unknown files are deliberately left for manual inspection.
const legacyName = /^(?:direct|download)-[a-z\d]{6}$/i;
const legacyFiles = new Set(['source.info.json', 'source.webm', 'source.webm.part', 'audio.mp3', 'audio.webm']);

function processIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

// Windows can briefly lock a temporary file after its owner exits.
export function removeDownloadStaging(directory: string): Promise<void> {
  return rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

export async function pruneAbandonedDownloadStaging(root: string, now = Date.now()): Promise<void> {
  const canonicalRoot = await realpath(root);
  if (canonicalRoot !== resolve(root)) return;
  for (const entry of await readdir(canonicalRoot, { withFileTypes: true })) {
    const owner = ownedName.exec(entry.name);
    const legacy = legacyName.test(entry.name);
    if (!entry.isDirectory() || (!owner && !legacy)) continue;
    const candidate = join(canonicalRoot, entry.name);
    try {
      const stats = await lstat(candidate);
      if (!stats.isDirectory() || stats.isSymbolicLink()) continue;
      if (now - stats.mtimeMs < minimumAge) continue;
      // Only remove direct children. Never follow a junction or a symlink.
      if (await realpath(candidate) !== candidate) continue;
      if (legacy) {
        // Legacy folders have no process owner marker. Require every direct
        // child to be a recognized regular artifact, itself older than 24h.
        // This also avoids reclaiming a folder whose contents are still active.
        const files = await readdir(candidate, { withFileTypes: true });
        if (files.length === 0 || files.some(file => !file.isFile() || !legacyFiles.has(file.name))) continue;
        let safe = true;
        for (const file of files) {
          const filePath = join(candidate, file.name);
          const fileStats = await lstat(filePath);
          if (!fileStats.isFile() || fileStats.isSymbolicLink() || now - fileStats.mtimeMs < minimumAge) { safe = false; break; }
        }
        if (!safe) continue;
      } else {
        const pid = Number(owner![1]);
        if (pid === process.pid || pid > 0x7fffffff || !processIsGone(pid)) continue;
      }
      await removeDownloadStaging(candidate);
    } catch {
      // A concurrent cleanup or a locked file must not block new downloads.
    }
  }
}

export async function createDownloadStaging(kind: 'direct' | 'download'): Promise<string> {
  const root = resolve('.sonora/downloads');
  await mkdir(root, { recursive: true });
  const now = Date.now();
  if (now - (lastSweep.get(root) ?? -Infinity) >= sweepInterval) {
    lastSweep.set(root, now);
    await pruneAbandonedDownloadStaging(root, now).catch(() => {});
  }
  return mkdtemp(join(root, kind + '-' + process.pid + '-'));
}

