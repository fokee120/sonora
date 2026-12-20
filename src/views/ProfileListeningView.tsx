import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { useApp } from '../context/AppContext.js';
import { useCloudAccount } from '../lib/cloudAccount.js';
import { getProfileResource, loadProfileResource } from '../lib/profileCache.js';
import type { Track } from '../types/index.js';
import type { PlayEntry } from '../lib/recap.js';
import { RecapView } from './RecapView.js';

type Diary = { name: string; history: PlayEntry[] | null; recap: { day: number; trackId: string; track: Track; count: number }[] | null };

export function ProfileListeningView({ id, section }: { id: string; section: 'recap' | 'history' }) {
  const { navigate } = useApp();
  const { profile } = useCloudAccount();
  const viewer = profile?.uid;
  const resource = 'listening/' + encodeURIComponent(id);
  const [diary, setDiary] = useState<Diary | undefined>(() => getProfileResource(viewer, resource));
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!viewer) return;
    let active = true;
    setError('');
    setDiary(getProfileResource(viewer, resource));
    void loadProfileResource<Diary>(viewer, resource, 20000).then(value => {
      if (active) setDiary(value);
    }).catch(() => {
      if (active) setError('Couldn’t load this listening diary.');
    });
    return () => { active = false; };
  }, [viewer, resource, attempt]);
  const data = useMemo(() => {
    if (!diary || diary[section] === null) return;
    const entries = section === 'history' ? diary.history! : diary.recap!.flatMap(day =>
      Array.from({ length: day.count }, (_, index) => ({ id: day.day + ':' + day.trackId + ':' + index,
        trackId: day.trackId, track: day.track, playedAt: day.day + 43200000 })));
    return { name: diary.name, profileId: id, entries, showRecap: section === 'recap', showHistory: section === 'history' };
  }, [diary, id, section]);
  return <div className="page-stack">
    <button className="text-button self-start" onClick={() => navigate({ type: 'profile', id })}><ArrowLeft size={17}/>Back to profile</button>
    {error ? <div className="error-card" role="alert">
      <p>{error}</p>
      <button type="button" className="action-button" onClick={() => setAttempt(value => value + 1)}>Try again</button>
    </div> : data ? <RecapView shared={data}/> : diary
      ? <p role="alert">This listening diary is private.</p>
      : <p role="status">Loading listening diary…</p>}
  </div>;
}
