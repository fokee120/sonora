import { getDB, dbService } from '../db.js';
import { isYoutubeTrack, youtubeVideoId } from '../ytmusic/youtubeMusic.js';
import { getConnectionState, subscribeConnection, isServerOnline } from '../serverConnection.js';
import { cacheArtwork } from '../artwork.js';
import { playbackPriorityTrack, subscribePlaybackPriority } from '../audio/playbackPriority.js';
import type { Track } from '../../types/index.js';
import { LOCAL_ONLY } from '../localOnly.js';
type CacheMeta = { trackId: string; size: number; cachedAt: number; lastPlayedAt: number; asset?: string; expires?: number };
const META_KEY = 'auto_audio_prefix_metadata_v3';
const LIMIT_KEY = 'audio_cache_gb';
const CLEAR_KEY = 'auto_audio_clear_version';
const GB = 1024 ** 3;
const MAX_PREFIX = 768 * 1024;
class AudioCache {
    constructor() {
        subscribeConnection(() => { if (isServerOnline()) void this.pump(); });
        subscribePlaybackPriority(gatedId => {
            if (!gatedId) { void this.pump(); return; }
            // A track is starting: stop every other song's warming now and
            // requeue it; pump() resumes the queue once playback starts.
            for (const [id, controller] of this.active) {
                if (id === gatedId) continue;
                const job = this.activeJobs.get(id);
                if (job?.searchSignal && !job.searchSignal.aborted) this.searchJobs.set(id, { track: job.track, signal: job.searchSignal });
                else if (job) this.jobs.set(id, { track: job.track, priority: job.priority });
                controller.abort();
            }
        });
        window.addEventListener('online', () => void this.pump());
        const refreshSettings = () => void this.reloadSettings().catch(() => {});
        this.settingsChannel?.addEventListener('message', refreshSettings);
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) refreshSettings();
        });
        window.addEventListener('sonora:download-complete', event => {
            const id = (event as CustomEvent<string>).detail;
            void this.removeDownloaded(id).catch(() => {});
        });
    }
    private async removeDownloaded(id: string) {
        await this.ready;
        this.active.get(id)?.abort();
        this.jobs.delete(id); this.searchJobs.delete(id); this.failed.delete(id);
        const remove = this.writes.then(() => this.updateReceipt(id));
        this.writes = remove.catch(() => {});
        await remove; this.emit();
    }
    private jobs = new Map<string, {
        track: Track;
        priority: number;
    }>();
    private nextId = '';
    private playlistOrder: string[] = [];

    setPlaylistOrder(ids: string[]) { this.playlistOrder = ids; }

    playlistPriority(id: string) {
        const position = this.playlistOrder.indexOf(id);
        return position < 0 ? 19_999 : Math.min(19_998, position + 3);
    }
    private searchJobs = new Map<string, { track: Track; signal: AbortSignal }>();
    private attempted = new Set<string>();
    private active = new Map<string, AbortController>();
    private activeJobs = new Map<string, { track: Track; priority: number; searchSignal?: AbortSignal }>();
    private lastError = '';
    private failed=new Map<string,Track>();
    retryFailed(){this.lastError='';for(const track of this.failed.values()){this.attempted.delete(track.id);this.jobs.set(track.id,{track,priority:1});}this.failed.clear();this.scheduleAdmission();}
    private generation = 0;
    private clearVersion = 0;
    private writes: Promise<void> = Promise.resolve();
    private admission?: Promise<void>;
    private playedAt = new Map<string, number>();
    private current = '';
    private metadata = new Map<string, CacheMeta>();
    private limit = 2 * GB;
    private settingsChannel = (() => { try { return typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel('sonora-audio-cache-limit'); } catch { return undefined; } })();
    private ready = this.initialize();
    private async initialize() {
        const db = await getDB();
        const migration = db.transaction(['autoAudio', 'settings', 'downloads', 'audioBlobs'], 'readwrite');
        const settings = migration.objectStore('settings');
        const receipts = migration.objectStore('autoAudio');
        this.limit = ((await settings.get(LIMIT_KEY))?.value ?? 2) * GB;
        this.clearVersion = (await settings.get(CLEAR_KEY))?.value ?? 0;
        if (!this.limit) this.cancelPending();
        const saved = await settings.get(META_KEY);
        if (!this.limit || !saved) {
            // Prefix bytes now stay beside the encoder. Remove older automatic
            // copies without touching explicitly downloaded audio.
            await receipts.clear();
            await settings.put({ key: META_KEY, value: [], updatedAt: Date.now() });
        }
        const keys = await receipts.getAllKeys();
        const existing = this.readMetadata(saved?.value);
        let changed = existing.size !== keys.length;
        for (const id of keys) {
            if ((await migration.objectStore('downloads').get(id))?.status === 'completed' && await migration.objectStore('audioBlobs').count(id)) {
                await receipts.delete(id); changed = true; continue;
            }
            let meta = existing.get(id);
            if (meta?.expires && meta.expires <= Date.now()) { await receipts.delete(id); changed = true; continue; }
            if (!meta) {
                const record = await receipts.get(id);
                if (!record?.asset || !record.expires || record.expires <= Date.now()) {
                    await receipts.delete(id); changed = true; continue;
                }
                meta = { trackId: id, size: record.size, cachedAt: record.cachedAt, lastPlayedAt: record.lastPlayedAt || 0, asset: record.asset, expires: record.expires };
                changed = true;
            }
            this.metadata.set(id, meta);
        }
        if (changed) await settings.put({ key: META_KEY, value: [...this.metadata.values()], updatedAt: Date.now() });
        await migration.done;
        for (const play of await dbService.getPlayHistory(300)) this.playedAt.set(play.trackId, Math.max(play.playedAt, this.playedAt.get(play.trackId) || 0));
    }
    private readMetadata(saved: unknown) {
        const records: CacheMeta[] = Array.isArray(saved) ? saved : [];
        return new Map(records.filter(item => item && typeof item.trackId === 'string' && Number.isFinite(item.size)).map(item => [item.trackId, item]));
    }

    private async updateReceipt(id: string, playedAt?: number) {
        const db = await getDB();
        const tx = db.transaction(['autoAudio', 'settings', 'downloads', 'audioBlobs'], 'readwrite');
        const settings = tx.objectStore('settings');
        const metadata = this.readMetadata((await settings.get(META_KEY))?.value);
        const meta = metadata.get(id);
        if (playedAt !== undefined) {
            if (!meta) { await tx.done; return; }
            const next = { ...meta, lastPlayedAt: Math.max(meta.lastPlayedAt, playedAt) };
            await tx.objectStore('autoAudio').put(next);
            metadata.set(id, next);
        } else {
            if ((await tx.objectStore('downloads').get(id))?.status !== 'completed' || !await tx.objectStore('audioBlobs').count(id)) {
                await tx.done; return;
            }
            await tx.objectStore('autoAudio').delete(id);
            metadata.delete(id);
        }
        await settings.put({ key: META_KEY, value: [...metadata.values()], updatedAt: Date.now() });
        await tx.done;
        if (playedAt === undefined) this.metadata.delete(id);
        else if (this.metadata.has(id)) this.metadata.set(id, metadata.get(id)!);
    }
    private emit() { window.dispatchEvent(new Event('sonora:cache-changed')); }
    async stats() {
        await this.ready;
        while (this.admission) await this.admission;
        const prepared = [...this.metadata.values()].filter(meta => this.usablePrefix(meta.trackId));
        return { bytes: prepared.reduce((n, r) => n + r.size, 0), count: prepared.length, gb: this.limit / GB,
            queued: new Set([...this.jobs.keys(), ...this.searchJobs.keys()]).size, working: this.active.size, error: this.lastError, failed: this.failed.size };
    }
    async setLimit(gb: number) {
        if (!Number.isFinite(gb) || gb < 0 || gb > 100) throw Error('Choose between 0 and 100 GB');
        await this.ready;
        const change = this.writes.then(async () => {
            this.limit = gb * GB;
            if (gb) {
                await dbService.setSetting(LIMIT_KEY, gb);
                await this.commitReceipts();
            } else {
                this.cancelPending();
                await this.clearReceipts(true);
            }
        });
        this.writes = change.catch(() => {});
        await change;
        this.settingsChannel?.postMessage('changed');
        this.emit();
        if (this.limit) void this.pump();
    }
    private async reloadSettings() {
        await this.ready;
        const reload = this.writes.then(async () => {
            const tx = (await getDB()).transaction('settings');
            const limit = ((await tx.store.get(LIMIT_KEY))?.value ?? 2) * GB;
            const clearVersion = (await tx.store.get(CLEAR_KEY))?.value ?? 0;
            const cleared = clearVersion !== this.clearVersion;
            const metadata = cleared ? this.readMetadata((await tx.store.get(META_KEY))?.value) : this.metadata;
            await tx.done;
            if (!cleared && limit === this.limit) return;
            this.limit = limit;
            this.clearVersion = clearVersion;
            if (cleared || !limit) {
                this.cancelPending();
                this.metadata = limit ? metadata : new Map();
            }
            this.emit();
        });
        this.writes = reload.catch(() => {});
        await reload;
        if (this.limit) void this.pump();
    }
    private usablePrefix(id: string, record = this.metadata.get(id)) {
        const generation = getConnectionState().audioCacheGeneration;
        if (generation && !record?.asset?.startsWith(generation + '.')) return;
        return record?.asset && record.expires && record.expires > Date.now() ? record : undefined;
    }
    async played(track: Track) {
        this.current = track.id;
        this.jobs.delete(track.id);
        this.searchJobs.delete(track.id);
        const playedAt = Date.now();
        this.playedAt.set(track.id, playedAt);
        await dbService.saveTracks([track]);
        window.dispatchEvent(new CustomEvent('sonora:played-track-saved', { detail: track }));
        await this.ready;
        const touch = this.writes.then(() => {
            if (this.metadata.has(track.id)) return this.updateReceipt(track.id, playedAt);
        });
        this.writes = touch.catch(() => {});
        await touch;
    }
    setNext(track?: Track) {
        const id = track?.id ?? '';
        if (id === this.nextId) return;
        if (this.jobs.get(this.nextId)?.priority === 0) this.jobs.delete(this.nextId);
        this.nextId = id;
        if (track) this.enqueue([track], 0);
    }

    enqueue(tracks: Track[], priority = 20_000) {
        if (!this.limit) return;
        let added = false;
        for (const track of tracks) {
            if (isYoutubeTrack(track) && track.id !== this.current && (!this.attempted.has(track.id) || (priority === 0 && !this.usablePrefix(track.id)) || (this.metadata.has(track.id) && !this.usablePrefix(track.id)))) {
                const previous = this.jobs.get(track.id);
                this.jobs.set(track.id, { track, priority: Math.min(priority, previous?.priority ?? priority) });
                added = true;
            }
        }
        if (added) this.scheduleAdmission();
    }
    private hintedAt = new Map<string, number>();
    private hintSpends: number[] = [];

    /**
     * Touch-down on a track row (web/PWA): fire the prefix warm directly,
     * bypassing the admission queue, so resolve + section-0 encode overlap
     * the tap instead of starting after it. Rationed like the IPA play
     * hints; the server-side cache is the point, the receipt is ignored.
     */
    hintTrack(track: Track) {
        if (LOCAL_ONLY || !this.limit || !isServerOnline()) return;
        if (!isYoutubeTrack(track) || track.id === this.current || this.usablePrefix(track.id)) return;
        const videoId = youtubeVideoId(track);
        if (!/^[\w-]{11}$/.test(videoId)) return;
        const now = Date.now();
        const last = this.hintedAt.get(track.id);
        if (last && now - last < 10 * 60_000) return;
        this.hintSpends = this.hintSpends.filter(at => at > now - 60_000);
        if (this.hintSpends.length >= 6) return;
        this.hintSpends.push(now);
        this.hintedAt.set(track.id, now);
        void fetch('/api/ytmusic/prefix/' + videoId + '?seconds=5', {
            cache: 'no-store', priority: 'low', signal: AbortSignal.timeout(25_000),
        }).then(response => response.body?.cancel()).catch(() => {});
    }

    enqueueSearch(tracks: Track[], signal: AbortSignal) {
        if (!this.limit || signal.aborted) return;
        // Warm the top few results: the tap usually lands on one of them,
        // and a warmed prefix turns a cold multi-second start into a hit.
        const found = tracks.filter(track => isYoutubeTrack(track) && /^[\w-]{11}$/.test(youtubeVideoId(track))
            && track.id !== this.current && !this.usablePrefix(track.id)).slice(0, 3);
        if (!found.length) return;
        for (const track of found) this.searchJobs.set(track.id, { track, signal });
        signal.addEventListener('abort', () => {
            for (const [id, job] of this.searchJobs) if (job.signal === signal) this.searchJobs.delete(id);
        }, { once: true });
        this.scheduleAdmission();
    }

    private scheduleAdmission() {
        if (!this.admission) {
            const pending = this.excludeOfflineSongs(this.generation).catch(() => {}).finally(() => {
                if (this.admission !== pending) return;
                this.admission = undefined;
                this.emit();
            });
            this.admission = pending;
        }
        void this.pump();
    }

    private async excludeOfflineSongs(generation: number) {
        await this.ready;
        if (generation !== this.generation || !this.limit) return;
        // Check metadata and file keys together without loading any audio blobs.
        const tx = (await getDB()).transaction(['downloads', 'audioBlobs']);
        const [completed, files] = await Promise.all([
            tx.objectStore('downloads').index('by-status').getAllKeys('completed'),
            tx.objectStore('audioBlobs').getAllKeys(),
        ]);
        await tx.done;
        if (generation !== this.generation) return;
        const stored = new Set(files);
        for (const id of completed) {
            if (!stored.has(id)) continue;
            this.jobs.delete(id);
            this.searchJobs.delete(id);
            this.failed.delete(id);
            this.active.get(id)?.abort();
        }
    }
    private async commitReceipts(incoming?: CacheMeta, signal?: AbortSignal, generation = this.generation) {
        const db = await getDB();
        const tx = db.transaction(['autoAudio', 'settings'], 'readwrite');
        const settings = tx.objectStore('settings');
        const limit = ((await settings.get(LIMIT_KEY))?.value ?? 2) * GB;
        const clearVersion = (await settings.get(CLEAR_KEY))?.value ?? 0;
        const metadata = this.readMetadata((await settings.get(META_KEY))?.value);
        const incomingSize = incoming?.size ?? 0;
        // Clear and admission share one transaction boundary across all tabs.
        if (signal?.aborted || generation !== this.generation || clearVersion !== this.clearVersion || incomingSize > limit) {
            await tx.done;
            return false;
        }
        if (incoming) metadata.delete(incoming.trackId);
        const records = [...metadata.values()].sort((a, b) => (a.lastPlayedAt - b.lastPlayedAt) || (a.cachedAt - b.cachedAt));
        let used = records.reduce((bytes, record) => bytes + record.size, 0);
        const evictions: string[] = [];
        for (const record of records) {
            const playing = record.trackId === this.current && limit > 0 && !!incoming;
            if (this.usablePrefix(record.trackId, record) && (used + incomingSize <= limit || playing)) continue;
            evictions.push(record.trackId);
            used -= record.size;
        }
        if (used + incomingSize > limit) throw Error('Cache limit reached');
        const receipts = tx.objectStore('autoAudio');
        for (const id of evictions) {
            await receipts.delete(id);
            metadata.delete(id);
        }
        if (incoming) {
            await receipts.put(incoming);
            metadata.set(incoming.trackId, incoming);
        }
        await settings.put({ key: META_KEY, value: [...metadata.values()], updatedAt: Date.now() });
        await tx.done;
        this.metadata = metadata;
        return true;
    }
    private cancelPending() {
        this.generation++;
        this.admission = undefined;
        this.jobs.clear();
        this.searchJobs.clear();
        this.attempted.clear();
        this.failed.clear();
        this.lastError = '';
        for (const controller of this.active.values()) controller.abort();
    }
    private async clearReceipts(disable = false) {
        const tx = (await getDB()).transaction(['autoAudio', 'settings'], 'readwrite');
        const settings = tx.objectStore('settings');
        const clearVersion = ((await settings.get(CLEAR_KEY))?.value ?? 0) + 1;
        const updatedAt = Date.now();
        await tx.objectStore('autoAudio').clear();
        await settings.put({ key: CLEAR_KEY, value: clearVersion, updatedAt });
        await settings.put({ key: META_KEY, value: [], updatedAt });
        if (disable) await settings.put({ key: LIMIT_KEY, value: 0, updatedAt });
        await tx.done;
        this.clearVersion = clearVersion;
        this.metadata.clear();
    }
    async clear() {
        this.cancelPending();
        // Keep new receipts queued behind the clear instead of racing its deletion.
        const clear = this.writes.then(async () => {
            await this.ready;
            await this.clearReceipts();
        });
        this.writes = clear.catch(() => {});
        await clear;
        this.settingsChannel?.postMessage('changed');
        this.emit();
    }
    private async cachePrefix(track: Track, seconds: 5 | 15, jobSignal: AbortSignal) {
        const videoId = youtubeVideoId(track);
        if (!/^[\w-]{11}$/.test(videoId)) return;
        const generation = this.generation;
        const signal = AbortSignal.any([jobSignal, AbortSignal.timeout(25_000)]);
        const response = await fetch('/api/ytmusic/prefix/' + videoId + (seconds === 5 ? '?seconds=5' : ''), {
            cache: 'no-store', signal, priority: 'low',
        });
        if (response.status === 422 || response.status === 404) { await response.body?.cancel(); return; }
        const asset = response.headers.get('X-Audio-Asset');
        const expires = Number(response.headers.get('X-Audio-Expires'));
        const size = Number(response.headers.get('X-Audio-Prefix-Bytes'));
        if (response.status !== 204 || !asset || !Number.isFinite(expires) || expires <= Date.now()
            || !Number.isSafeInteger(size) || size <= 0 || size > MAX_PREFIX) {
            await response.body?.cancel();
            throw new Error('Invalid audio prefix receipt');
        }
        const saved = this.writes.then(async () => {
            if (signal.aborted || !this.limit || generation !== this.generation || size > this.limit) return;
            const db = await getDB();
            if ((await db.get('downloads', track.id))?.status === 'completed' && await dbService.hasAudioBlob(track.id)) return;
            const meta = { trackId: track.id, size, cachedAt: Date.now(), lastPlayedAt: this.playedAt.get(track.id) || 0, asset, expires };
            if (await this.commitReceipts(meta, signal, generation)) void cacheArtwork(track);
        });
        this.writes = saved.catch(() => {});
        await saved;
    }

    private async runJob(track: Track, controller: AbortController, searchSignal?: AbortSignal) {
        const signal = searchSignal ? AbortSignal.any([controller.signal, searchSignal]) : controller.signal;
        try {
            const downloaded = (await dbService.getDownloadState(track.id))?.status === 'completed'
                && await dbService.hasAudioBlob(track.id);
            if (downloaded || this.usablePrefix(track.id)) {
                this.failed.delete(track.id);
                return;
            }
            if (!this.limit || track.id === this.current || signal.aborted) return;
            if (!searchSignal) this.attempted.add(track.id);
            await this.cachePrefix(track, searchSignal ? 5 : 15, signal);
            this.failed.delete(track.id);
        } catch (error) {
            if (searchSignal || signal.aborted || (error as Error)?.name === 'AbortError') return;
            this.failed.set(track.id, track);
            this.lastError = error instanceof Error ? error.message : 'Audio precache failed';
        } finally {
            this.active.delete(track.id);
            this.activeJobs.delete(track.id);
            this.emit();
            void this.pump();
        }
    }

    private async pump() {
        if (LOCAL_ONLY) return; // prefix cache dropped in local-only; native player buffers
        await this.ready;
        while (this.admission) await this.admission;
        while (this.active.size < 2 && this.limit && isServerOnline() && !playbackPriorityTrack()) {
            let searchJob: { track: Track; signal: AbortSignal } | undefined;
            for (const pending of this.searchJobs.values()) {
                if (!this.active.has(pending.track.id)) { searchJob = pending; break; }
            }
            let backgroundJob: { track: Track; priority: number } | undefined;
            for (const pending of this.jobs.values()) {
                if (this.active.has(pending.track.id)) continue;
                if (!backgroundJob || pending.priority < backgroundJob.priority) backgroundJob = pending;
                if (backgroundJob.priority === 0) break;
            }
            const urgent = backgroundJob?.priority === 0;
            if (urgent) searchJob = undefined;
            const job = searchJob ?? backgroundJob;
            if (!job) return;
            const { track } = job;
            if (searchJob) this.searchJobs.delete(track.id);
            else this.jobs.delete(track.id);

            const controller = new AbortController();
            this.active.set(track.id, controller);
            this.activeJobs.set(track.id, { track, priority: searchJob ? 1 : (backgroundJob?.priority ?? 20_000), searchSignal: searchJob?.signal });
            void this.runJob(track, controller, searchJob?.signal);
        }
    }
}
export const audioCache = new AudioCache();
