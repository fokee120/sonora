import { offlineManager } from './OfflineManager.js';
import { getDB } from '../db.js';
import type { Track } from '../../types/index.js';

const magic = 'SONORA01';
const headerSize = magic.length + 4;
const manifestLimit = 16 * 1024 * 1024;
const trackLimit = 160 * 1024 * 1024;
const episodeLimit = 384 * 1024 * 1024;
const mimeType = 'application/octet-stream';
export const backupShareLimit = 128 * 1024 * 1024;
const planPrefix = 'sonora:download-backup:';
const planLifetime = 60 * 60 * 1000;
export const backupFilename = 'Sonora-downloads.sonora-backup';
type RecordEntry = { track: Track; bytes: number; mime: string };
type Progress = (completed: number, total: number) => void;
type Backup = {size: number; count: number; skipped: number} & ({file: File; url?: never} | {file?: never; url: string});

function readTrack(value: unknown): Track {
  if (!value || typeof value !== 'object') throw new Error('A song record is missing.');
  const input = value as Partial<Track>;
  const string = (value: unknown, limit = 300) => typeof value === 'string' && value.length <= limit ? value : undefined;
  const {id, title, artist, album, cloudKey, duration} = input;
  if (!string(id, 256) || typeof title !== 'string' || !title || typeof artist !== 'string' || typeof album !== 'string'
    || !Number.isFinite(duration) || duration! < 0 || !string(cloudKey, 2048)) throw new Error('A song record is invalid.');
  return {
    id: id!, title: title.slice(0, 300), artist: artist.slice(0, 300), album: album.slice(0, 300), duration: duration!, cloudKey: cloudKey!,
    source: input.source === 'ytmusic' || input.source === 'gdrive' || input.source === 'podcast' ? input.source : undefined,
    sourceId: string(input.sourceId, 128), albumId: string(input.albumId), artistId: string(input.artistId),
    genre: string(input.genre), format: string(input.format, 50),
    artworkUrl: /^https:\/\//i.test(input.artworkUrl ?? '') ? string(input.artworkUrl, 2048) : undefined,
    podcastShowId: /^\d{1,16}$/.test(input.podcastShowId ?? '') ? input.podcastShowId : undefined,
    releasedAt: string(input.releasedAt, 48),
  };
}

function encodeManifest(records: RecordEntry[]) {
  const encoder = new TextEncoder();
  const manifest = encoder.encode(JSON.stringify(records));
  if (manifest.byteLength > manifestLimit) throw new Error('This backup has too many song records.');
  const header = new Uint8Array(headerSize + manifest.byteLength);
  header.set(encoder.encode(magic));
  new DataView(header.buffer).setUint32(magic.length, manifest.byteLength);
  header.set(manifest, headerSize);
  return header;
}

async function registerStream(header: Uint8Array<ArrayBuffer>, records: RecordEntry[], owner: string | null, size: number) {
  if (!navigator.serviceWorker?.controller) return;
  const token = crypto.randomUUID();
  const key = planPrefix + token;
  const now = Date.now();
  const db = await getDB();
  const tx = db.transaction('settings', 'readwrite');
  const settings = tx.store;
  if (((await settings.get('cloud:owner'))?.value ?? null) !== owner) {
    throw new Error('Account changed while preparing the backup.');
  }
  const earlier = await settings.getAll(IDBKeyRange.bound(planPrefix, planPrefix + '\uffff'));
  for (const plan of earlier) {
    if (now - plan.updatedAt >= planLifetime) await settings.delete(plan.key);
  }
  await settings.put({key, updatedAt: now, value: {
    header, owner, size, entries: records.map(({track, bytes}) => ({id: track.id, bytes})),
  }});
  await tx.done;
  const url = '/offline-backup/v1/' + token + '/' + backupFilename;
  try {
    const probe = await fetch(url, {method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(3000)});
    if (probe.ok && probe.headers.get('X-Sonora-Local-Backup') === '1') return url;
  } catch { /* A browser without the current worker can still use its file download. */ }
  await db.delete('settings', key);
}

export async function createDownloadBackup(tracks: Track[], update: Progress): Promise<Backup> {
  const db = await getDB();
  const owner = (await db.get('settings', 'cloud:owner'))?.value ?? null;
  const records: RecordEntry[] = [];
  const audio: Blob[] = [];
  const uniqueTracks = [...new Map(tracks.map(track => [track.id, track])).values()];
  let audioBytes = 0;
  for (const [index, track] of uniqueTracks.entries()) {
    const blob = await offlineManager.audioStorage.get(track.id);
    if (blob?.size && blob.size <= (track.source === 'podcast' ? episodeLimit : trackLimit)) {
      try {
        records.push({track: readTrack(track), bytes: blob.size, mime: blob.type});
        audio.push(blob);
        audioBytes += blob.size;
      } catch { /* Keep exporting the readable entries. */ }
    }
    update(index + 1, uniqueTracks.length);
  }
  const count = records.length;
  if (!count) throw new Error('No audio files were available to back up.');
  if (((await db.get('settings', 'cloud:owner'))?.value ?? null) !== owner) {
    throw new Error('Account changed while preparing the backup.');
  }
  const header = encodeManifest(records);
  const size = header.byteLength + audioBytes;
  const summary = { size, count, skipped: uniqueTracks.length - count };
  if (size > backupShareLimit) {
    const url = await registerStream(header, records, owner, size);
    if (url) return {...summary, url};
  }
  return {...summary, file: new File([header, ...audio], backupFilename, {type: mimeType})};
}

async function restoreBackupFile(file: Blob, update: Progress, restore: ReturnType<typeof offlineManager.createDownloadRestore>) {
  if (file.size < headerSize) throw new Error('Choose a Sonora downloads backup.');
  const header = await file.slice(0, headerSize).arrayBuffer();
  if (new TextDecoder().decode(header.slice(0, magic.length)) !== magic) throw new Error('Choose a Sonora downloads backup.');
  const length = new DataView(header).getUint32(magic.length);
  if (length > manifestLimit || headerSize + length > file.size) throw new Error('The backup manifest is incomplete.');
  const raw: unknown = JSON.parse(await file.slice(headerSize, headerSize + length).text());
  if (!Array.isArray(raw) || !raw.length) throw new Error('The backup has no songs.');
  let offset = headerSize + length;
  const ids = new Set<string>();
  const entries = raw.map(entry => {
    const track = readTrack(entry?.track);
    const bytes = entry?.bytes;
    if (ids.has(track.id) || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > (track.source === 'podcast' ? episodeLimit : trackLimit) || offset + bytes > file.size) {
      throw new Error('The backup contains invalid audio records.');
    }
    ids.add(track.id);
    const mime = typeof entry.mime === 'string' && /^audio\/[a-z0-9.+-]+$/i.test(entry.mime) ? entry.mime : 'application/octet-stream';
    const start = offset;
    offset += bytes;
    return { track, mime, start, end: offset };
  });
  if (offset !== file.size) throw new Error('The backup size does not match its manifest.');
  let restored = 0;
  let skipped = 0;
  const errors: string[] = [];
  for (const [index, entry] of entries.entries()) {
    try {
      const stored = await restore(entry.track, file.slice(entry.start, entry.end, entry.mime));
      if (stored) restored++;
      else skipped++;
    } catch (error) {
      if (error instanceof Error && (error.name === 'QuotaExceededError' || /account changed/i.test(error.message))) throw error;
      errors.push(entry.track.title);
    }
    update(index + 1, entries.length);
  }
  return { restored, skipped, errors };
}

export async function restoreDownloadBackups(files: File[], update: (done: number, total: number, part: number) => void) {
  const restore = offlineManager.createDownloadRestore(magic);
  let restored = 0;
  let skipped = 0;
  const errors: string[] = [];
  for (const [index, file] of files.entries()) {
    const result = await restoreBackupFile(file, (done, total) => update(done, total, index + 1), restore);
    restored += result.restored;
    skipped += result.skipped;
    errors.push(...result.errors);
  }
  return { restored, skipped, errors };
}
