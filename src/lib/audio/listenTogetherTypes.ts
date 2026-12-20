import type {Track} from '../../types/index.js';

export type Listener = {id: string; name: string; busy?: boolean};
export type ListeningRoom = {
  id: string;
  leader: string;
  members: Listener[];
  ready: string[];
  phase: 'paused' | 'buffering' | 'playing';
  key: string;
  track: Track | null;
  position: number;
  startsAt: number;
  handoff?: Track[];
};
export type TogetherView = {
  serverNow: number;
  self: string;
  online: Listener[];
  invitations: {id: string; from: Listener}[];
  invited: string[];
  room: ListeningRoom | null;
};
export type TogetherAction =
  | {action: 'poll' | 'leave'}
  | {action: 'invite' | 'remove'; target: string}
  | {action: 'lead'; target: string; queue?: Track[]}
  | {action: 'accept' | 'decline'; invitation: string}
  | {action: 'prepare' | 'pause'; room: string; key: string; track: Track | null; position: number}
  | {action: 'ready' | 'stall'; room: string; key: string; position?: number};
