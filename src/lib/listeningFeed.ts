import type { Track } from '../types/index.js';

export interface ListeningAuthor {
  id: string;
  name: string;
  picture?: string;
}
export interface ListeningPost {
  id: string;
  author: ListeningAuthor;
  playedAt: number;
  track: Track;
  previewable: boolean;
  likes: number;
  liked: boolean;
  reactions?: Partial<Record<ListeningReaction, number>>;
  reaction?: ListeningReaction | null;
  stamps?: ListeningStamp[];
  comments: number;
}
export interface ListeningComment {
  id: string;
  author: ListeningAuthor;
  text: string;
  createdAt: number;
}

export const listeningReactions = [
  {id:'heart', label:'Love', symbol:'❤️'},
  {id:'fire', label:'Fire', symbol:'🔥'},
  {id:'repeat', label:'On repeat', symbol:'🔁'},
  {id:'surprised', label:'Surprised', symbol:'😮'},
  {id:'emotional', label:'In my feelings', symbol:'🥹'},
  {id:'dance', label:'Dance', symbol:'🕺'},
  {id:'headphones', label:'Listening', symbol:'🎧'},
  {id:'sparkles', label:'Sparkles', symbol:'✨'},
] as const;

export type ListeningReaction = typeof listeningReactions[number]['id'];

export function isListeningReaction(value: unknown): value is ListeningReaction {
  return listeningReactions.some(reaction => reaction.id === value);
}

export interface ListeningStamp {
  id: string;
  reaction: ListeningReaction;
  author: ListeningAuthor;
  mine: boolean;
  x: number;
  y: number;
  rotation: number;
}
