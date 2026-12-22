import {getConnectionState,subscribeConnection} from './serverConnection.js';
import {useSyncExternalStore} from 'react';
import {dbService,getDB,setLibraryWriteOwner} from './db.js';
import {mergePlaylistEdit} from './playlistSync.js';
import {LOCAL_ONLY} from './localOnly.js';
import {sanitizeCollections} from './librarySanitize.js';
import {hasServerConfig,markServerSyncSuccess,noteServerProfile,noteServerSyncError,disconnectServer,subscribeServerSync} from './serverSync.js';
type Collections=Record<string,Record<string,any>>;
type Profile={uid:string;email?:string;displayName?:string;photoURL?:string};
type AccountAccess='pending'|'approved'|'blocked';
type AccountState={profile:Profile|null;access?:AccountAccess;clientId:string;nonce:string;status:string;busy:boolean;ready:boolean;authenticated:boolean;offlineUntil?:number;sessionUnavailable?:boolean};
const stores=['tracks','playlists','favorites','history','albums','artists'] as const;
type LibraryCollection = typeof stores[number] | 'preferences';
type LibraryChange = { collection: LibraryCollection; id: string; value: any; base: any };
let state:AccountState={profile:null,clientId:'',nonce:'',status:'',busy:false,ready:false,authenticated:false},started=false,running=false,applying=false,switching=false;
let runningTask:Promise<void>|null=null;
let sessionRefresh:Promise<void>|null=null, sessionVersion=0;
const listeners=new Set<()=>void>();const emit=(patch:Partial<AccountState>)=>{state={...state,...patch};for(const fn of listeners)fn();window.dispatchEvent(new Event('sonora:account-access'));};
// WKWebView may expose BroadcastChannel but throw on construction; a
// top-level throw here blanks the whole app, so never let it escape.
const accountChannel = (() => { try { return typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('sonora:account-session') : null; } catch { return null; } })();
const pendingAccountTransitions = new Set<string>();
let accountTransitionSequence = 0;
const announceAccountTransition = (phase: 'start' | 'settled', id?: string) => {
 window.dispatchEvent(new CustomEvent('sonora:account-transition', { detail: { phase, id } }));
};
accountChannel?.addEventListener('message', event => {
 const message = event.data as { type?: string; id?: string } | null;
 if (!message?.id) return;
 if (message.type === 'transition-started') {
  pendingAccountTransitions.add(message.id);
  sessionVersion++;
  switching = true;
  announceAccountTransition('start', message.id);
  emit({ profile: null, access: undefined, ready: false, busy: false, authenticated: false, offlineUntil: 0, status: 'Account changed in another tab. Rechecking…' });
 } else if (message.type === 'transition-finished') {
  pendingAccountTransitions.delete(message.id);
  // Release this transition in dependent services even when another account
  // transition is still pending; each consumer tracks IDs and waits for all.
  announceAccountTransition('settled', message.id);
  if (pendingAccountTransitions.size) return;
  switching = false;
  const inFlightRefresh = sessionRefresh;
  if (inFlightRefresh) {
   void inFlightRefresh.finally(async () => {
    if (!switching && pendingAccountTransitions.size === 0) {
     await refreshCloudSession();
    }
   });
  } else void refreshCloudSession();
 }
});
const beginAccountTransition = () => {
 const id = `${Date.now()}:${++accountTransitionSequence}`;
 announceAccountTransition('start', id);
 accountChannel?.postMessage({ type: 'transition-started', id });
 return id;
};
const finishAccountTransition = (id: string | null) => {
 if (id) {
  announceAccountTransition('settled', id);
  accountChannel?.postMessage({ type: 'transition-finished', id });
 }
};
export const useCloudAccount=()=>useSyncExternalStore(fn=>{listeners.add(fn);return()=>listeners.delete(fn);},()=>state);
export const accountSnapshot=()=>state;
// A server-verified session can open its on-device library while we reconnect.
export const hasAccountAccess=()=>state.ready&&!!state.profile&&(state.offlineUntil||0)>Date.now();
const equal=(a:any,b:any)=>JSON.stringify(a)===JSON.stringify(b);
export function libraryDiff(base:Collections,next:Collections){const changes:LibraryChange[]=[];for(const collection of [...stores,'preferences'] as const){const old=base[collection]||{},current=next[collection]||{};for(const id of new Set([...Object.keys(old),...Object.keys(current)]))if(!equal(old[id],current[id]))changes.push({collection,id,value:current[id]??null,base:old[id]??null});}return changes;}
const newer=(a:any,b:any,field:string)=>(Number(b?.[field])||0)>(Number(a?.[field])||0)?b:a;
function mergePlaylistUnion(server:any,local:any){
 const serverSnap=server.savedFrom?.snapshotAt,localSnap=local.savedFrom?.snapshotAt;
 if(serverSnap!==undefined||localSnap!==undefined){
  // Followed playlist: membership/title come from the owner's newest snapshot.
  return (localSnap??0)>(serverSnap??0)?local:server;
 }
 const base=newer(server,local,'updatedAt');
 const trackIds=[...new Set([...(server.trackIds||[]),...(local.trackIds||[])])];
 return {...server,...local,...base,trackIds,updatedAt:Math.max(Number(server.updatedAt)||0,Number(local.updatedAt)||0)};
}
/**
 * First-connect merge: union of the server library and whatever is on this
 * device (guest or another account), so connecting never loses local music.
 * Playlists union their tracks (newer record wins title/artwork; followed
 * playlists take the newest owner snapshot), history/favorites keep the
 * newest record per id, track/album/artist metadata merges local-over-server,
 * preferences come from the server when it has any. Deletions made while
 * disconnected therefore reappear on reconnect — no-loss beats propagation.
 */
export function unionMergeCollections(server:Collections,local:Collections):Collections{
 const merged:Collections={};
 for(const collection of stores){
  const rows:Record<string,any>={...(server[collection]||{})};
  for(const [id,value] of Object.entries(local[collection]||{})){
   const remote=rows[id];
   if(!remote){rows[id]=value;continue;}
   if(equal(remote,value))continue;
   if(collection==='playlists')rows[id]=mergePlaylistUnion(remote,value);
   else if(collection==='history')rows[id]=newer(remote,value,'playedAt');
   else if(collection==='favorites')rows[id]=newer(remote,value,'addedAt');
   else rows[id]={...remote,...Object.fromEntries(Object.entries(value).filter(([,v])=>v!==undefined))};
  }
  merged[collection]=rows;
 }
 const listening=server.preferences?.listening||local.preferences?.listening;
 // Normalize: consumers spread these arrays, a partial record must not crash Home.
 merged.preferences=listening?{listening:{discovery:'balanced',...listening,
  favouriteGenres:Array.isArray(listening.favouriteGenres)?listening.favouriteGenres:[],
  favouriteArtists:Array.isArray(listening.favouriteArtists)?listening.favouriteArtists:[],
  vibes:Array.isArray(listening.vibes)?listening.vibes:[]}}:{};
 return merged;
}
function fromRows(rows:any[][],preferences:any):Collections{const result:Collections={};stores.forEach((name,i)=>{result[name]=Object.fromEntries(rows[i].map(value=>[name==='favorites'?value.trackId:value.id,value]));});result.preferences=preferences?{listening:preferences}:{};return result;}
async function readSnapshot(uid: string): Promise<{ collections: Collections; baseline: Collections; revision: number } | null> {
 const db = await getDB();
 const tx = db.transaction([...stores, 'settings'], 'readonly');
 const settings = tx.objectStore('settings');
 const owner = await settings.get('cloud:owner');
 if (owner?.value !== uid) {
  await tx.done;
  return null;
 }
 const [values, prefs, baseline, revision] = await Promise.all([
  Promise.all(stores.map(name => tx.objectStore(name).getAll())),
  settings.get('sonora:account:preferences'),
  settings.get('cloud:baseline:' + uid),
  settings.get('cloud:revision:' + uid),
 ]);
 await tx.done;
 return { collections: fromRows(values, prefs?.value), baseline: baseline?.value ?? {}, revision: revision?.value ?? -1 };
}
async function applyRemote(remote: Collections, captured: Collections, uid: string, requestedRevision: number, revision: number) {
 if (!remote || typeof remote !== 'object' || Array.isArray(remote) || !Number.isSafeInteger(revision) || revision < 0) {
  throw Error('Sync couldn’t finish. Your changes are saved on this device.');
 }
 const db = await getDB();
 const tx = db.transaction([...stores, 'settings'], 'readwrite');
 const settings = tx.objectStore('settings');
 const [latest, owner] = await Promise.all([settings.get('cloud:revision:' + uid), settings.get('cloud:owner')]);
 if (owner?.value !== uid) {
  await tx.done;
  return false;
 }
 // Another tab can commit a later response while this request is in flight.
 if (latest && latest.value > requestedRevision && latest.value > revision) {
  await tx.done;
  return true;
 }
 const [values, prefs] = await Promise.all([
  Promise.all(stores.map(name => tx.objectStore(name).getAll())),
  settings.get('sonora:account:preferences'),
 ]);
 const current = fromRows(values, prefs?.value);
 remote = sanitizeCollections(remote);
 const merged = structuredClone(remote);
 for (const { collection, id, value, base } of libraryDiff(captured, current)) {
  const rows = merged[collection] ??= {};
  if (value === null) {
   delete rows[id];
  } else if (collection === 'playlists' && base) {
   if (rows[id]) rows[id] = mergePlaylistEdit(rows[id], base, value);
  } else {
   rows[id] = value;
  }
 }

 const changes = libraryDiff(current, merged);
 for (const { collection, id, value } of changes) {
  if (collection === 'preferences') continue;
  const store = tx.objectStore(collection);
  if (value === null) await store.delete(id);
  else await store.put(value);
 }
 await settings.put({ key: 'cloud:revision:' + uid, value: revision, updatedAt: Date.now() });
 const listening = merged.preferences?.listening;
 if (!equal(prefs?.value, listening)) {
  if (listening) await settings.put({ key: 'sonora:account:preferences', value: listening, updatedAt: Date.now() });
  else await settings.delete('sonora:account:preferences');
 }
 await settings.put({ key: 'cloud:baseline:' + uid, value: remote, updatedAt: Date.now() });
 await tx.done;
 for (const { collection, value, base } of changes) {
  if (collection === 'playlists' && value) {
   // Only membership / keep-downloaded changes can require offline work.
   // Metadata-only diffs (e.g. sanitize self-heal on first sync after an
   // update) must not fan out into a schedulePlaylist/download storm at
   // cold launch — that native download burst is implicated in the
   // connected launch crash.
   const membershipChanged = !base
    || value.keepDownloaded !== base.keepDownloaded
    || JSON.stringify(value.trackIds ?? []) !== JSON.stringify(base.trackIds ?? []);
   if (membershipChanged) {
    window.dispatchEvent(new CustomEvent('sonora:playlist-saved', { detail: { playlist: value, previous: base ?? undefined } }));
   }
  }
 }
 if (changes.length) {
  window.dispatchEvent(new Event('sonora:cloud-library-changed'));
  window.dispatchEvent(new Event('sonora:history-changed'));
  window.dispatchEvent(new Event('sonora:preferences-changed'));
 }
 return true;
}
export function syncCloudLibrary():Promise<void>{if(LOCAL_ONLY&&!hasServerConfig())return Promise.resolve(); // local-only without a connected PC server: library never leaves the device
if(runningTask)return runningTask.then(()=>syncCloudLibrary());if(switching)return Promise.resolve();runningTask=performCloudSync().finally(()=>{runningTask=null;});return runningTask;}
export async function beginCloudSignIn(){switching=true;sessionVersion++;if(runningTask)await runningTask;}
export function finishCloudSignIn(){switching=false;}
function recheckAccountOwner(uid: string) {
 if (state.profile?.uid !== uid) return;
 emit({ profile: null, access: undefined, ready: false, authenticated: false, offlineUntil: 0, status: '' });
 void refreshCloudSession();
}
async function performCloudSync() {
 if (!state.profile || !state.authenticated || !getConnectionState().isOnline) return;
 if (LOCAL_ONLY && state.profile.uid==='guest') return; // guest never syncs, even mid-connect
 running = true;
 const uid = state.profile.uid;
 emit({ status: 'Syncing your library…' });
 try {
  const snapshot = await readSnapshot(uid);
  if (!snapshot) return recheckAccountOwner(uid);
  const { collections: captured, baseline, revision } = snapshot;
  const changes = libraryDiff(baseline, captured);
  const bytes = new TextEncoder().encode(uid + JSON.stringify(changes));
  const batch = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))).map(value => value.toString(16).padStart(2, '0')).join('');
  const response = await fetch('/api/account/library', {
   method: 'POST', headers: { 'Content-Type': 'application/json' },
   body: JSON.stringify({ accountUid: uid, revision, batch, changes }),
  });
  if (response.status === 401 || response.status === 403 && ['approval_required', 'access_blocked'].includes((await response.json().catch(() => ({}))).error)) {
   void refreshCloudSession();
   throw Error('Rechecking your session. Your changes are saved on this device.');
  }
  if (!response.ok) throw Error('Sync couldn’t finish. Your changes are saved on this device.');
  const data = await response.json();
  if (state.profile?.uid !== uid) return;
  if (!data.unchanged) {
   applying = true;
   if (!await applyRemote(data.collections, captured, uid, revision, data.revision)) {
    recheckAccountOwner(uid);
    return;
   }
  }
  emit({ status: 'Library up to date' });
  if (LOCAL_ONLY) markServerSyncSuccess();
 } catch (error) {
  emit({ status: error instanceof Error ? error.message : 'Sync couldn’t finish.' });
 } finally { applying = false; running = false; }
}
async function switchLocalAccount(profile: Profile | null, expiresAt: number): Promise<boolean> {
 const db = await getDB();
 const tx = db.transaction([...stores, 'downloads', 'settings'], 'readwrite');
 const settings = tx.objectStore('settings');
 const owner = (await settings.get('cloud:owner'))?.value ?? null;
 const nextOwner = profile?.uid ?? null;
 let restored = false;
 if (owner !== nextOwner) {
  const [values, prefs, downloads, saved, baseline] = await Promise.all([
   Promise.all(stores.map(name => tx.objectStore(name).getAll())),
   settings.get('sonora:account:preferences'),
   tx.objectStore('downloads').getAll(),
   settings.get('cloud:local:' + (nextOwner ?? 'guest')),
   nextOwner ? settings.get('cloud:baseline:' + nextOwner) : undefined,
  ]);
  const collections = fromRows(values, prefs?.value);
  await settings.put({ key: 'cloud:local:' + (owner ?? 'guest'), value: { collections, downloads }, updatedAt: Date.now() });
  restored = !!(owner || baseline?.value || Object.values(collections).some(rows => Object.keys(rows).length));
  if (restored) {
   // A missing backup uses the last server snapshot so it cannot generate synthetic deletions.
   const restoredLibrary: Collections = saved?.value?.collections ?? baseline?.value ?? {};
   for (const name of stores) {
    const store = tx.objectStore(name);
    await store.clear();
    for (const value of Object.values(restoredLibrary[name] || {})) await store.put(value);
   }
   const downloadStore = tx.objectStore('downloads');
   await downloadStore.clear();
   for (const value of saved?.value?.downloads || []) await downloadStore.put(value);
   if (!saved?.value?.collections && nextOwner) await settings.delete('cloud:revision:' + nextOwner);
   await settings.delete('sonora:account:preferences');
   if (restoredLibrary.preferences?.listening) {
    await settings.put({ key: 'sonora:account:preferences', value: restoredLibrary.preferences.listening, updatedAt: Date.now() });
   }
   for (const key of ['player_track', 'player_queue', 'player_queue_cursor', 'player_position', 'player_playlist', 'player_queue_base', 'player_playlist_profile']) {
    await settings.delete(key);
   }
  }
  await settings.put({ key: 'cloud:owner', value: nextOwner, updatedAt: Date.now() });
 }
 await settings.put({ key: 'cloud:profile', value: profile, updatedAt: Date.now() });
 await settings.put({ key: 'cloud:verified-until', value: expiresAt, updatedAt: Date.now() });
 await tx.done;
 setLibraryWriteOwner(nextOwner);
 if (restored) localStorage.removeItem('sonora:player-resume:v1');
 return restored;
}
async function restrictCloudAccount(profile:Profile|null,access:'pending'|'blocked'){
 emit({profile,access,ready:true,busy:false,authenticated:false,offlineUntil:0,sessionUnavailable:false,status:''});
 await dbService.setSetting('cloud:verified-until',0).catch(()=>{});
}
export async function acceptCloudSession(profile:Profile,expiresAt:number,access:unknown){
 if(access==='pending'||access==='blocked'){
  try{await restrictCloudAccount(profile,access);}finally{switching=false;}
  return;
 }
 if(access!==undefined&&access!=='approved')throw Error('Invalid account access status');
 await adoptCloudAccount(profile,expiresAt);
}
/**
 * Local-only first connect (or account change): pull the server library,
 * union-merge it with the on-device library, keep download records exactly
 * as they are, set baseline=server snapshot, then let the normal diff sync
 * push the merged extras up. Never uses switchLocalAccount, which would
 * clear stores/downloads.
 */
async function adoptMergedAccount(profile:Profile,expiresAt:number){
 switching=true;
 const transitionId=beginAccountTransition();
 try{
  if(runningTask)await runningTask;
  const response=await fetch('/api/account/library',{
   method:'POST',headers:{'Content-Type':'application/json'},
   body:JSON.stringify({accountUid:profile.uid,revision:-1,batch:'pull:'+crypto.randomUUID(),changes:[]}),
   signal:AbortSignal.timeout(20000),
  });
  if(!response.ok)throw Error('Couldn’t download your library from the server ('+response.status+').');
  const data=await response.json();
  const serverCollections:Collections=sanitizeCollections(data.collections||{});
  if(!Number.isSafeInteger(data.revision)||data.revision<0||typeof serverCollections!=='object'||Array.isArray(serverCollections)){
   throw Error('The server sent an unreadable library. Nothing on this device was changed.');
  }
  const db=await getDB();
  const tx=db.transaction([...stores,'downloads','settings'],'readwrite');
  const settings=tx.objectStore('settings');
  const [values,prefs,downloads,ownerRecord,stashed]=await Promise.all([
   Promise.all(stores.map(name=>tx.objectStore(name).getAll())),
   settings.get('sonora:account:preferences'),
   tx.objectStore('downloads').getAll(),
   settings.get('cloud:owner'),
   settings.get('cloud:local:'+profile.uid),
  ]);
  const localCollections=fromRows(values,prefs?.value);
  // A stash for this account only exists if an earlier switch (e.g. guest
  // boot after web-view storage purge) parked its library; union it back.
  const stashedCollections:Collections=stashed?.value?.collections||{};
  const merged=sanitizeCollections(unionMergeCollections(serverCollections,unionMergeCollections(stashedCollections,localCollections)));
  const previousOwner: string|null=ownerRecord?.value??null;
  if(previousOwner!==profile.uid){
   await settings.put({key:'cloud:local:'+(previousOwner??'guest'),value:{collections:localCollections,downloads},updatedAt:Date.now()});
  }
  for(const name of stores){
   const store=tx.objectStore(name);
   await store.clear();
   for(const value of Object.values(merged[name]||{}))await store.put(value);
  }
  // Downloads stay on-device and untouched; only restore records an earlier
  // account switch stashed for this account (files never left the device).
  const downloadStore=tx.objectStore('downloads');
  const known=new Set(downloads.map((d:any)=>d.trackId));
  for(const value of stashed?.value?.downloads||[]){
   if(value?.trackId&&!known.has(value.trackId))await downloadStore.put(value);
  }
  const listening=merged.preferences?.listening;
  if(listening)await settings.put({key:'sonora:account:preferences',value:listening,updatedAt:Date.now()});
  else await settings.delete('sonora:account:preferences');
  await settings.put({key:'cloud:baseline:'+profile.uid,value:serverCollections,updatedAt:Date.now()});
  await settings.put({key:'cloud:revision:'+profile.uid,value:data.revision,updatedAt:Date.now()});
  await settings.put({key:'cloud:owner',value:profile.uid,updatedAt:Date.now()});
  await settings.put({key:'cloud:profile',value:profile,updatedAt:Date.now()});
  await settings.put({key:'cloud:verified-until',value:expiresAt,updatedAt:Date.now()});
  await tx.done;
  setLibraryWriteOwner(profile.uid);
  emit({profile,access:'approved',busy:false,ready:true,authenticated:true,offlineUntil:expiresAt,sessionUnavailable:false,status:'Syncing your library…'});
  noteServerProfile(profile);
 }catch(error){
  const message=error instanceof Error?error.message:'Couldn’t connect to your server library.';
  emit({ready:true,busy:false,authenticated:false,sessionUnavailable:true,status:message});
  noteServerSyncError(message);
  return;
 }finally{switching=false;finishAccountTransition(transitionId);}
 await syncCloudLibrary();
 window.dispatchEvent(new Event('sonora:cloud-library-changed'));
 window.dispatchEvent(new Event('sonora:history-changed'));
 window.dispatchEvent(new Event('sonora:preferences-changed'));
}
/** Disconnect: back to guest, keeping the merged library and downloads. */
async function revertToGuest(){
 const expiresAt=Date.now()+365*24*3600*1000;
 const db=await getDB();
 const tx=db.transaction('settings','readwrite');
 await tx.store.put({key:'cloud:owner',value:'guest',updatedAt:Date.now()});
 await tx.store.put({key:'cloud:profile',value:{uid:'guest',displayName:'Guest'},updatedAt:Date.now()});
 await tx.store.put({key:'cloud:verified-until',value:expiresAt,updatedAt:Date.now()});
 await tx.done;
 setLibraryWriteOwner('guest');
 emit({profile:{uid:'guest',displayName:'Guest'},access:'approved',busy:false,ready:true,authenticated:true,offlineUntil:expiresAt,sessionUnavailable:false,status:''});
 window.dispatchEvent(new Event('sonora:cloud-library-changed'));
}
async function adoptCloudAccount(profile:Profile,expiresAt:number){
 if(LOCAL_ONLY){
  // Connected PC server: merge on owner change, plain re-adopt when the
  // on-device library already belongs to this account.
  const owner=await dbService.getSetting<string|null>('cloud:owner',null).catch(()=>null);
  if(owner!==profile.uid)return adoptMergedAccount(profile,expiresAt);
  setLibraryWriteOwner(profile.uid);
  await dbService.setSetting('cloud:profile',profile).catch(()=>{});
  await dbService.setSetting('cloud:verified-until',expiresAt).catch(()=>{});
  emit({profile,access:'approved',busy:false,ready:true,authenticated:true,offlineUntil:expiresAt,sessionUnavailable:false});
  noteServerProfile(profile);
  await syncCloudLibrary();
  window.dispatchEvent(new Event('sonora:cloud-library-changed'));
  return;
 }
 switching=true;
 const currentOwner = await dbService.getSetting<string|null>('cloud:owner', null).catch(() => null);
 // The stored owner is authoritative. A receiving tab has already cleared
 // state.profile when it hears transition-started; using that transient null
 // here would announce another transition and cause redundant cross-tab reloads.
 const transitionId = currentOwner !== profile.uid ? beginAccountTransition() : null;
 let reload=false;
 try{
  if(runningTask)await runningTask;
  reload=await switchLocalAccount(profile,expiresAt);
  emit({profile,access:'approved',busy:false,ready:true,authenticated:true,offlineUntil:expiresAt,sessionUnavailable:false});
 }finally{switching=false;finishAccountTransition(transitionId);}
 await syncCloudLibrary();
 window.dispatchEvent(new Event('sonora:cloud-library-changed'));
 if(reload)location.reload();
}
export async function signOutCloud(){
 if(LOCAL_ONLY){
  // Disconnect only forgets the token locally; /api/account/logout would
  // delete the session server-side (it may be the PC browser's session).
  if(hasServerConfig()){disconnectServer();await revertToGuest();}
  return;
 }
 sessionVersion++;
 const restricted=state.access==='pending'||state.access==='blocked';
 let transitionId: string | null = null;
 emit({busy:true});
 try{
  if(!restricted)await syncCloudLibrary();
  switching=true;
  const response=await fetch('/api/account/logout',{method:'POST'});
  if(!response.ok)throw Error('Connect to sign out.');
  if(!restricted)transitionId=beginAccountTransition();
  emit({profile:null,access:undefined,authenticated:false,offlineUntil:0});
  if(restricted)await dbService.setSetting('cloud:verified-until',0);
  else await switchLocalAccount(null, 0);
  finishAccountTransition(transitionId);
  location.reload();
 }catch(e){switching=false;finishAccountTransition(transitionId);emit({busy:false,status:e instanceof Error?e.message:'Couldn’t sign out.'});}
}
export function refreshCloudSession():Promise<void>{
 if(LOCAL_ONLY&&!hasServerConfig()){
  // Synthetic approved guest session, same shape the server returns under
  // SONORA_DISABLE_AUTH. Everything downstream (SignInGate, PlayerEngine,
  // owner-guarded writes with owner 'guest') works untouched.
  if(state.ready&&state.profile?.uid==='guest'&&hasAccountAccess())return Promise.resolve();
  if(sessionRefresh)return sessionRefresh;
  // Open the gate immediately: the guest session must not wait on
  // IndexedDB, whose open/transaction can hang in WKWebView and leave
  // SignInGate on its blank not-ready screen forever. The local-account
  // switch still runs (and persists owner/profile) in the background.
  const expiresAt=Date.now()+365*24*3600*1000;
  emit({profile:{uid:'guest',displayName:'Guest'},access:'approved',ready:true,authenticated:true,offlineUntil:expiresAt,sessionUnavailable:false,status:''});
  sessionRefresh=Promise.race([
    acceptCloudSession({uid:'guest',displayName:'Guest'},expiresAt,'approved'),
    new Promise<void>(resolve=>setTimeout(resolve,8000)),
  ])
   .catch(()=>{emit({ready:true,sessionUnavailable:false,status:'Your library is saved on this device.'});})
   .finally(()=>{sessionRefresh=null;});
  return sessionRefresh;
 }
 if(switching||state.busy)return Promise.resolve();
 if(sessionRefresh)return sessionRefresh;
 const version=sessionVersion;
 const isCurrent=()=>version===sessionVersion&&!switching;
 sessionRefresh=(async()=>{
  if(!state.ready){
   // Cached access belongs to the account that owns the current local library.
   try{
    const db = await getDB();
    const tx = db.transaction('settings', 'readonly');
    const [profileRecord, ownerRecord, verified] = await Promise.all([
     tx.store.get('cloud:profile'), tx.store.get('cloud:owner'), tx.store.get('cloud:verified-until'),
    ]);
    await tx.done;
    if (!isCurrent()) return;
    const profile: Profile | null = profileRecord?.value ?? null;
    const owner: string | null = ownerRecord?.value ?? null;
    const expiresAt = verified?.value;
    setLibraryWriteOwner(owner);
    if (profile && profile.uid === owner && Number.isFinite(expiresAt) && expiresAt > Date.now()) {
     emit({profile,access:'approved',ready:true,offlineUntil:expiresAt,status:'Connecting to your account…'});
    }
   }catch{/* A valid server session can still be checked without a local record. */}
  }
  if(!isCurrent())return;
  try{
   const response=await fetch('/api/account/session',{cache:'no-store',signal:AbortSignal.timeout(7000)});
   if(response.status===403&&(await response.json().catch(()=>({}))).error==='access_blocked'){
    if(isCurrent())await restrictCloudAccount(state.profile,'blocked');
    return;
   }
   if(!response.ok)throw Error('Session check failed');
   const data=await response.json();
   if(!isCurrent())return;
   const config={clientId:data.clientId||'',nonce:data.nonce||'',sessionUnavailable:false};
   if(data.profile===null){
    if(LOCAL_ONLY)noteServerSyncError('That token is no longer accepted. Connect again with a fresh token in Settings — your library stays on this device.');
    emit({...config,profile:LOCAL_ONLY?state.profile:null,access:undefined,ready:true,authenticated:false,offlineUntil:LOCAL_ONLY?state.offlineUntil:0,status:LOCAL_ONLY?'Server token expired. Your library is saved on this device.':''});
    await dbService.setSetting('cloud:verified-until',0);
    return;
   }
   if(typeof data.profile?.uid!=='string'||!data.profile.uid||typeof data.expiresAt!=='number'||!Number.isFinite(data.expiresAt)||data.expiresAt<=Date.now()){
    throw Error('Invalid session response');
   }
   emit(config);
   await acceptCloudSession(data.profile,data.expiresAt,data.access);
  }catch{
   if(isCurrent())emit({ready:true,sessionUnavailable:true,status:'Waiting for the server. Your library is saved on this device.'});
  }
 })().finally(()=>{sessionRefresh=null;});
 return sessionRefresh;
}

export function initializeCloudAccount(){
 if(started)return;
 started=true;
 void refreshCloudSession();
 if(LOCAL_ONLY){
  // Connect/disconnect (Settings card, or Preferences hydration after a
  // web-view storage purge) drives adoption / guest revert.
  let configured=hasServerConfig();
  subscribeServerSync(()=>{
   const next=hasServerConfig();
   if(next===configured)return;
   configured=next;
   if(next)void Promise.resolve(sessionRefresh).then(()=>refreshCloudSession());
   else if(state.profile?.uid!=='guest')void revertToGuest();
  });
 }
 let timer:ReturnType<typeof setTimeout>|undefined;
 const local=()=>{
  if(applying)return;
  if(timer)clearTimeout(timer);
  timer=setTimeout(()=>void syncCloudLibrary(),1000);
 };
 const retryOrSync=()=>{
  if(state.sessionUnavailable||state.access==='pending'||state.access==='blocked'||(state.profile&&(!state.authenticated||!hasAccountAccess())))void refreshCloudSession();
  else void syncCloudLibrary();
 };
 let online=getConnectionState().isOnline;
 subscribeConnection(()=>{
  const connected=getConnectionState().isOnline;
  const restored=connected&&!online;
  online=connected;
  if(restored)retryOrSync();
 });
 window.addEventListener('sonora:library-local-changed',local);
 window.addEventListener('online',retryOrSync);
 window.addEventListener('focus',retryOrSync);
 document.addEventListener('visibilitychange',()=>{
  if(document.visibilityState==='visible')retryOrSync();
 });
 setInterval(()=>{
  if(document.visibilityState==='visible'&&getConnectionState().isOnline)retryOrSync();
 },15000);
}
