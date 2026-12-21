import React, { useState } from 'react';
import { Cloud, LogOut, RefreshCw, Server } from 'lucide-react';
import { useCloudAccount, syncCloudLibrary } from '../../lib/cloudAccount.js';
import {
  DEFAULT_SERVER_URL, connectServer, disconnectServer, useServerSync,
} from '../../lib/serverSync.js';

/**
 * Local-only build: connect the app to the user's own PC Sonora server with
 * a token (no Google sign-in in the app). Library/playlists/history/likes/
 * recap/followers/activity sync; playback and downloads stay on-device.
 */
export function ServerConnectCard() {
  const server = useServerSync();
  const account = useCloudAccount();
  const [url, setUrl] = useState(server.url || DEFAULT_SERVER_URL);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const connected = server.hasToken;
  const profile = server.profile ?? (account.profile?.uid !== 'guest' ? account.profile : null);

  async function connect() {
    setBusy(true);
    setError('');
    try {
      await connectServer(url, token);
      setToken('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Couldn’t connect.');
    } finally {
      setBusy(false);
    }
  }

  return <section className="settings-card account-card">
    <div className="section-heading">
      <div><h2>Your PC server</h2><p>Sync with Sonora on your computer.</p></div>
      <Server size={22} />
    </div>
    {connected ? <>
      <div className="account-profile">
        <span>{profile?.displayName?.slice(0, 1) || '♪'}</span>
        <div>
          <strong>{profile?.displayName || 'Connected'}</strong>
          <small>{server.url.replace(/^https?:\/\//, '')}</small>
        </div>
      </div>
      <p role="status">
        {server.status === 'error'
          ? (server.error || 'Can’t reach your server right now. Your library is saved on this device.')
          : server.lastSyncAt
            ? 'Library synced ' + new Date(server.lastSyncAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) + '. Playback and downloads stay on this phone.'
            : 'Connected. Syncing your library…'}
      </p>
      {account.status && <p role="status">{account.status}</p>}
      <div className="account-actions">
        <button className="action-button" disabled={busy} onClick={() => void syncCloudLibrary()}>
          <RefreshCw size={16} />Sync now
        </button>
        <button className="text-button" disabled={busy} onClick={() => disconnectServer()}>
          <LogOut size={16} />Disconnect
        </button>
      </div>
      <p>Disconnecting only forgets the token on this phone — it doesn’t sign you out on your PC, and your library and downloads stay here.</p>
    </> : <>
      <p>Connect to Sonora running on your PC to sync your library, playlists, likes, history, recap and friends. Songs still play and download on this phone — nothing streams from your PC.</p>
      <label>Server address
        <input className="settings-input" value={url} onChange={event => setUrl(event.target.value)}
          placeholder={DEFAULT_SERVER_URL} autoCapitalize="none" autoCorrect="off" spellCheck={false}
          inputMode="url" />
      </label>
      <label>Token
        <input className="settings-input" type="password" value={token}
          onChange={event => setToken(event.target.value)}
          placeholder="Paste your token" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
      </label>
      <p>On your PC, open Sonora Settings → “Connect iPhone app” and copy the token. No button yet? In your PC browser, copy the <code>sonora_session</code> cookie value from Sonora’s site data and paste it here.</p>
      <div className="account-actions">
        <button className="action-button" disabled={busy || !token.trim()} onClick={() => void connect()}>
          <Cloud size={16} />{busy ? 'Connecting…' : 'Connect'}
        </button>
      </div>
      {(error || server.error) && <p role="alert">{error || server.error}</p>}
    </>}
  </section>;
}
