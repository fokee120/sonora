import type { AiAction } from './aiActions.js';
import type { CardState } from './musicAssistant.js';

export type AiTurn = { id: number; role: 'user' | 'assistant'; content: string; actions?: AiAction[]; source?: 'iris' | 'model' };
export type AiConversation = {
  id: string;
  title?: string;
  turns: AiTurn[];
  cards: Record<string, CardState>;
  updatedAt: number;
  status?: 'thinking' | 'applying';
  failure?: string;
  retry?: AiTurn;
};

export function newAiConversationId() {
  return crypto.randomUUID?.() ?? Math.random().toString(36).slice(2);
}

function readConversations(key: string): AiConversation[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(value) ? value.filter(chat => typeof chat?.id === 'string' && Array.isArray(chat.turns)
      && chat.turns.length && chat.cards && Number.isFinite(chat.updatedAt)) : [];
  } catch { return []; }
}

function newestById(chats: AiConversation[]) {
  const unique = new Map<string, AiConversation>();
  for (const chat of chats.sort((a, b) => b.updatedAt - a.updatedAt)) {
    if (!unique.has(chat.id)) unique.set(chat.id, chat);
  }
  return [...unique.values()];
}

class AiHistory {
  private readonly key: string;
  private readonly legacy: AiConversation[] = [];
  private saved: AiConversation[];
  private history: AiConversation[] = [];
  private readonly memory = new Map<string, AiConversation>();
  private readonly jobs = new Map<string, AbortController>();
  private readonly listeners = new Set<() => void>();

  constructor(uid: string) {
    this.key = 'sonora:ai-conversations:' + JSON.stringify(uid);
    const legacyPrefix = 'sonora:ai-history:' + JSON.stringify([uid]).slice(0, -1) + ',';
    try {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith(legacyPrefix)) this.legacy.push(...readConversations(key));
      }
    } catch { /* Shared history can still be used in memory. */ }
    this.saved = readConversations(this.key);
    this.publish();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getHistory = () => this.history;

  private publish() {
    this.history = newestById([...this.memory.values(), ...this.saved, ...this.legacy]);
    this.listeners.forEach(listener => listener());
  }

  reload(key: string | null) {
    if (key !== this.key && key !== null) return;
    this.saved = readConversations(this.key);
    this.publish();
  }

  update(chat: AiConversation) {
    this.memory.set(chat.id, chat);
    this.publish();
  }

  save(chat: AiConversation) {
    const turns = chat.turns.slice(-40);
    const cardKeys = new Set(turns.flatMap(turn => turn.actions?.map((_, index) => turn.id + '-' + index) ?? []));
    const cards = Object.fromEntries(Object.entries(chat.cards).filter(([id]) => cardKeys.has(id)));
    const saved = { id: chat.id, title: chat.title, turns, cards, updatedAt: chat.updatedAt };
    this.saved = newestById([saved, ...this.saved, ...readConversations(this.key)]).slice(0, 30);
    try { localStorage.setItem(this.key, JSON.stringify(this.saved)); }
    catch { /* The latest conversations remain available this session. */ }
    this.memory.delete(chat.id);
    this.publish();
  }

  begin(id: string) {
    if (this.jobs.has(id)) return;
    const controller = new AbortController();
    this.jobs.set(id, controller);
    return controller;
  }

  finish(id: string, controller: AbortController) {
    if (this.jobs.get(id) === controller) this.jobs.delete(id);
  }

  stop(chat: AiConversation) {
    const controller = this.jobs.get(chat.id);
    const thinking = this.memory.get(chat.id);
    if (!controller || thinking?.status !== 'thinking') return;
    controller.abort();
    this.jobs.delete(chat.id);
    this.update({ ...thinking, status: undefined, retry: thinking.turns.at(-1) });
  }

  resetLiveSessions() {
    for (const controller of this.jobs.values()) controller.abort();
    this.jobs.clear();
    this.memory.clear();
    this.publish();
  }
}

const histories = new Map<string, AiHistory>();

export function aiHistoryFor(uid: string) {
  let history = histories.get(uid);
  if (!history) {
    history = new AiHistory(uid);
    histories.set(uid, history);
  }
  return history;
}

window.addEventListener('storage', event => {
  for (const history of histories.values()) history.reload(event.key);
});
window.addEventListener('sonora:account-transition', event => {
  if ((event as CustomEvent).detail?.phase !== 'start') return;
  for (const history of histories.values()) history.resetLiveSessions();
});
