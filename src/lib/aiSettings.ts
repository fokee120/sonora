import { useSyncExternalStore } from 'react';
import { accountSnapshot, hasAccountAccess } from './cloudAccount.js';

export const aiProviders = {
  openrouter: { name: 'OpenRouter', website: 'https://openrouter.ai/models', keys: 'https://openrouter.ai/keys' },
  nvidia: { name: 'NVIDIA NIM', website: 'https://build.nvidia.com/explore/discover', keys: 'https://build.nvidia.com/' },
};
export type AiProvider = keyof typeof aiProviders;
type AiSettings = { enabled: boolean; provider: AiProvider; model: string; key: string; iris: boolean };
const defaults: AiSettings = { enabled: false, provider: 'openrouter', model: '', key: '', iris: false };
const legacyPreferenceKey = 'sonora:ai-preferences';
const legacySessionKey = 'sonora:ai-api-key';
const settingsKey = (uid: string) => 'sonora:ai-settings:' + JSON.stringify(uid);

function parseSettings(raw: string | null): AiSettings {
  try {
    const saved = JSON.parse(raw || '{}');
    return { enabled: saved.enabled === true, provider: saved.provider === 'nvidia' ? 'nvidia' : 'openrouter',
      model: typeof saved.model === 'string' ? saved.model : '', key: typeof saved.key === 'string' ? saved.key : '',
      iris: saved.iris === true };
  } catch { return defaults; }
}

function clearLegacyKey() {
  try { sessionStorage.removeItem(legacySessionKey); }
  catch { /* Session storage can be unavailable. */ }
}

function persist(uid: string, value: AiSettings) {
  try { localStorage.setItem(settingsKey(uid), JSON.stringify(value)); }
  catch { return false; }
  clearLegacyKey();
  return true;
}

function read(uid: string): AiSettings {
  try {
    const saved = localStorage.getItem(settingsKey(uid));
    if (saved !== null) return parseSettings(saved);
    const legacy = parseSettings(localStorage.getItem(legacyPreferenceKey));
    const key = sessionStorage.getItem(legacySessionKey) || '';
    const migrated = { ...legacy, key };
    if (key) persist(uid, migrated);
    return migrated;
  } catch { return defaults; }
}

let owner: string | undefined;
let settings = defaults;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); };
export const useAiSettings = () => useSyncExternalStore(subscribe, () => settings);
const transitions = new Set<string | undefined>();

function setSettings(value: AiSettings) {
  settings = value;
  listeners.forEach(listener => listener());
}

function selectAccount() {
  const uid = !transitions.size && hasAccountAccess() ? accountSnapshot().profile?.uid : undefined;
  if (uid === owner) return;
  owner = uid;
  setSettings(uid ? read(uid) : defaults);
}

export function updateAiSettings(patch: Partial<AiSettings>) {
  if (!owner) return false;
  const next = { ...settings, ...patch };
  if (!persist(owner, next)) return false;
  setSettings(next);
  return true;
}

window.addEventListener('sonora:account-access', selectAccount);
window.addEventListener('sonora:account-transition', event => {
  const transition = (event as CustomEvent<{ phase: string; id?: string }>).detail;
  if (transition?.phase === 'start') {
    transitions.add(transition.id);
    clearLegacyKey();
  } else if (transition?.phase === 'settled') transitions.delete(transition.id);
  selectAccount();
});
window.addEventListener('storage', event => {
  if (owner && (event.key === settingsKey(owner) || event.key === null)) setSettings(read(owner));
});
selectAccount();
