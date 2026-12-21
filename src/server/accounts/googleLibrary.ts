import {feedTrack, feedWindow, mixListeningPosts} from './listeningFeed.js';
import type {Track} from '../../types/index.js';
import {isListeningReaction, type ListeningPost, type ListeningReaction, type ListeningStamp} from '../../lib/listeningFeed.js';
import {profilePlaylistPreviews} from './profileSummary.js';
import express from 'express';
import {snapshotWeeks} from '../../lib/recap.js';
import {mergePlaylistEdit} from '../../lib/playlistSync.js';
import {sortPlaylistTracks} from '../../lib/playlistOrder.js';
import fs from 'node:fs';
import path from 'node:path';
import {randomBytes,randomInt,createHash} from 'node:crypto';
const router=express.Router();router.use((_req,res,next)=>{res.setHeader('Cache-Control','private, no-store');next();});router.use(express.json({limit:'20mb'}));
const file=()=>process.env.SONORA_ACCOUNT_FILE||path.join(process.cwd(),'.sonora','google-library.json');
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const cookies=(req:express.Request)=>Object.fromEntries((req.headers.cookie||'').split(';').map(s=>{const i=s.indexOf('=');return [s.slice(0,i).trim(),s.slice(i+1)];}));
const clientId=()=>process.env.GOOGLE_CLIENT_ID||'';
// SONORA_DISABLE_AUTH=1: open-access mode (owner request). No Google sign-in or
// approval; everyone is the shared approved 'guest' account. Reversible: unset
// the env var and the original gate returns untouched.
export const authDisabled=()=>process.env.SONORA_DISABLE_AUTH==='1';
const guestProfile={uid:'guest',email:'',displayName:'Guest'};
const guestAccount=()=>({uid:'guest',expires:Date.now()+365*86400000,name:'Guest',email:'',sharedPlayback:false,access:'approved' as AccountAccess,requestedAt:0});
const secure=(req:express.Request)=>req.secure||req.headers['x-forwarded-proto']==='https';
const options=(req:express.Request)=>({httpOnly:true,secure:secure(req),sameSite:'lax' as const,path:'/'});
function read(filename=file()){try{return JSON.parse(fs.readFileSync(filename,'utf8'));}catch(e:any){if(e.code==='ENOENT')return {accounts:{},sessions:{},deviceTokens:{}};throw e;}}
type Session = { uid: string; expires: number };
// Device tokens are long-lived credentials for the native app, minted from a
// signed-in web session (POST /device-token) so the app never needs Google
// sign-in. Only the sha256 hash is stored, like sessions. They expire after
// one year, can be listed/revoked from the web UI, and are accepted as
// `Authorization: Bearer <token>` or as the sonora_session cookie value.
// A device token cannot mint, list or revoke tokens: that requires a real
// browser session cookie, so a leaked token cannot create its own successor.
export type DeviceToken = { uid: string; label: string; createdAt: number; lastUsedAt: number; expiresAt: number };
const DEVICE_TOKEN_PREFIX = 'sonora_dev_';
const DEVICE_TOKEN_TTL = 365 * 86400000;
const DEVICE_TOKEN_LIMIT = 10;
const deviceTokensOf = (data: any): Record<string, DeviceToken> =>
  data?.deviceTokens && typeof data.deviceTokens === 'object' && !Array.isArray(data.deviceTokens) ? data.deviceTokens : {};
const bearerToken = (req: express.Request) => {
  const match = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || ''));
  return match && match[1].length <= 200 ? match[1] : undefined;
};
function lookupDeviceToken(tokens: Record<string, DeviceToken>, token: string | undefined) {
  if (!token || !token.startsWith(DEVICE_TOKEN_PREFIX)) return undefined;
  const key = hash(token), record = tokens[key];
  return record && record.expiresAt > Date.now() ? { key, record } : undefined;
}
// lastUsedAt is display metadata, not worth a full library-file rewrite per
// request (authenticatedAccount runs on a 1s stream poll): persist at most
// once an hour per token, guarded in memory as well as by the stored value.
const deviceTokenTouched = new Map<string, number>();
function touchDeviceToken(key: string, record: DeviceToken, filename = file()) {
  const now = Date.now();
  if (now - record.lastUsedAt < 3600000 || now - (deviceTokenTouched.get(key) || 0) < 3600000) return;
  deviceTokenTouched.set(key, now);
  record.lastUsedAt = now;
  try {
    const data = read(filename), tokens = deviceTokensOf(data);
    if (tokens[key]) { tokens[key].lastUsedAt = now; data.deviceTokens = tokens; write(data, filename); }
  } catch {}
}
export type AccountAccess = 'pending' | 'approved' | 'blocked';
type AccountIdentity = { name: string; email: string; sharedPlayback: boolean; access: AccountAccess; requestedAt: number };
// Records created before access controls went live keep their existing access.
const accessOf = (account: any): AccountAccess => {
 if(account?.access==='blocked')return 'blocked';
 return account&&(account.access===undefined||account.access==='approved')?'approved':'pending';
};
let identityCache: { version: string; accounts: Map<string, AccountIdentity>; profiles: Map<string, any>; sessions: Record<string, Session>; deviceTokens: Record<string, DeviceToken> } | undefined;

// Playback checks and progress polls only need identity and session metadata.
// Keep library contents out of this cache and notice atomic file replacements.
function identities(filename: string) {
  const stat = fs.statSync(filename, { throwIfNoEntry: false });
  const version = JSON.stringify([filename, stat?.ino, stat?.size, stat?.mtimeMs, stat?.ctimeMs]);
  if (identityCache?.version === version) return identityCache;
  const data = read(filename);
  const accounts = new Map<string, AccountIdentity>();
  const profiles = new Map<string, any>();
  for (const [uid, account] of Object.entries(data.accounts) as [string, any][]) {
    profiles.set(uid, account.profile ?? null);
    accounts.set(uid, {
      name: String(account.social?.name || account.profile?.displayName || 'Signed-in user').slice(0, 100),
      email: String(account.profile?.email || '').slice(0, 320),
      access: accessOf(account),
      requestedAt: Number(account.requestedAt) || 0,
      sharedPlayback: account.experimentalSharedPlayback === true,
    });
  }
  return identityCache = { version, accounts, profiles, sessions: data.sessions, deviceTokens: deviceTokensOf(data) };
}

function write(value:any,filename=file()){fs.mkdirSync(path.dirname(filename),{recursive:true});fs.writeFileSync(filename+'.tmp',JSON.stringify(value));fs.renameSync(filename+'.tmp',filename);identityCache=undefined;}
export function listGoogleAccounts(filename = file()) {
  return Array.from(identities(filename).accounts, ([uid, account]) => ({ uid, ...account }));
}
export function setGoogleAccountAccess(uid: string, access: AccountAccess, filename = file()) {
  const data = read(filename);
  if (!Object.hasOwn(data.accounts, uid)) return false;
  data.accounts[uid].access = access;
  write(data, filename);
  return true;
}
// Credential precedence, identical in session() and authenticatedAccount() so
// the gate and the route handlers always agree on who is calling: a valid
// bearer device token first, then the sonora_session cookie, which may hold
// either a browser session or a device token.
function session(req: express.Request, data: any): Session | undefined {
  const bearer = lookupDeviceToken(deviceTokensOf(data), bearerToken(req));
  if (bearer) { touchDeviceToken(bearer.key, bearer.record); return { uid: bearer.record.uid, expires: bearer.record.expiresAt }; }
  const token = cookies(req).sonora_session;
  if (!token) return undefined;
  const saved = data.sessions[hash(token)];
  if (saved?.expires > Date.now()) return saved;
  const device = lookupDeviceToken(deviceTokensOf(data), token);
  if (device) { touchDeviceToken(device.key, device.record); return { uid: device.record.uid, expires: device.record.expiresAt }; }
  return undefined;
}
// A browser session cookie only — device tokens deliberately do not qualify.
// Token management (mint/list/revoke) requires this.
function browserSession(req: express.Request, data: any): Session | undefined {
  const token = cookies(req).sonora_session;
  if (!token) return undefined;
  const saved = data.sessions[hash(token)];
  return saved?.expires > Date.now() ? saved : undefined;
}
// Bearer credentials are not ambient authority (a cross-site form cannot set
// an Authorization header), so a *valid* device token satisfies the origin
// check on routes the native app calls — its WKWebView origin
// (capacitor://localhost) is never in the allowlist. Cookie-only requests
// keep the strict allowlist exactly as before.
function sameOrigin(req: express.Request, allowBearer = false) {
  if (authDisabled()) return true;
  if (new Set([process.env.SONORA_PUBLIC_ORIGIN || 'https://enzo-pc.tail1214fa.ts.net:8443', 'http://localhost:4173', 'http://127.0.0.1:4175', 'http://localhost:3000']).has(String(req.headers.origin || ''))) return true;
  if (!allowBearer) return false;
  try { return !!lookupDeviceToken(identities(file()).deviceTokens, bearerToken(req)); } catch { return false; }
}
export function sharedPlaybackEnabled(uid:string){return identities(file()).accounts.get(uid)?.sharedPlayback===true;}
export function setSharedPlayback(uid:string,enabled:boolean){const d=read();if(!d.accounts[uid])throw Error('Account missing');d.accounts[uid].experimentalSharedPlayback=enabled;write(d);}
export function authenticatedAccount(req: express.Request, filename = file()): (Session & AccountIdentity) | undefined {
  try {
    const data = identities(filename);
    const bearer = lookupDeviceToken(data.deviceTokens, bearerToken(req));
    if (bearer) {
      const account = data.accounts.get(bearer.record.uid);
      if (account) { touchDeviceToken(bearer.key, bearer.record, filename); return { uid: bearer.record.uid, expires: bearer.record.expiresAt, ...account }; }
    }
    const token = cookies(req).sonora_session;
    if (token) {
      const saved = data.sessions[hash(token)];
      const account = saved && data.accounts.get(saved.uid);
      if (account && saved.expires > Date.now()) return { ...saved, ...account };
      const device = lookupDeviceToken(data.deviceTokens, token);
      if (device) {
        const deviceAccount = data.accounts.get(device.record.uid);
        if (deviceAccount) { touchDeviceToken(device.key, device.record, filename); return { uid: device.record.uid, expires: device.record.expiresAt, ...deviceAccount }; }
      }
    }
  } catch {}
  if (authDisabled()) return guestAccount();
}
function requireApprovedSession(req:express.Request,res:express.Response,next:express.NextFunction){
 if(authDisabled()){res.locals.account=guestAccount();return next();}
 const account: ReturnType<typeof authenticatedAccount> = res.locals.account ?? authenticatedAccount(req);
 if(account?.access==='approved'){res.locals.account=account;return next();}
 res.setHeader('Cache-Control','private, no-store');
 if(!account)return res.status(401).json({error:'sign_in_required',message:'Sign in with Google to use Sonora.'});
 if(account.access==='blocked')return res.status(403).json({error:'access_blocked',message:'Access blocked by the server owner.'});
 return res.status(403).json({error:'approval_required',message:'Your account is waiting for approval.'});
}
export function requireAccount(req:express.Request,res:express.Response,next:express.NextFunction){
 const endpoint=req.path.toLowerCase().replace(/\/$/,'');
 if(!endpoint.startsWith('/api/')||['/api/health','/api/account/session','/api/account/google','/api/account/logout'].includes(endpoint))return next();
 return requireApprovedSession(req,res,next);
}
router.get('/session', (req, res) => {
  try {
    const data = identities(file());
    const token = cookies(req).sonora_session;
    const bearer = lookupDeviceToken(data.deviceTokens, bearerToken(req));
    const saved = token ? data.sessions[hash(token)] : undefined;
    const cookieSession = saved?.expires > Date.now() ? saved : undefined;
    const cookieDevice = cookieSession ? undefined : lookupDeviceToken(data.deviceTokens, token);
    const device = bearer ?? cookieDevice;
    if (device) touchDeviceToken(device.key, device.record);
    const current: Session | undefined = device
      ? { uid: device.record.uid, expires: device.record.expiresAt }
      : cookieSession;
    if (!current && authDisabled() && !token && !bearerToken(req)) {
      return res.json({ clientId: '', nonce: '', expiresAt: Date.now() + 365 * 86400000, profile: guestProfile, access: 'approved', auth: 'guest' });
    }
    if (cookieSession && !device) {
      res.clearCookie('sonora_session', { ...options(req), path: '/api/account' });
      res.cookie('sonora_session', token!, { ...options(req), maxAge: cookieSession.expires - Date.now() });
    }
    let nonce = cookies(req).sonora_nonce;
    if (!nonce) { nonce = randomBytes(24).toString('hex'); res.cookie('sonora_nonce', nonce, { ...options(req), maxAge: 600000 }); }
    res.json({
      clientId: clientId(), nonce, expiresAt: current?.expires || 0,
      profile: current ? data.profiles.get(current.uid) ?? null : null,
      access: current ? data.accounts.get(current.uid)?.access ?? null : null,
      auth: device ? 'device' : cookieSession ? 'session' : null,
    });
  } catch { res.status(500).json({ error: 'Account storage could not be read' }); }
});
router.post('/google',async(req,res)=>{if(!sameOrigin(req))return res.sendStatus(403);if(!clientId())return res.status(503).json({error:'Google sign-in is not configured on this server'});try{const credential=req.body?.credential;if(typeof credential!=='string'||credential.length>10000)return res.sendStatus(400);const {OAuth2Client}=await import('google-auth-library');const ticket=await new OAuth2Client(clientId()).verifyIdToken({idToken:credential,audience:clientId()});const payload=ticket.getPayload();if(!payload?.sub||!payload.email_verified||!cookies(req).sonora_nonce||(payload as any).nonce!==cookies(req).sonora_nonce)return res.sendStatus(401);const data=read(),uid=payload.sub;const account=data.accounts[uid]||{collections:{},revision:0,batches:[],access:'pending',requestedAt:Date.now()};account.profile={uid,email:payload.email,displayName:payload.name,photoURL:payload.picture};data.accounts[uid]=account;const token=randomBytes(32).toString('hex');data.sessions[hash(token)]={uid,expires:Date.now()+30*86400000};for(const [key,value]of Object.entries(data.sessions))if((value as any).expires<Date.now())delete data.sessions[key];write(data);res.clearCookie('sonora_nonce',options(req));res.cookie('sonora_session',token,{...options(req),maxAge:30*86400000});res.json({profile:account.profile,expiresAt:data.sessions[hash(token)].expires,access:accessOf(account)});}catch{res.status(401).json({error:'Google sign-in could not be verified. Please try again.'});}});
// Signing out revokes whatever credential was presented: the browser session
// and/or a device token (bearer or cookie), so "disconnect" in the app kills
// that token server-side instead of only forgetting it locally.
router.post('/logout', (req, res) => {
  if (!sameOrigin(req, true)) return res.sendStatus(403);
  try {
    const data = read(), token = cookies(req).sonora_session;
    if (session(req, data)) res.clearCookie('sonora_visitor', options(req));
    if (token) delete data.sessions[hash(token)];
    const tokens = deviceTokensOf(data);
    for (const presented of [bearerToken(req), token]) {
      if (presented?.startsWith(DEVICE_TOKEN_PREFIX)) delete tokens[hash(presented)];
    }
    data.deviceTokens = tokens;
    write(data);
    res.clearCookie('sonora_session', options(req));
    res.clearCookie('sonora_session', { ...options(req), path: '/api/account' });
    res.sendStatus(204);
  } catch { res.sendStatus(500); }
});
router.use(requireApprovedSession);

// Device-token management. All three routes require a real browser session
// (see browserSession) plus the strict origin check; the plaintext token is
// returned exactly once, at mint time, and never stored or listed.
const deviceTokenView = ([key, record]: [string, DeviceToken]) => ({
  id: key.slice(0, 12), label: record.label, createdAt: record.createdAt,
  lastUsedAt: record.lastUsedAt, expiresAt: record.expiresAt,
});
router.post('/device-token', (req, res) => {
  if (!sameOrigin(req)) return res.sendStatus(403);
  if (authDisabled()) return res.status(400).json({ error: 'auth_disabled', message: 'Device tokens need Google sign-in, which is disabled on this server.' });
  try {
    const data = read(), me = browserSession(req, data);
    if (!me) return res.status(401).json({ error: 'session_required', message: 'Sign in on the web to create a device token.' });
    if (req.body?.label !== undefined && typeof req.body.label !== 'string') return res.sendStatus(400);
    const label = String(req.body?.label || '').trim().slice(0, 60) || 'iPhone app';
    const tokens = deviceTokensOf(data), now = Date.now();
    for (const [key, record] of Object.entries(tokens)) if (record.expiresAt <= now) delete tokens[key];
    if (Object.values(tokens).filter(record => record.uid === me.uid).length >= DEVICE_TOKEN_LIMIT) {
      return res.status(409).json({ error: 'device_token_limit', message: `This account already has ${DEVICE_TOKEN_LIMIT} device tokens. Revoke one first.` });
    }
    const token = DEVICE_TOKEN_PREFIX + randomBytes(24).toString('hex');
    const record: DeviceToken = { uid: me.uid, label, createdAt: now, lastUsedAt: 0, expiresAt: now + DEVICE_TOKEN_TTL };
    tokens[hash(token)] = record;
    data.deviceTokens = tokens;
    write(data);
    res.status(201).json({ token, ...deviceTokenView([hash(token), record]) });
  } catch { res.status(500).json({ error: 'The device token could not be created.' }); }
});
router.get('/device-tokens', (req, res) => {
  try {
    const data = read(), me = browserSession(req, data);
    if (!me) return res.status(401).json({ error: 'session_required', message: 'Sign in on the web to manage device tokens.' });
    const tokens = Object.entries(deviceTokensOf(data))
      .filter(([, record]) => record.uid === me.uid && record.expiresAt > Date.now())
      .sort((a, b) => b[1].createdAt - a[1].createdAt)
      .map(deviceTokenView);
    res.json({ tokens });
  } catch { res.status(500).json({ error: 'Device tokens could not be read.' }); }
});
router.delete('/device-token/:id', (req, res) => {
  if (!sameOrigin(req)) return res.sendStatus(403);
  try {
    const data = read(), me = browserSession(req, data);
    if (!me) return res.status(401).json({ error: 'session_required', message: 'Sign in on the web to manage device tokens.' });
    const id = String(req.params.id).toLowerCase();
    if (!/^[a-f0-9]{8,64}$/.test(id)) return res.sendStatus(400);
    const tokens = deviceTokensOf(data);
    const matches = Object.keys(tokens).filter(key => key.startsWith(id) && tokens[key].uid === me.uid);
    if (!matches.length) return res.sendStatus(404);
    if (matches.length > 1) return res.status(409).json({ error: 'ambiguous_id', message: 'That token id matches more than one token.' });
    delete tokens[matches[0]];
    data.deviceTokens = tokens;
    write(data);
    res.sendStatus(204);
  } catch { res.status(500).json({ error: 'The device token could not be revoked.' }); }
});
const allowed=new Set(['tracks','playlists','favorites','history','albums','artists','preferences']);
router.post('/library',(req,res)=>{if(!sameOrigin(req,true))return res.sendStatus(403);try{const data=read(),current=session(req,data)??(authDisabled()?{uid:'guest',expires:0}:undefined);if(!current||req.body?.accountUid!==current.uid)return res.sendStatus(401);data.accounts[current.uid]??={collections:{},revision:0,batches:[],access:'approved',profile:guestProfile};const {batch,changes}=req.body||{};if(typeof batch!=='string'||batch.length>100||!Array.isArray(changes)||changes.length>50000)return res.sendStatus(400);for(const op of changes)if(!allowed.has(op.collection)||typeof op.id!=='string'||op.id.length>512||['__proto__','constructor','prototype'].includes(op.id)||(op.value!==null&&(typeof op.value!=='object'||Array.isArray(op.value))))return res.sendStatus(400);const account=data.accounts[current.uid];if(!changes.length&&req.body.revision===account.revision)return res.json({unchanged:true,revision:account.revision});if(!account.batches.includes(batch)){for(const op of changes){const collection=account.collections[op.collection]??={};if(op.value===null){delete collection[op.id];continue;}let value=op.value;const remote=collection[op.id];if(op.collection==='playlists'&&op.base&&!remote)continue;if(op.collection==='playlists'&&remote&&op.base)value=mergePlaylistEdit(remote,op.base,op.value);collection[op.id]=value;}account.revision++;account.batches.push(batch);account.batches=account.batches.slice(-1000);write(data);}res.json({collections:account.collections,revision:account.revision});}catch{res.status(500).json({error:'Your library could not be synced. Changes stay saved on this device.'});}});

// Social data is separate from Google identity and defaults to private.
function social(a:any){return a.social||{name:a.profile?.displayName||'Listener',picture:a.profile?.photoURL||'',recapPublic:false,historyPublic:false,publicPlaylists:[],following:[]};}
function publicUser(uid:string,a:any,data:any){const v=social(a);return {id:uid,name:v.name,picture:v.picture,followers:Object.entries(data.accounts).filter(([,other]:any)=>social(other).following.includes(uid)).length,following:v.following.length};}
type StoredStamp = Pick<ListeningStamp,'id'|'reaction'|'x'|'y'|'rotation'> & {uid:string};
type FeedRecord = {
  until: number;
  likes: string[];
  reactions?: Record<string, Exclude<ListeningReaction,'heart'>>;
  stamps?: StoredStamp[];
  comments: { id: string; uid: string; text: string; createdAt: number }[];
};

function feedAuthor(uid: string, account: any) {
  const profile = social(account);
  return { id: uid, name: profile.name, picture: typeof profile.picture === 'string' && /^https:\/\//i.test(profile.picture) ? profile.picture : undefined };
}

function canSeeFeedPost(data: any, viewer: string, owner: string) {
  const account = data.accounts[owner];
  return accessOf(account) === 'approved' && social(account).historyPublic === true
    && (viewer === owner || social(data.accounts[viewer]).following.includes(owner));
}

function edgePoint(edge: number, position: number) {
  const along = Math.min(.88, Math.max(.12, position));
  if (edge === 0) return {x:0,y:along};
  if (edge === 1) return {x:1,y:along};
  if (edge === 2) return {x:along,y:0};
  return {x:along,y:1};
}

function legacyStamp(uid: string, owner: string, post: string, reaction: ListeningReaction): StoredStamp {
  const bytes = createHash('sha256').update(JSON.stringify([uid, owner, post, reaction])).digest();
  return {
    id:'legacy-' + bytes.toString('hex').slice(0,24), uid, reaction,
    ...edgePoint(bytes[12] % 4, .12 + bytes[13]/255 * .76), rotation:bytes[14] % 17 - 8,
  };
}

function stampsByUser(record: FeedRecord | undefined, owner: string, post: string) {
  const byUser = new Map<string, StoredStamp>();
  for (const uid of record?.likes ?? []) byUser.set(uid,legacyStamp(uid,owner,post,'heart'));
  for (const [uid,reaction] of Object.entries(record?.reactions ?? {})) {
    byUser.set(uid,legacyStamp(uid,owner,post,reaction));
  }
  for (const stamp of record?.stamps ?? []) {
    // Older versions allowed multiple stamps inside the cover. Keep the
    // newest one and project it onto the nearest edge once, deterministically.
    const distances = [stamp.x,1-stamp.x,stamp.y,1-stamp.y];
    const edge = distances.indexOf(Math.min(...distances));
    byUser.set(stamp.uid,{...stamp,...edgePoint(edge,edge < 2 ? stamp.y : stamp.x),
      rotation:Math.max(-8,Math.min(8,stamp.rotation))});
  }
  return byUser;
}

function stampPosition(stamps: Pick<StoredStamp,'x'|'y'>[]): Pick<StoredStamp,'x'|'y'|'rotation'> {
  let best = {...edgePoint(0,.5),rotation:0};
  let distance = -1;
  for (let attempt = 0; attempt < 16; attempt++) {
    const candidate = {...edgePoint(randomInt(4), randomInt(120,881)/1000),rotation:randomInt(-8,9)};
    const gap = stamps.reduce((nearest, stamp) =>
      Math.min(nearest, (stamp.x-candidate.x)**2 + (stamp.y-candidate.y)**2), Infinity);
    if (gap > distance) { best = candidate; distance = gap; }
    if (gap >= .24**2) break;
  }
  return best;
}

function feedStats(record: FeedRecord | undefined, viewer: string, data: any, owner: string, post: string) {
  const visible = (uid: string) => accessOf(data.accounts[uid]) === 'approved' && canSeeFeedPost(data,uid,owner);
  const comments = (record?.comments ?? []).filter(comment => visible(comment.uid));
  const reactions: Partial<Record<ListeningReaction, number>> = {};
  let reaction: ListeningReaction | null = null;
  const stamps: ListeningStamp[] = [];
  for (const [uid,stamp] of stampsByUser(record,owner,post)) {
    if (!visible(uid)) continue;
    reactions[stamp.reaction] = (reactions[stamp.reaction] ?? 0) + 1;
    const mine = uid === viewer;
    if (mine) reaction = stamp.reaction;
    const {uid: authorId,...placement} = stamp;
    stamps.push({...placement,author:{id:authorId,name:social(data.accounts[uid]).name},mine});
  }
  return {likes:reactions.heart ?? 0,liked:reaction === 'heart',comments,reactions,reaction,stamps};
}

function setFeedReaction(record: FeedRecord, owner: string, post: string, viewer: string, reaction: ListeningReaction | null, id?: string) {
  const byUser = stampsByUser(record,owner,post);
  const current = byUser.get(viewer);
  if (!reaction) byUser.delete(viewer);
  else if ((!id || current?.id !== id) && current?.reaction !== reaction) {
    if (!current && byUser.size >= 100) return false;
    byUser.delete(viewer);
    byUser.set(viewer,{uid:viewer,id:id ?? randomBytes(16).toString('hex'),reaction,
      ...stampPosition([...byUser.values(),...(current ? [current] : [])])});
  }
  record.stamps = [...byUser.values()];
  record.likes = [];
  delete record.reactions;
  return true;
}

router.get('/listening-feed', (_req, res) => {
  try {
    const data = read(), viewer: string = res.locals.account.uid;
    const since = Date.now() - feedWindow;
    const recentPosts = (owner: string) => {
      if (!canSeeFeedPost(data, viewer, owner)) return [];
      const account = data.accounts[owner], author = feedAuthor(owner, account);
      const plays = Object.entries(account.collections?.history || {}) as [string, { playedAt: number; trackId: string; track?: Track }][];
      const uniqueTracks = new Set<string>();
      const posts: ListeningPost[] = [];
      for (const [id, play] of plays.filter(([, play]) => Number.isFinite(play?.playedAt) && play.playedAt >= since && play.playedAt <= since + feedWindow).sort((a,b) => b[1].playedAt-a[1].playedAt)) {
        const track = feedTrack(play.track || account.collections?.tracks?.[play.trackId]);
        if (!track || (owner !== viewer && uniqueTracks.has(track.id))) continue;
        const stats = feedStats(account.feedInteractions?.[id], viewer, data, owner, id);
        if (owner === viewer && !Object.keys(stats.reactions).length && !stats.comments.length) continue;
        uniqueTracks.add(track.id);
        posts.push({ id, author, playedAt: play.playedAt, track, previewable: track.source === 'ytmusic', likes: stats.likes, liked: stats.liked, reactions: stats.reactions, reaction: stats.reaction, stamps: stats.stamps, comments: stats.comments.length });
        if (posts.length === 12) break;
      }
      return posts;
    };
    const followed = [...new Set<string>(social(data.accounts[viewer]).following)].filter(uid => uid !== viewer);
    res.json({ posts: mixListeningPosts(followed.map(recentPosts)), ownPosts: recentPosts(viewer) });
  } catch { res.sendStatus(500); }
});

router.all('/listening-feed/:owner/:post', (req,res) => {
  if (req.method !== 'GET' && req.method !== 'POST') return res.sendStatus(405);
  if (req.method === 'POST' && !sameOrigin(req, true)) return res.sendStatus(403);
  try {
    const data = read(), viewer: string = res.locals.account.uid;
    const {owner, post} = req.params;
    if (!canSeeFeedPost(data, viewer, owner)) return res.sendStatus(404);
    const account = data.accounts[owner], history = account.collections?.history || {};
    const now = Date.now(), play = Object.hasOwn(history, post) ? history[post] : undefined;
    if (!Number.isFinite(play?.playedAt) || play.playedAt > now || play.playedAt < now - feedWindow) return res.sendStatus(404);
    const interactions: Record<string, FeedRecord> = account.feedInteractions ?? {};
    const record: FeedRecord = Object.hasOwn(interactions, post) ? interactions[post] : { until: play.playedAt + feedWindow, likes: [], comments: [] };
    if (req.method === 'POST') {
      const body = req.body;
      if (body?.stamp && typeof body.stamp.id === 'string' && /^[a-f0-9-]{36}$/i.test(body.stamp.id)
        && (body.stamp.reaction === null || isListeningReaction(body.stamp.reaction))) {
        if (!setFeedReaction(record,owner,post,viewer,body.stamp.reaction,body.stamp.id)) {
          return res.status(409).json({error:'This listen has reached its reaction limit.'});
        }
      } else if (typeof body?.liked === 'boolean') {
        const choice = body.liked ? 'heart' : null;
        if (!setFeedReaction(record,owner,post,viewer,choice)) return res.sendStatus(409);
      } else if (body?.reaction === null || isListeningReaction(body?.reaction)) {
        if (!setFeedReaction(record,owner,post,viewer,body.reaction)) return res.sendStatus(409);
      } else if (typeof body?.text === 'string' && body.text.trim() && body.text.trim().length <= 500
        && typeof body.id === 'string' && /^[a-f0-9-]{36}$/i.test(body.id)) {
        if (!record.comments.some(comment => comment.id === body.id && comment.uid === viewer)) {
          if (record.comments.length >= 100) return res.sendStatus(409);
          record.comments.push({ id: body.id, uid: viewer, text: body.text.trim(), createdAt: now });
        }
      } else return res.sendStatus(400);
      account.feedInteractions = Object.fromEntries([...Object.entries(interactions).filter(([id, item]) => id !== post && item.until >= now), [post, record]]);
      write(data);
    }
    const stats = feedStats(record, viewer, data, owner, post);
    res.json({ ...stats, comments: stats.comments.map(({uid, ...comment}) => ({...comment, author:feedAuthor(uid, data.accounts[uid])})) });
  } catch { res.sendStatus(500); }
});

router.get('/people',(req,res)=>{try{const d=read(),me=session(req,d);if(!me)return res.sendStatus(401);const q=String(req.query.q||'').trim().toLowerCase();res.json(Object.entries(d.accounts).filter(([id,a]:any)=>id!==me.uid&&accessOf(a)==='approved'&&(!q||social(a).name.toLowerCase().includes(q))).slice(0,100).map(([id,a]:any)=>({...publicUser(id,a,d),isFollowing:social(d.accounts[me.uid]).following.includes(id)})));}catch{res.sendStatus(500);}});
router.get('/profile/:id',(req,res)=>{try{const d=read(),me=session(req,d);if(!me)return res.sendStatus(401);const a=d.accounts[req.params.id];if(!a||accessOf(a)!=='approved')return res.sendStatus(404);const v=social(a),own=me.uid===req.params.id,c=a.collections||{};
if(req.query.summary==='avatar'){res.setHeader('Cache-Control','private, no-store');return res.json({picture:v.picture,name:v.name});}
if(req.query.summary==='1'){res.setHeader('Cache-Control','private, no-store');return res.json({...publicUser(req.params.id,a,d),isFollowing:social(d.accounts[me.uid]).following.includes(req.params.id),playlists:profilePlaylistPreviews(c,v.publicPlaylists,own),recap:own||v.recapPublic?[]:null,history:own||v.historyPublic?[]:null,...(own?{settings:v}:{})});}
const playlistDetails = (p:any) => {
 const tracks = (p.trackIds || []).map((id:string) => c.tracks?.[id]).filter(Boolean);
 const sort = p.playback?.sort;
 const selectedSort = ['custom', 'date-old', 'artist', 'album', 'title'].includes(sort) ? sort : 'date-new';
 return {
  id: p.id, title: p.title, description: p.description, artworkUrl: p.artworkUrl,
  tracks: sortPlaylistTracks(tracks, selectedSort, Array.isArray(p.customOrder) ? p.customOrder : [])
   .map(t => ({id:t.id,title:t.title,artist:t.artist,album:t.album,duration:t.duration,artworkUrl:t.artworkUrl,source:t.source,sourceId:t.sourceId,cloudKey:t.cloudKey})),
 };
};
if(typeof req.query.playlist==='string'){
 const id=req.query.playlist,p=Object.hasOwn(c.playlists||{},id)?c.playlists[id]:undefined;
 if(!p||p.savedFrom||(!own&&!v.publicPlaylists.includes(id)))return res.sendStatus(404);
 return res.json({name:v.name,playlists:[playlistDetails(p)]});
}
const history=Object.values(c.history||{}) as any[];const playlists=Object.values(c.playlists||{}).filter((p:any)=>!p.savedFrom&&(own||v.publicPlaylists.includes(p.id))).map(playlistDetails);const counts=new Map<string,{title:string,artist:string,count:number}>();for(const h of history){const t=h.track||c.tracks?.[h.trackId];if(t){const k=t.id||h.trackId,old=counts.get(k);counts.set(k,{title:t.title,artist:t.artist,count:(old?.count||0)+1});}}res.json({...publicUser(req.params.id,a,d),isFollowing:social(d.accounts[me.uid]).following.includes(req.params.id),playlists,recap:(own||v.recapPublic)?[...counts.values()].sort((x,y)=>y.count-x.count).slice(0,10):null,history:(own||v.historyPublic)?history.sort((x,y)=>y.playedAt-x.playedAt).slice(0,200).map(h=>({playedAt:h.playedAt,track:h.track||c.tracks?.[h.trackId]})):null,...(own?{settings:v}: {})});}catch{res.sendStatus(500);}});
router.post('/profile',(req,res)=>{if(!sameOrigin(req,true))return res.sendStatus(403);try{const d=read(),me=session(req,d);if(!me)return res.sendStatus(401);const a=d.accounts[me.uid],old=social(a),b=req.body;if(typeof b.name!=='string'||!b.name.trim()||b.name.length>80||typeof b.picture!=='string'||b.picture.length>1500000||!(b.picture===''||/^https:\/\//.test(b.picture)||/^data:image\/(png|jpeg|webp);base64,/.test(b.picture))||typeof b.recapPublic!=='boolean'||typeof b.historyPublic!=='boolean'||!Array.isArray(b.publicPlaylists)||b.publicPlaylists.some((x:any)=>typeof x!=='string'||!Object.hasOwn(a.collections?.playlists||{},x)||a.collections.playlists[x].savedFrom))return res.sendStatus(400);a.social={...old,name:b.name.trim(),picture:b.picture,recapPublic:b.recapPublic,historyPublic:b.historyPublic,publicPlaylists:[...new Set(b.publicPlaylists)]};write(d);res.json({ok:true});}catch{res.sendStatus(500);}});
router.post('/follow/:id',(req,res)=>{if(!sameOrigin(req,true))return res.sendStatus(403);try{const d=read(),me=session(req,d),id=req.params.id;if(!me)return res.sendStatus(401);if(id===me.uid||accessOf(d.accounts[id])!=='approved'||typeof req.body?.follow!=='boolean')return res.sendStatus(400);const a=d.accounts[me.uid],v=social(a);a.social={...v,following:req.body.follow?[...new Set([...v.following,id])]:v.following.filter((x:string)=>x!==id)};write(d);res.json({ok:true});}catch{res.sendStatus(500);}});
router.get('/connections/:id',(req,res)=>{try{const d=read(),me=session(req,d);if(!me)return res.sendStatus(401);const a=d.accounts[req.params.id];if(!a||accessOf(a)!=='approved')return res.sendStatus(404);const following=social(a).following;res.json({following:following.filter((id:string)=>accessOf(d.accounts[id])==='approved').map((id:string)=>publicUser(id,d.accounts[id],d)),followers:Object.entries(d.accounts).filter(([,v]:any)=>accessOf(v)==='approved'&&social(v).following.includes(req.params.id)).map(([id,v]:any)=>publicUser(id,v,d))});}catch{res.sendStatus(500);}});

router.get('/listening/:id',(req,res)=>{try{const d=read(),me=session(req,d);if(!me)return res.sendStatus(401);const a=d.accounts[req.params.id];if(!a||accessOf(a)!=='approved')return res.sendStatus(404);const v=social(a),own=me.uid===req.params.id,c=a.collections||{};const history=(Object.values(c.history||{}) as any[]).map((h:any,i:number)=>({id:h.id||String(i),trackId:h.trackId,playedAt:h.playedAt,track:h.track||c.tracks?.[h.trackId]})).sort((x,y)=>y.playedAt-x.playedAt);const days=new Map<string,any>();if(own||v.recapPublic)for(const h of history){const day=Math.floor(h.playedAt/86400000)*86400000,key=day+':'+h.trackId,old=days.get(key);days.set(key,{day,trackId:h.trackId,track:h.track,count:(old?.count||0)+1});}res.json({name:v.name,recap:own||v.recapPublic?[...days.values()]:null,history:own||v.historyPublic?history:null});}catch{res.sendStatus(500);}});
router.get('/weekly/:id',(req,res)=>{try{const d=read(),me=session(req,d);if(!me)return res.sendStatus(401);const a=d.accounts[req.params.id];if(!a||accessOf(a)!=='approved')return res.sendStatus(404);if(me.uid!==req.params.id&&!social(a).recapPublic)return res.sendStatus(403);const supplied=Number(req.query.offset);if(a.weeklyOffset===undefined)a.weeklyOffset=Number.isFinite(supplied)&&Math.abs(supplied)<=840?supplied:180;const c=a.collections||{},entries=(Object.values(c.history||{}) as any[]).map(h=>({...h,track:h.track||c.tracks?.[h.trackId]}));const snapshots=snapshotWeeks(entries,Date.now(),a.weeklyRecaps||[],a.weeklyOffset);if(JSON.stringify(snapshots)!==JSON.stringify(a.weeklyRecaps)){a.weeklyRecaps=snapshots;write(d);}res.json(me.uid===req.params.id||social(a).historyPublic?snapshots:snapshots.map(w=>({...w,entries:w.entries.map((e,i)=>({...e,id:w.release+':'+i,playedAt:Math.floor((e.playedAt+a.weeklyOffset*60000)/86400000)*86400000-a.weeklyOffset*60000+43200000}))})));}catch{res.sendStatus(500);}});
export default router;
