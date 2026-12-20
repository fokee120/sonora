import type { ListeningCheckpoint } from './recapListening.js';
import type { QueueItem, QueueSource, RepeatMode, Track } from '../../types/index.js';

export type SharedSnapshot = {
  track: Track | null;
  queue: Track[];
  items?: QueueItem[];
  manualBase?: QueueItem[] | null;
  queueIndex?: number;
  playlistId?: string | null;
  playlistProfileId?: string | null;
  duration?: number;
  position: number;
  sampledAt?: number;
  playing: boolean;
  loading?: boolean;
  error?: string | null;
  shuffle?: boolean;
  repeatMode?: RepeatMode;
  positionRevision?: number;
  listening?: ListeningCheckpoint;
};

export type PlaybackCommand =
  | { action: 'play' | 'pause' | 'next' | 'shuffle' | 'repeat' | 'clearQueue' }
  | { action: 'previous'; skipCurrent?: boolean }
  | { action: 'seek'; position: number }
  | { action: 'track'; track: Track; queue: Track[]; shuffle?: boolean }
  | { action: 'playlist'; id: string; tracks: Track[]; shuffle: boolean; startTrack?: Track; profileId?: string }
  | { action: 'playlistOrder'; id: string; tracks: Track[] }
  | { action: 'setQueue'; tracks: Track[]; activeTrack?: Track }
  | { action: 'removeQueue'; queueId: string }
  | { action: 'repeatMode'; mode: RepeatMode }
  | { action: 'queue'; track: Track; source?: QueueSource; next?: boolean }
  | { action: 'transfer'; target: string };

export type DeliveredCommand = PlaybackCommand & { sequence: number };
export type PlaybackDevice = { id: string; name: string; active: boolean };
export type PlaybackView = {
  instance: string;
  revision: number;
  epoch: number;
  serverNow: number;
  enabled: boolean;
  owner: string | null;
  leaseMs: number;
  revoked: boolean;
  devices: PlaybackDevice[];
  snapshot: SharedSnapshot | null;
  queueRevision: number;
  applied: number;
  ownerStateSequence?: number;
  receipt?: { requestId: string; sequence: number };
  commands: DeliveredCommand[];
};
