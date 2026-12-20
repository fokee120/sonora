import React, { useState } from 'react';
import { Check, Plus } from 'lucide-react';
import { useApp } from '../../context/AppContext.js';
import { findFollowingArtist } from '../../lib/artistDiscovery.js';
import type { Artist } from '../../types/index.js';
import { notify } from './ToastHost.js';

export function ArtistFollowButton({ artist }: { artist: Artist }) {
  const { artists, setArtistFollowing } = useApp();
  const existing = findFollowingArtist(artists, artist.id, artist.name);
  const [busy, setBusy] = useState(false);

  return <button className="action-button artist-follow-button" type="button"
    aria-label={(existing ? 'Unfollow ' : 'Follow ') + artist.name}
    aria-pressed={!!existing} disabled={busy} onClick={async () => {
      setBusy(true);
      try { await setArtistFollowing(existing ?? artist, !existing); }
      catch { notify('Couldn’t update your followed artists.', true); }
      finally { setBusy(false); }
    }}>
    {existing ? <Check size={16}/> : <Plus size={16}/>}
    {existing ? 'Following' : 'Follow'}
  </button>;
}

