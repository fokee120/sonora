import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import type { IAudioStorage } from './IAudioStorage.js';

/**
 * IAudioStorage backed by the app sandbox (Capacitor Filesystem).
 *
 * Downloaded audio lives as real files under Directory.Data/downloads/
 * (<sanitized-trackId>.m4a for YouTube, .mp3/.webm for other sources) so
 * AVPlayer can play them in place and iOS does not evict them like web
 * storage. Metadata/receipts stay in IndexedDB.
 */

const DOWNLOADS_DIR = 'downloads';
const EXTENSIONS = ['m4a', 'mp3', 'webm', 'ogg', 'aac', 'wav'] as const;
const MIME_BY_EXTENSION: Record<string, string> = {
  m4a: 'audio/mp4', mp3: 'audio/mpeg', webm: 'audio/webm',
  ogg: 'audio/ogg', aac: 'audio/aac', wav: 'audio/wav',
};

function extensionForMime(mimeType?: string): string {
  if (!mimeType) return 'm4a';
  if (mimeType.includes('mp4') || mimeType.includes('m4a') || mimeType.includes('aac')) return 'm4a';
  if (mimeType.includes('mpeg') || mimeType.includes('mp3')) return 'mp3';
  if (mimeType.includes('webm')) return 'webm';
  if (mimeType.includes('ogg')) return 'ogg';
  if (mimeType.includes('wav')) return 'wav';
  return 'm4a';
}

export function downloadFilename(trackId: string, mimeType?: string): string {
  // Track ids contain ':' (ytm:<videoId>) — sanitize for the filesystem.
  return trackId.replace(/[^A-Za-z0-9._-]/g, '_') + '.' + extensionForMime(mimeType);
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes.buffer as ArrayBuffer], { type: mimeType });
}

export class FilesystemAudioStorage implements IAudioStorage {
  public name = 'Filesystem (app sandbox downloads)';
  private dirReady: Promise<void> | null = null;

  private ensureDir(): Promise<void> {
    if (!this.dirReady) {
      this.dirReady = Filesystem.mkdir({ path: DOWNLOADS_DIR, directory: Directory.Data, recursive: true })
        .then(() => undefined)
        .catch(() => undefined); // already exists
    }
    return this.dirReady;
  }

  private async findFile(trackId: string): Promise<{ path: string; extension: string } | null> {
    await this.ensureDir();
    const base = trackId.replace(/[^A-Za-z0-9._-]/g, '_');
    for (const extension of EXTENSIONS) {
      const path = `${DOWNLOADS_DIR}/${base}.${extension}`;
      try {
        const stat = await Filesystem.stat({ path, directory: Directory.Data });
        if (stat.size > 0) return { path, extension };
      } catch { /* try next extension */ }
    }
    return null;
  }

  /** Relative + absolute path a native download should write to. */
  public async prepareDownloadPath(trackId: string, mimeType?: string): Promise<{ relativePath: string; absolutePath: string }> {
    await this.ensureDir();
    const relativePath = `${DOWNLOADS_DIR}/${downloadFilename(trackId, mimeType)}`;
    const { uri } = await Filesystem.getUri({ path: relativePath, directory: Directory.Data });
    return { relativePath, absolutePath: decodeURIComponent(uri.replace(/^file:\/\//, '')) };
  }

  public async save(trackId: string, blob: Blob, mimeType = 'audio/mp4'): Promise<void> {
    await this.ensureDir();
    const path = `${DOWNLOADS_DIR}/${downloadFilename(trackId, mimeType || blob.type)}`;
    await Filesystem.writeFile({
      path,
      directory: Directory.Data,
      data: await blobToBase64(blob),
    });
    // Remove stale copies in other formats so playback picks this one.
    const base = trackId.replace(/[^A-Za-z0-9._-]/g, '_');
    for (const extension of EXTENSIONS) {
      const other = `${DOWNLOADS_DIR}/${base}.${extension}`;
      if (other !== path) {
        await Filesystem.deleteFile({ path: other, directory: Directory.Data }).catch(() => {});
      }
    }
  }

  public async get(trackId: string): Promise<Blob | null> {
    const file = await this.findFile(trackId);
    if (!file) return null;
    try {
      const { data } = await Filesystem.readFile({ path: file.path, directory: Directory.Data });
      if (typeof data !== 'string') return data as Blob;
      return base64ToBlob(data, MIME_BY_EXTENSION[file.extension] || 'audio/mp4');
    } catch {
      return null;
    }
  }

  public async getPlaybackUrl(trackId: string): Promise<string | null> {
    const file = await this.findFile(trackId);
    if (!file) return null;
    const { uri } = await Filesystem.getUri({ path: file.path, directory: Directory.Data });
    return Capacitor.convertFileSrc(uri);
  }

  public async getFilePath(trackId: string): Promise<string | null> {
    const file = await this.findFile(trackId);
    if (!file) return null;
    const { uri } = await Filesystem.getUri({ path: file.path, directory: Directory.Data });
    return decodeURIComponent(uri.replace(/^file:\/\//, ''));
  }

  public async getFileSize(trackId: string): Promise<number> {
    const file = await this.findFile(trackId);
    if (!file) return 0;
    const stat = await Filesystem.stat({ path: file.path, directory: Directory.Data }).catch(() => null);
    return stat?.size ?? 0;
  }

  public revokePlaybackUrl(_url: string): void {
    // File URLs need no revocation.
  }

  public async delete(trackId: string): Promise<void> {
    const base = trackId.replace(/[^A-Za-z0-9._-]/g, '_');
    for (const extension of EXTENSIONS) {
      await Filesystem.deleteFile({
        path: `${DOWNLOADS_DIR}/${base}.${extension}`,
        directory: Directory.Data,
      }).catch(() => {});
    }
  }

  public async has(trackId: string): Promise<boolean> {
    return (await this.findFile(trackId)) !== null;
  }

  public async clear(): Promise<void> {
    await Filesystem.rmdir({ path: DOWNLOADS_DIR, directory: Directory.Data, recursive: true }).catch(() => {});
    this.dirReady = null;
    await this.ensureDir();
  }
}
