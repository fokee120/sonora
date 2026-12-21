import { accountSnapshot, hasAccountAccess } from './cloudAccount.js';

type Entry = { value?: unknown; until: number; pending?: Promise<unknown> };
const entries = new Map<string, Entry>();
const key = (viewer: string, resource: string) => JSON.stringify([viewer, resource]);
let currentViewer: string | undefined;
const viewer = () => { const uid = hasAccountAccess() ? accountSnapshot().profile?.uid : undefined; return uid === 'guest' ? undefined : uid; };
window.addEventListener('sonora:account-access', () => {
  const next = viewer();
  if (currentViewer !== next) entries.clear();
  currentViewer = next;
});

export function getProfileResource<T>(owner: string | undefined, resource: string): T | undefined {
  if (!owner || viewer() !== owner) return;
  const entry = entries.get(key(owner, resource));
  if (entry && performance.now() < entry.until) return entry.value as T;
}

export function invalidateProfileResource(owner: string, resource: string) {
  entries.delete(key(owner, resource));
}

export function loadProfileResource<T>(owner: string, resource: string, lifetime = 45000): Promise<T> {
  const cached = getProfileResource<T>(owner, resource);
  if (cached !== undefined) return Promise.resolve(cached);
  const id = key(owner, resource);
  const existing = entries.get(id);
  if (existing?.pending) return existing.pending as Promise<T>;
  const entry: Entry = { until: 0 };
  const pending = fetch('/api/account/' + resource, { cache: 'no-store', signal: AbortSignal.timeout(8000) }).then(async response => {
    if (!response.ok) throw Error('Couldn’t load this part of the profile. Please try again.');
    const value: T = await response.json();
    if (viewer() === owner && entries.get(id) === entry) {
      entry.value = value;
      entry.until = performance.now() + lifetime;
    }
    return value;
  }).finally(() => {
    if (entries.get(id) !== entry) return;
    entry.pending = undefined;
    if (!entry.until) entries.delete(id);
    for (const [id, item] of entries) {
      if (!item.pending && (item.until <= performance.now() || entries.size > 32)) entries.delete(id);
    }
  });
  entry.pending = pending;
  entries.set(id, entry);
  return pending;
}

export const profileAvatarResource = (id: string) => 'profile/' + encodeURIComponent(id) + '?summary=avatar';
export const profileSummaryResource = (id: string) => 'profile/' + encodeURIComponent(id) + '?summary=1';
export const profilePlaylistResource = (id: string, playlistId: string) =>
  'profile/' + encodeURIComponent(id) + '?playlist=' + encodeURIComponent(playlistId);
