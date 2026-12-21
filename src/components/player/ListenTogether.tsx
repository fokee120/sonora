import {useState, useSyncExternalStore} from 'react';
import {AudioLines, Check, Crown, Headphones, LoaderCircle, Users, X} from 'lucide-react';
import {Overlay} from '../common/Overlay.js';
import {listenTogetherAction, retryTogether, useListenTogether} from '../../lib/listenTogether.js';
import {useCloudAccount} from '../../lib/cloudAccount.js';
import {useServerOnline} from '../../hooks/useNetworkState.js';
import {usePlayer} from '../../hooks/usePlayer.js';
import type {TogetherAction} from '../../lib/audio/listenTogetherTypes.js';
import './listen-together.css';
import {useServerFeatures} from '../../lib/serverSync.js';

let open = false;
const listeners = new Set<() => void>();
const setOpen = (next: boolean) => { open = next; listeners.forEach(listener => listener()); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export function ListenTogetherButton({labelled, mobileOnly, activeOnly}: {
  labelled?: boolean; mobileOnly?: boolean; activeOnly?: boolean;
}) {
  const state = useListenTogether();
  const account = useCloudAccount();
  const serverFeatures = useServerFeatures();
  const online = useServerOnline();
  // Hooks above must stay unconditional: serverFeatures flips when the PC
  // server connects/disconnects, and a hook after this return crashed the
  // app with React #310 on Connect (v1.1.0).
  if (!serverFeatures) return null;
  if ((!online && !state?.room) || !account.authenticated || (activeOnly && !state?.room && !state?.invitations.length)) return null;
  const invites = state?.invitations.length || 0;
  return <button type="button" className={labelled ? 'action-button together-launch' : 'player-icon together-launch'}
    data-active={!!state?.room || undefined} data-mobile-only={mobileOnly || undefined}
    aria-label={invites ? 'Listen Together, ' + invites + ' pending invitations' : 'Listen Together'}
    title="Listen Together" aria-haspopup="dialog" onClick={() => setOpen(true)}>
    {state?.room ? <AudioLines size={19}/> : <Users size={19}/>}
    {labelled && <span>Listen Together</span>}
    {invites > 0 && <i className="together-dot" aria-hidden="true"/>}
  </button>;
}

export function ListenTogetherPanel() {
  const shown = useSyncExternalStore(subscribe, () => open);
  const serverFeatures = useServerFeatures();
  const state = useListenTogether();
  const player = usePlayer({progress: false, subscribeQueue: false});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Early return only after every hook (see ListenTogetherButton).
  if (!serverFeatures) return null;
  const room = state?.room;
  const leader = !!room && room.leader === state?.self;
  const online = state?.online ?? [];
  const canInvite = !room || leader;
  const ready = room?.ready.includes(state?.self ?? '');
  const people = online.filter(person => !room?.members.some(member => member.id === person.id));
  async function submit(action: TogetherAction) {
    setBusy(true);
    setError('');
    try { await listenTogetherAction(action); }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'Couldn’t update the session.'); }
    finally { setBusy(false); }
  }

  return <Overlay isOpen={shown} onClose={() => {setOpen(false); setError('');}} label="Listen Together" variant="picker">
    <section className="together-panel">
      <header className="together-header">
        <span className="together-avatar"><Headphones size={23}/></span>
        <div><h2>Listen Together</h2><p>{room ? (leader ? 'You lead playback' : 'Following ' + room.members.find(member => member.id === room.leader)?.name) : 'Invite someone to share playback'}</p></div>
        <button className="player-icon" aria-label="Close Listen Together" onClick={() => {setOpen(false); setError('');}}><X size={21}/></button>
      </header>
      {error && <p className="together-error" role="alert">{error}</p>}
      {!!state?.invitations.length && <section aria-label="Invitations" className="together-list">
        <h3>Invitations</h3>
        {state.invitations.map(invite => <div className="together-row" key={invite.id}>
          <strong>{invite.from.name}</strong>
          <button className="text-button" disabled={busy} onClick={() => void submit({action:'decline', invitation:invite.id})}>Decline</button>
          <button className="action-button" disabled={busy || !!room} onClick={() => void submit({action:'accept', invitation:invite.id})}>Join</button>
        </div>)}
      </section>}
      {room && <section aria-label="Current session" className="together-list">
        <div className="together-status" role="status">
          {room.phase === 'buffering' ? <LoaderCircle size={18} className="animate-spin"/> : <AudioLines size={18}/>}
          <div><strong>{room.track?.title || 'Waiting for a song'}</strong>
            <p>{room.phase === 'buffering' ? 'Buffering · ' + room.ready.length + ' of ' + room.members.length + ' ready'
              : room.phase === 'playing' ? room.track?.artist || 'Playing together' : 'Playback paused'}</p></div>
          </div>
        {room.phase === 'buffering' && !ready && player.error && <button className="action-button" onClick={retryTogether}>Retry audio on this device</button>}
        <h3>Session members</h3>
        {room.members.map(member => <div className="together-row" key={member.id}>
          <span className="together-avatar" aria-hidden="true">{[...member.name][0]?.toUpperCase()}</span>
          <div><strong>{member.name}{member.id === state?.self && ' (you)'}</strong>
            <small>{member.id === room.leader ? 'Leader' : room.phase === 'buffering' ? (room.ready.includes(member.id) ? 'Ready' : 'Buffering') : 'Listener'}</small></div>
          {member.id === room.leader && <Crown size={17} aria-hidden="true"/>}
          {leader && member.id !== state?.self && <>
            <button className="text-button" disabled={busy} onClick={() => void submit({action:'lead', target:member.id})}>Make leader</button>
            <button className="player-icon" title={'Remove ' + member.name} aria-label={'Remove ' + member.name}
              disabled={busy} onClick={() => void submit({action:'remove', target:member.id})}><X size={17}/></button>
          </>}
        </div>)}
        <button className="action-button together-leave" disabled={busy} onClick={() => void submit({action:'leave'})}>
          {leader ? 'End session' : 'Leave session'}
        </button>
      </section>}
      <section aria-label="Online listeners" className="together-list">
        <h3>Online now <span>{online.length}</span></h3>
        {people.map(person => <div className="together-row" key={person.id}>
          <span className="together-avatar" aria-hidden="true">{[...person.name][0]?.toUpperCase()}</span>
          <strong>{person.name}</strong>
          {person.busy ? <span className="together-invited">In a session</span> : canInvite && (state?.invited.includes(person.id) ? <span className="together-invited"><Check size={15}/> Invited</span> :
            <button className="action-button" disabled={busy} onClick={() => void submit({action:'invite', target:person.id})}>Invite</button>)}
        </div>)}
        {!people.length && <p className="together-empty">{state ? (room ? 'No other listeners are available.' : 'No other listeners are online.') : 'Checking who’s online…'}</p>}
      </section>
    </section>
  </Overlay>;
}
