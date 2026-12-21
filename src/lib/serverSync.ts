import { useSyncExternalStore } from 'react';
import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';
import { LOCAL_ONLY } from './localOnly.js';
import { httpRequest, isNativeTransport } from './innertube/transport.js';

/**
 * PC-server sync for the local-only (iOS IPA) build.
 *
 * The app stays server-free for catalog/playback/downloads. When the user
 * connects it to their own Sonora server with a token, only account/social
 * API calls are rerouted there (see installServerSyncFetchShim): library
 * sync, people/followers, listening activity, weekly recap, presence and
 * Listen Together. Audio is never streamed or downloaded from the server.
 *
 * Auth: the token is sent both as the `sonora_session` cookie (what the
 * current server reads) and as `Authorization: Bearer` (for the device-token
 * endpoint). Disconnecting only forgets the token locally — it must NEVER
 * call /api/account/logout, which deletes the session server-side and could
 * sign the user's PC browser out.
 */

export const DEFAULT_SERVER_URL = 'https://enzo-pc.tail1214fa.ts.net:8443';

export type ServerProfile = { uid: string; email?: string; displayName?: string; photoURL?: string };
export type ServerSyncStatus = 'disconnected' | 'connecting' | 'connected' | 'error';
export type ServerSyncState = {
  status: ServerSyncStatus;
  /** Configured server base URL (no trailing slash), or the default. */
  url: string;
  /** A token is stored (never exposed to the UI). */
  hasToken: boolean;
  profile: ServerProfile | null;
  lastSyncAt: number | null;
  error: string;
};

type ServerConfig = { url: string; token: string };

const STORAGE_KEY = 'sonora:server-sync:v1';
const SYNCED_AT_KEY = 'sonora:server-sync:last-sync-at';

/** Account/social prefixes rerouted to the PC server. Everything else —
 *  /api/ytmusic, /api/podcasts, /api/playback, streams, downloads, lyrics,
 *  AI — is never rerouted; playback stays on-device. */
const REMOTE_PREFIXES = ['/api/account/', '/api/presence', '/api/listen-together', '/api/theme-studio/'];

let config: ServerConfig | null = null;
let state: ServerSyncState = {
  status: 'disconnected', url: DEFAULT_SERVER_URL, hasToken: false,
  profile: null, lastSyncAt: null, error: '',
};
const listeners = new Set<() => void>();
const emit = (patch: Partial<ServerSyncState>) => {
  state = { ...state, ...patch };
  for (const fn of listeners) fn();
};

export const useServerSync = () => useSyncExternalStore(
  fn => { listeners.add(fn); return () => { listeners.delete(fn); }; },
  () => state,
);
export const serverSyncSnapshot = () => state;
export const subscribeServerSync = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
/** A server is configured (token stored), whatever the last attempt did. */
export const hasServerConfig = () => config !== null;
/**
 * Social/account features are available: always in the web build (same-origin
 * server), in the local-only build only once a PC server is connected.
 */
export const serverFeaturesEnabled = () => !LOCAL_ONLY || config !== null;
export const useServerFeatures = () => useSyncExternalStore(
  fn => { listeners.add(fn); return () => { listeners.delete(fn); }; },
  serverFeaturesEnabled,
);

export function normalizeServerUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, '');
  if (!trimmed) throw Error('Enter your server address.');
  let parsed: URL;
  try { parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : 'https://' + trimmed); }
  catch { throw Error('That server address doesn’t look right.'); }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw Error('Server address must start with https://');
  return (parsed.origin + parsed.pathname).replace(/\/+$/, '');
}

// --- Persistence -----------------------------------------------------------
// localStorage is read synchronously at boot (so the account owner is known
// before the guest session can stash/swap libraries) and mirrored to
// Capacitor Preferences on native, which survives WKWebView storage purges.

function readLocalConfig(): ServerConfig | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (typeof parsed?.url === 'string' && typeof parsed?.token === 'string' && parsed.token) {
      return { url: normalizeServerUrl(parsed.url), token: parsed.token };
    }
  } catch { /* corrupt config is treated as disconnected */ }
  return null;
}

function persistConfig(next: ServerConfig | null) {
  try {
    if (next) localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    else localStorage.removeItem(STORAGE_KEY);
  } catch { /* Preferences below is the durable copy on native */ }
  if (Capacitor.isNativePlatform()) {
    void (next
      ? Preferences.set({ key: STORAGE_KEY, value: JSON.stringify(next) })
      : Preferences.remove({ key: STORAGE_KEY })).catch(() => {});
  }
}

let hydrated = false;
function hydrateFromPreferences() {
  if (hydrated || !Capacitor.isNativePlatform()) return;
  hydrated = true;
  void Preferences.get({ key: STORAGE_KEY }).then(({ value }) => {
    if (!value) return;
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed?.url !== 'string' || typeof parsed?.token !== 'string' || !parsed.token) return;
      const restored = { url: normalizeServerUrl(parsed.url), token: parsed.token };
      if (config?.url === restored.url && config?.token === restored.token) return;
      // Web-view storage was purged (or is stale): Preferences wins.
      config = restored;
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(restored)); } catch {}
      emit({ status: 'connecting', url: restored.url, hasToken: true, error: '' });
    } catch { /* ignore corrupt Preferences value */ }
  }).catch(() => {});
}

if (LOCAL_ONLY && typeof localStorage !== 'undefined') {
  config = readLocalConfig();
  let lastSyncAt: number | null = null;
  try {
    const raw = Number(localStorage.getItem(SYNCED_AT_KEY));
    if (Number.isFinite(raw) && raw > 0) lastSyncAt = raw;
  } catch {}
  if (config) state = { ...state, status: 'connecting', url: config.url, hasToken: true, lastSyncAt };
  else state = { ...state, lastSyncAt };
  hydrateFromPreferences();
}

export function markServerSyncSuccess() {
  if (!config) return;
  const now = Date.now();
  try { localStorage.setItem(SYNCED_AT_KEY, String(now)); } catch {}
  if (state.status !== 'connected' || !state.lastSyncAt || now - state.lastSyncAt > 1000) {
    emit({ status: 'connected', lastSyncAt: now, error: '' });
  }
}

export function noteServerProfile(profile: ServerProfile | null) {
  if (config && profile) emit({ profile, status: state.status === 'error' ? 'connected' : state.status });
}

export function noteServerSyncError(error: string) {
  if (config) emit({ status: 'error', error });
}

// --- Remote transport --------------------------------------------------------

const nativeFetch = typeof fetch !== 'undefined' ? fetch.bind(globalThis) : undefined;

function remoteHeaders(cfg: ServerConfig, init?: RequestInit): Record<string, string> {
  const headers: Record<string, string> = {};
  new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
  // The server's POST origin allowlist contains its public origin; native
  // HTTP can set Origin exactly, which is what makes this work from the app.
  headers['Origin'] = new URL(cfg.url).origin;
  headers['Cookie'] = 'sonora_session=' + cfg.token;
  headers['Authorization'] = 'Bearer ' + cfg.token;
  return headers;
}

function toResponse(status: number, text: string, headers: Record<string, string>): Response {
  const clean = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    // Content-Encoding/Length describe the wire body Capacitor already decoded.
    if (!/^(content-encoding|content-length|transfer-encoding)$/i.test(key)) clean.set(key, value);
  }
  const nullBody = status === 204 || status === 205 || status === 304;
  return new Response(nullBody ? null : text, { status, headers: clean });
}

/**
 * Fetch an account/social path from the configured PC server. Returns a real
 * Response. Throws only on transport failure / abort, like fetch.
 */
export async function remoteFetch(path: string, init: RequestInit = {}, cfg: ServerConfig | null = config): Promise<Response> {
  if (!cfg) throw Error('No Sonora server is connected.');
  const url = cfg.url + (path.startsWith('/') ? path : '/' + path);
  const method = (init.method || 'GET').toUpperCase();
  const headers = remoteHeaders(cfg, init);
  const body = init.body;
  if (body !== undefined && body !== null && typeof body !== 'string') {
    // Callers in the rerouted prefixes only send JSON strings; anything else
    // is serialized rather than silently dropped.
    if (!headers['content-type'] && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  }
  const data = body === undefined || body === null ? undefined
    : typeof body === 'string' ? body : JSON.stringify(body);

  if (isNativeTransport()) {
    const result = await httpRequest<string>({
      url, method, headers, data, responseType: 'text',
      timeoutMs: 20000, signal: init.signal ?? undefined,
    });
    return toResponse(result.status, typeof result.data === 'string' ? result.data : JSON.stringify(result.data ?? ''), result.headers);
  }
  // Web/dev (and the protocol test): plain fetch. Cookie/Origin are forbidden
  // headers in a browser and get dropped there; on device the native path
  // above sets them. Node's fetch sends them as given.
  if (!nativeFetch) throw Error('fetch is unavailable');
  return nativeFetch(url, { method, headers, body: data, signal: init.signal ?? undefined });
}

async function fetchSession(cfg: ServerConfig): Promise<{ profile: ServerProfile; expiresAt: number; access?: string }> {
  let response: Response;
  try {
    response = await remoteFetch('/api/account/session', { signal: AbortSignal.timeout(12000) }, cfg);
  } catch {
    throw Error('Couldn’t reach that server. Check the address and that your PC Sonora is running.');
  }
  if (!response.ok) throw Error('The server answered with an error (' + response.status + ').');
  const data = await response.json().catch(() => null);
  if (!data?.profile?.uid) throw Error('That token wasn’t accepted. Copy a fresh one from your PC Sonora.');
  if (data.access === 'pending') throw Error('This account is still waiting for approval on the server.');
  if (data.access === 'blocked') throw Error('This account is blocked on the server.');
  if (data.access !== undefined && data.access !== null && data.access !== 'approved') {
    throw Error('That token wasn’t accepted. Copy a fresh one from your PC Sonora.');
  }
  return { profile: data.profile, expiresAt: data.expiresAt, access: data.access ?? undefined };
}

/**
 * Validate url+token against the server, persist them, and flip state to
 * connected. cloudAccount subscribes to this state and performs account
 * adoption + library merge/sync.
 */
export async function connectServer(url: string, token: string): Promise<ServerProfile> {
  const cfg = { url: normalizeServerUrl(url), token: token.trim() };
  if (!cfg.token) throw Error('Paste the token from your PC Sonora.');
  emit({ status: 'connecting', url: cfg.url, error: '' });
  try {
    const { profile } = await fetchSession(cfg);
    config = cfg;
    persistConfig(cfg);
    emit({ status: 'connected', url: cfg.url, hasToken: true, profile, error: '' });
    return profile;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Couldn’t connect.';
    emit({
      status: config ? 'connected' : 'error',
      url: config?.url ?? cfg.url, hasToken: !!config, error: message,
    });
    throw error instanceof Error ? error : Error(message);
  }
}

/**
 * Forget the token locally. Deliberately does NOT call /api/account/logout:
 * that deletes the session server-side and the token may be the PC browser's.
 * cloudAccount observes the state change and reverts to the guest library,
 * keeping everything on the device.
 */
export function disconnectServer() {
  config = null;
  persistConfig(null);
  emit({ status: 'disconnected', hasToken: false, profile: null, error: '' });
}

// --- Fetch shim --------------------------------------------------------------

function requestPath(input: RequestInfo | URL): { path: string; sameOrigin: boolean } | null {
  try {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(raw, typeof location !== 'undefined' ? location.href : 'http://localhost/');
    return { path: parsed.pathname + parsed.search, sameOrigin: typeof location === 'undefined' || parsed.origin === location.origin };
  } catch { return null; }
}

const isRemotePath = (pathname: string) =>
  REMOTE_PREFIXES.some(prefix => pathname === prefix.replace(/\/$/, '') || pathname.startsWith(prefix));

let shimInstalled = false;
/**
 * LOCAL_ONLY only: reroute account/social fetches to the PC server when one
 * is connected; answer 503 {error:'not_connected'} when none is (callers
 * already handle failure). /api/account/logout is always a local no-op.
 * Playback/catalog/download paths are never touched.
 */
export function installServerSyncFetchShim() {
  if (!LOCAL_ONLY || shimInstalled || typeof window === 'undefined') return;
  shimInstalled = true;
  const original = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const target = requestPath(input);
    if (!target || !target.sameOrigin) return original(input, init);
    const pathname = target.path.split('?')[0];
    if (pathname === '/api/account/logout') return new Response(null, { status: 204 });
    if (!isRemotePath(pathname)) return original(input, init);
    if (!config) {
      return new Response(JSON.stringify({ error: 'not_connected' }), {
        status: 503, headers: { 'Content-Type': 'application/json' },
      });
    }
    // Preserve Request-object inputs: method/headers/body/signal.
    let merged: RequestInit = { ...init };
    if (typeof Request !== 'undefined' && input instanceof Request) {
      merged = {
        method: input.method,
        headers: input.headers,
        signal: input.signal,
        ...init,
      };
      if (merged.body === undefined && input.method !== 'GET' && input.method !== 'HEAD') {
        merged.body = await input.clone().text().catch(() => undefined);
      }
    }
    return remoteFetch(target.path, merged);
  };
}
