import React,{useCallback,useEffect,useRef,useState} from 'react';
import {Cloud,RefreshCw,LogOut,Smartphone,Copy,Check,Trash2} from 'lucide-react';
import {useCloudAccount,hasAccountAccess,acceptCloudSession,beginCloudSignIn,finishCloudSignIn,signOutCloud,syncCloudLibrary,refreshCloudSession} from '../../lib/cloudAccount.js';
let googleScript:Promise<void>|null=null;
function loadGoogle(){return googleScript??=new Promise<void>((resolve,reject)=>{const script=document.createElement('script');script.src='https://accounts.google.com/gsi/client';script.async=true;script.onload=()=>resolve();script.onerror=()=>{googleScript=null;reject(Error('Google sign-in couldn’t load. Check your connection.'));};document.head.append(script);});}
type DeviceTokenInfo={id:string;label:string;createdAt:number;lastUsedAt:number;expiresAt:number};
const tokenDate=(value:number)=>new Date(value).toLocaleDateString(undefined,{year:'numeric',month:'short',day:'numeric'});
// Mints device tokens for the native app, which connects with a token instead
// of Google sign-in. The plaintext token is shown exactly once, here.
function ConnectAppSection(){
 const [tokens,setTokens]=useState<DeviceTokenInfo[]|null>(null),[fresh,setFresh]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[copied,setCopied]=useState(false);
 const load=useCallback(async()=>{try{const response=await fetch('/api/account/device-tokens',{cache:'no-store'});const data=await response.json().catch(()=>({}));if(!response.ok)throw Error(data.message||'Couldn’t load device tokens.');setTokens(data.tokens);}catch(e){setError(e instanceof Error?e.message:'Couldn’t load device tokens.');}},[]);
 useEffect(()=>{void load();},[load]);
 const generate=async()=>{setBusy(true);setError('');setCopied(false);try{const response=await fetch('/api/account/device-token',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({label:'iPhone app'})});const data=await response.json().catch(()=>({}));if(!response.ok)throw Error(data.message||data.error||'Couldn’t create a token.');setFresh(data.token);await load();}catch(e){setError(e instanceof Error?e.message:'Couldn’t create a token.');}finally{setBusy(false);}};
 const revoke=async(id:string)=>{setBusy(true);setError('');try{const response=await fetch('/api/account/device-token/'+id,{method:'DELETE'});if(!response.ok){const data=await response.json().catch(()=>({}));throw Error(data.message||'Couldn’t revoke that token.');}await load();}catch(e){setError(e instanceof Error?e.message:'Couldn’t revoke that token.');}finally{setBusy(false);}};
 const copy=async()=>{try{await navigator.clipboard.writeText(fresh);setCopied(true);}catch{setError('Copy failed — select the token and copy it manually.');}};
 const codeStyle:React.CSSProperties={fontFamily:'ui-monospace,SFMono-Regular,Menlo,monospace',fontSize:12,overflowWrap:'anywhere',background:'var(--surface,#ffffff08)',border:'1px solid var(--border,#ffffff14)',borderRadius:10,padding:'10px 12px'};
 return <div style={{display:'grid',gap:10,borderTop:'1px solid var(--border,#ffffff14)',paddingTop:14}}>
  <div className="section-heading"><div><h2>Connect iPhone app</h2><p>Sync the app without signing in with Google there.</p></div><Smartphone size={22}/></div>
  <p>In the Sonora app, open Settings → Connect to server, enter this server URL and paste a token:</p>
  <code style={codeStyle}>{window.location.origin}</code>
  {fresh?<>
   <code style={codeStyle}>{fresh}</code>
   <div className="account-actions"><button className="action-button" onClick={()=>void copy()}>{copied?<Check size={16}/>:<Copy size={16}/>}{copied?'Copied':'Copy token'}</button></div>
   <p role="status">Copy it now — for security it won’t be shown again. It stays valid for a year unless you revoke it below.</p>
  </>:<div className="account-actions"><button className="action-button" disabled={busy} onClick={()=>void generate()}><Smartphone size={16}/>Generate token</button></div>}
  {tokens&&tokens.length>0&&<div style={{display:'grid',gap:8}}>{tokens.map(token=><div key={token.id} style={{display:'flex',alignItems:'center',gap:10,flexWrap:'wrap'}}>
   <div style={{flex:'1 1 180px',minWidth:0}}><strong style={{fontSize:13}}>{token.label}</strong><br/><small style={{color:'var(--text-dim)',fontSize:12}}>Created {tokenDate(token.createdAt)} · {token.lastUsedAt?'Last used '+tokenDate(token.lastUsedAt):'Never used'} · Expires {tokenDate(token.expiresAt)}</small></div>
   <button className="text-button" disabled={busy} onClick={()=>void revoke(token.id)}><Trash2 size={14}/>Revoke</button>
  </div>)}</div>}
  {error&&<p role="alert">{error}</p>}
 </div>;
}
export function AccountCard(){const account=useCloudAccount(),button=useRef<HTMLDivElement>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 const savedAccount = hasAccountAccess();
 useEffect(()=>{if(savedAccount||!account.clientId||!account.nonce||account.authenticated)return;let active=true;void loadGoogle().then(()=>{if(!active||!button.current)return;const google=(window as any).google;google.accounts.id.initialize({client_id:account.clientId,nonce:account.nonce,callback:async(result:any)=>{setBusy(true);setError('');try{await beginCloudSignIn();const response=await fetch('/api/account/google',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({credential:result.credential})});const data=await response.json();if(!response.ok)throw Error(data.error||'Couldn’t sign in.');await acceptCloudSession(data.profile,data.expiresAt,data.access);}catch(e){finishCloudSignIn();setError(e instanceof Error?e.message:'Couldn’t sign in.');void refreshCloudSession();}finally{setBusy(false);}}});google.accounts.id.renderButton(button.current,{type:'standard',theme:'outline',size:'large',text:'signin_with',shape:'pill',width:Math.min(320,button.current.clientWidth)});}).catch(e=>setError(e.message));return()=>{active=false;};},[account.clientId,account.nonce,account.authenticated,savedAccount]);
 return <section className="settings-card account-card"><div className="section-heading"><div><h2>Your account</h2><p>Take your music with you.</p></div><Cloud size={22}/></div>{account.profile&&<div className="account-profile"><span>{account.profile.displayName?.slice(0,1)||'♪'}</span><div><strong>{account.profile.displayName||'Your Google account'}</strong><small>{account.profile.email}</small></div></div>}<p>Sign in with Google to sync playlists, saved songs, likes, listening history, and listening preferences across your devices. Audio downloads stay on each device.</p>{account.authenticated?<div className="account-actions"><button className="action-button" disabled={account.busy||busy} onClick={()=>void syncCloudLibrary()}><RefreshCw size={16}/>Sync now</button><button className="text-button" disabled={account.busy||busy} onClick={()=>void signOutCloud()}><LogOut size={16}/>Sign out</button></div>:savedAccount?<button className="action-button" onClick={()=>void refreshCloudSession()}><RefreshCw size={16}/>Reconnect to sync</button>:account.clientId?<div ref={button} className="google-signin-button" aria-label="Google sign-in"/>:<><button className="action-button" disabled>Sign in with Google</button>{account.ready&&<p>Google sign-in is being set up on this server.</p>}</>}{(busy||account.busy)&&<p role="status">Signing in and syncing your library…</p>}{account.status&&<p role="status">{account.status}</p>}{error&&<p role="alert">{error}</p>}{account.authenticated&&account.profile?.uid!=='guest'&&<ConnectAppSection/>}</section>;
}
