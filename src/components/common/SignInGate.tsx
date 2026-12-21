import React, { useEffect } from 'react';
import { Clock3, LockKeyhole, RefreshCw } from 'lucide-react';
import { useNetworkMonitor } from '../../hooks/useNetworkState.js';
import { useCloudAccount, initializeCloudAccount, hasAccountAccess, refreshCloudSession, signOutCloud } from '../../lib/cloudAccount.js';
import { AccountCard } from '../settings/AccountCard.js';
import { LOCAL_ONLY } from '../../lib/localOnly.js';

export function SignInGate({ children }: { children: React.ReactNode }) {
  const account = useCloudAccount();
  useNetworkMonitor();
  useEffect(() => initializeCloudAccount(), []);

  // Local-only (iOS IPA): no sign-in exists; never gate on session state.
  if (LOCAL_ONLY || hasAccountAccess()) return <>{children}</>;
  if (!account.ready) return <main className="min-h-dvh bg-[var(--bg)]" aria-busy="true">
    <p className="sr-only" role="status">Opening Sonora…</p>
  </main>;

  const restricted = account.access === 'pending' || account.access === 'blocked';
  const pending = account.access === 'pending';
  const AccessIcon = pending ? Clock3 : LockKeyhole;

  return <main className="signin-page">
    <div className="signin-identity">
      <span className="eyebrow">SONORA</span>
      <h1>Your music.<br/>Your world.</h1>
      <p>A place for everything you love listening to.</p>
    </div>
    <div className="signin-panel">
      {restricted ? <section className="signin-access">
        <span className="signin-access-icon"><AccessIcon size={24} aria-hidden="true"/></span>
        <h2>{pending ? 'You’re on the waitlist' : 'Access blocked'}</h2>
        <p>{pending ? 'The Sonora owner needs to approve your Google account before you can start listening.' : 'The Sonora owner has blocked access for this account or connection.'}</p>
        {account.profile?.email && <p className="signin-access-email">{account.profile.email}</p>}
        {account.status && <p role="status">{account.status}</p>}
        <div className="account-actions">
          <button className="action-button" onClick={() => void refreshCloudSession()} disabled={account.busy}><RefreshCw size={16}/>Check status</button>
          <button className="text-button" onClick={() => void signOutCloud()} disabled={account.busy}>Sign out</button>
        </div>
      </section> : <>
        {account.sessionUnavailable ? <>
          <h2>Waiting for Sonora</h2>
          <p role="status">We couldn’t check your account. Try again when the server is reachable.</p>
        </> : <>
          <h2>Welcome to Sonora</h2>
          <p>Sign in with Google to continue. New accounts need the owner’s approval.</p>
          <AccountCard/>
        </>}
        <button className="text-button" onClick={() => void refreshCloudSession()}>Check connection again</button>
      </>}
      <small>Your playlists follow your account. Downloads stay on this device.</small>
    </div>
  </main>;
}

