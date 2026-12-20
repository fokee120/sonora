export type ListeningCheckpoint = {
  id: string;
  trackId: string;
  seconds: number;
  qualifiedAt?: number;
};

export class RecapListening {
  private anchor?: { position: number; time: number };
  private writing = false;
  private saved = false;

  constructor(readonly checkpoint: ListeningCheckpoint) {}

  static start(trackId: string) {
    return new RecapListening({ id: 'listen-' + crypto.randomUUID(), trackId, seconds: 0 });
  }

  suspend() { this.anchor = undefined; }

  sample(position: number, time: number, playbackRate: number, stopping = false) {
    if (this.checkpoint.qualifiedAt !== undefined) return;
    const previous = this.anchor;
    this.anchor = stopping ? undefined : { position, time };
    if (!previous || !Number.isFinite(position) || playbackRate <= 0) return;
    const elapsed = (time - previous.time) / 1000;
    const advanced = (position - previous.position) / playbackRate;
    // A seek, stream restart or stale native event can jump the media clock.
    if (advanced > 0 && elapsed >= 0 && advanced <= elapsed + .3) this.checkpoint.seconds += advanced;
  }

  record(timestamp: number, save: (entry: ListeningCheckpoint) => Promise<void>) {
    if (this.checkpoint.seconds <= 30 || this.writing || this.saved) return false;
    this.checkpoint.qualifiedAt ??= timestamp;
    this.writing = true;
    void save(this.checkpoint).then(() => { this.saved = true; }).catch(() => {
      // Keep the same play ID when the local write needs to be retried.
    }).finally(() => { this.writing = false; });
    return true;
  }
}

export function readListeningCheckpoint(value: ListeningCheckpoint | undefined, trackId?: string): ListeningCheckpoint | undefined {
  if (!value || !trackId || value.trackId !== trackId || typeof value.id !== 'string' ||
      !/^listen-[a-f0-9-]{36}$/.test(value.id) || !Number.isFinite(value.seconds) || value.seconds < 0) return;
  return { id: value.id, trackId, seconds: value.seconds,
    qualifiedAt: value.seconds > 30 && Number.isFinite(value.qualifiedAt) && value.qualifiedAt! > 0 ? value.qualifiedAt : undefined };
}
