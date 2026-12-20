import {test} from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {VisitorAccess} from '../src/server/admin/VisitorAccess.js';
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawn,spawnSync} from 'node:child_process';

test('Windows controller action executes ban/allow and IP blocks against the real admin API',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'sonora-controller-'));const access=new VisitorAccess(dir),app=express();app.use(express.json());app.use('/admin',access.adminRouter());app.use(access.middleware);app.get('/api/test',(_q,r)=>r.json({ok:true}));const server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));const base='http://127.0.0.1:'+(server.address() as any).port;
 const proxy={'X-Forwarded-For':'203.0.113.17','Tailscale-Funnel-Request':'?1','User-Agent':'Mozilla/5.0 (iPhone) Version/18.0 Safari/604.1'};
 try{
  const response=await fetch(base+'/api/test',{headers:proxy});const cookie=response.headers.get('set-cookie')!.split(';')[0];const headers={'X-Sonora-Admin':access.token};
  const user=(await(await fetch(base+'/admin/users',{headers})).json()).users[0];assert.equal(user.ip,'203.0.113.17');assert.equal(user.connection,'Public tunnel');assert.match(user.browser,/Safari/);
  const source=readFileSync('scripts/server-control.ps1','utf8');const start=source.indexOf('function Set-SelectedAccess('),end=source.indexOf('$banUser.Add_Click',start);const fn=source.slice(start,end);
  const script=`$ErrorActionPreference='Stop'\nAdd-Type -AssemblyName System.Windows.Forms\nAdd-Type -AssemblyName System.Net.Http\n$script:adminBaseUrl='${base}/admin'\n$script:userHttp=New-Object System.Net.Http.HttpClient\n$script:userHttp.DefaultRequestHeaders.Add('X-Sonora-Admin','${access.token}')\n$script:selectedVisitorId='${user.id}'\n$script:userAction=$null\n$userResult=New-Object System.Windows.Forms.Label\n$banUser=New-Object System.Windows.Forms.Button\n$allowUser=New-Object System.Windows.Forms.Button\n$banIP=New-Object System.Windows.Forms.Button\n$allowIP=New-Object System.Windows.Forms.Button\nfunction Set-AdminHeader { return $true }\n${fn}\nforeach($scope in @('visitor','ip')) { foreach($blocked in @($true,$false)) { Set-SelectedAccess $blocked $scope; if(-not $script:userAction){throw $userResult.Text};$r=$script:userAction.GetAwaiter().GetResult();if(-not $r.IsSuccessStatusCode){throw $r.Content.ReadAsStringAsync().GetAwaiter().GetResult()};Write-Output ($scope+':'+$blocked+':'+[int]$r.StatusCode);$r.Dispose();$script:userAction=$null } }\n$script:userHttp.Dispose()`;
  const scriptPath=join(dir,'check-controller.ps1');writeFileSync(scriptPath,script);
  const result=await new Promise<{code:number|null;out:string}>((resolve,reject)=>{const p=spawn(join(process.env.SystemRoot!,'System32/WindowsPowerShell/v1.0/powershell.exe'),['-NoProfile','-STA','-ExecutionPolicy','Bypass','-File',scriptPath],{windowsHide:true});let out='';p.stdout.on('data',d=>out+=d);p.stderr.on('data',d=>out+=d);p.on('error',reject);p.on('close',code=>resolve({code,out}));});
  assert.equal(result.code,0,result.out);assert.equal((result.out.match(/:200/g)||[]).length,4,result.out);
  await fetch(base+'/admin/access',{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({id:user.id,scope:'ip',blocked:true})});
  assert.equal((await fetch(base+'/api/test',{headers:proxy})).status,403,'Fresh cookie must not bypass IP block');
  assert.equal((await fetch(base+'/api/test',{headers:{...proxy,'X-Forwarded-For':'203.0.113.18'}})).status,200,'Another IP stays allowed');
  await fetch(base+'/admin/access',{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({id:user.id,scope:'ip',blocked:false})});
  assert.equal((await fetch(base+'/api/test',{headers:{...proxy,Cookie:cookie}})).status,200);
  assert.equal((access as any).clientAddress({socket:{remoteAddress:'203.0.113.4'},headers:{'x-forwarded-for':'1.2.3.4'}}).ip,'203.0.113.4','Untrusted direct client cannot spoof forwarded IP');
 }finally{access.close();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));rmSync(dir,{recursive:true,force:true});}
});

test('controller resolves custom ports exactly as the server does', () => {
 const dir = mkdtempSync(join(tmpdir(), 'sonora-controller-ports-'));
 const runner = resolve('scripts/server-control-runner.cjs');
 const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !['PORT','SONORA_ADMIN_PORT','DOTENV_KEY'].includes(name.toUpperCase())));
 const run = (overrides: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, [runner, '--ports'], {
  cwd: dir, env: { ...env, ...overrides }, encoding: 'utf8', windowsHide: true, timeout: 5_000,
 });
 const ports = (overrides?: NodeJS.ProcessEnv) => {
  const result = run(overrides);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
 };
 try {
  assert.deepEqual(ports(), { serverPort: 3000, adminPort: 3002 });
  writeFileSync(join(dir, '.env'), 'PORT="43210" # custom server port\n');
  assert.deepEqual(ports(), { serverPort: 43210, adminPort: 43212 });
  writeFileSync(join(dir, '.env'), 'PORT=43210\nSONORA_ADMIN_PORT="43230"\n');
  assert.deepEqual(ports(), { serverPort: 43210, adminPort: 43230 });
  assert.deepEqual(ports({ PORT: '43300', SONORA_ADMIN_PORT: '43310' }), { serverPort: 43300, adminPort: 43310 });
  const invalid = run({ SONORA_ADMIN_PORT: '43210' });
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
  assert.match(invalid.stderr, /distinct PORT and SONORA_ADMIN_PORT/);
 } finally {
  rmSync(dir, { recursive: true, force: true });
 }
});

test('Windows controller hides on window close, allows shutdown, and stays open if tray exit cannot stop Sonora', {
 skip: process.platform !== 'win32',
}, async () => {
 const dir = mkdtempSync(join(tmpdir(), 'sonora-controller-close-'));
 try {
  const source = readFileSync('scripts/server-control.ps1', 'utf8');
  const handlers = source.slice(source.indexOf('$exitItem.Add_Click'), source.indexOf('$form.Add_Resize'));
  const script = [
   "$ErrorActionPreference = 'Stop'",
   'Add-Type -AssemblyName System.Windows.Forms',
   '$script:quitting = $false',
   '$script:canStop = $false',
   '$script:stopCalls = 0',
   '$script:showCalls = 0',
   'function Show-Control { $script:showCalls++ }',
   'function Stop-Sonora { $script:stopCalls++; return $script:canStop }',
   '$form = [pscustomobject]@{ onClosing = $null; hidden = $false; closed = $false }',
   '$form | Add-Member ScriptMethod Add_FormClosing { param($handler) $this.onClosing = $handler }',
   '$form | Add-Member ScriptMethod Hide { $this.hidden = $true }',
   '$form | Add-Member ScriptMethod Close { $this.closed = $true }',
   '$exitItem = [pscustomobject]@{ onClick = $null }',
   '$exitItem | Add-Member ScriptMethod Add_Click { param($handler) $this.onClick = $handler }',
   handlers,
   'function Test-FormClose($reason, $expected) {',
   ' $form.hidden = $false',
   ' $argsForClose = New-Object System.Windows.Forms.FormClosingEventArgs($reason, $false)',
   ' & $form.onClosing $form $argsForClose',
   ' if ($argsForClose.Cancel -ne $expected -or $form.hidden -ne $expected) { throw "Unexpected behavior for $reason" }',
   '}',
   'Test-FormClose UserClosing $true',
   'Test-FormClose WindowsShutDown $false',
   'Test-FormClose TaskManagerClosing $false',
   '& $exitItem.onClick',
   'if ($form.closed -or $script:quitting -or $script:stopCalls -ne 1 -or $script:showCalls -ne 1) { throw "Tray exit did not show the stop failure" }',
   '$script:canStop = $true',
   '& $exitItem.onClick',
   'if (-not $form.closed -or -not $script:quitting -or $script:stopCalls -ne 2) { throw "Tray did not close after a successful stop" }',
   'Test-FormClose UserClosing $false',
  ].join('\n');
  const scriptPath = join(dir, 'check-close.ps1');
  writeFileSync(scriptPath, script);
  const result = await new Promise<{ code: number | null; out: string }>((resolve, reject) => {
   const child = spawn(join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], { windowsHide: true });
   let out = '';
   child.stdout.on('data', chunk => out += chunk);
   child.stderr.on('data', chunk => out += chunk);
   child.on('error', reject);
   child.on('close', code => resolve({ code, out }));
  });
  assert.equal(result.code, 0, result.out);
 } finally {
  rmSync(dir, { recursive: true, force: true });
 }
});


test('a tray-managed server exits when its controller pipe closes', async () => {
 const directory = mkdtempSync(join(tmpdir(), 'sonora-tray-lifetime-'));
 const scripts = join(directory, 'scripts');
 mkdirSync(scripts);
 const runner = join(scripts, 'server-control-runner.cjs');
 copyFileSync(resolve('scripts/server-control-runner.cjs'), runner);
 writeFileSync(join(scripts, 'start-server.mjs'), [
  "import { createServer } from 'node:http';",
  "const server = createServer((_, response) => response.end('isolated Sonora fixture'));",
  "server.listen(0, '127.0.0.1', () => process.send(server.address().port));",
 ].join('\n'));

 const child = spawn(process.execPath, [runner, '--managed'], {
  cwd: directory, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore', 'ipc'],
 });
 const closed = once(child, 'close');
 try {
  child.stdin.write('start\n');
  const [port] = await once(child, 'message', { signal: AbortSignal.timeout(5_000) });
  assert.ok(Number.isInteger(port) && port > 0);
  const fixtureUrl = 'http://127.0.0.1:' + port;
  assert.equal(await (await fetch(fixtureUrl, { signal: AbortSignal.timeout(2_000) })).text(), 'isolated Sonora fixture');
  const stopped = once(child, 'exit', { signal: AbortSignal.timeout(3_000) });
  child.stdin.end();
  assert.deepEqual(await stopped, [0, null]);
  await assert.rejects(fetch(fixtureUrl, { signal: AbortSignal.timeout(1_000) }), { name: 'TypeError' });
 } finally {
  if (child.exitCode === null && child.signalCode === null) child.kill();
  await closed;
  rmSync(directory, { recursive: true, force: true });
 }
});
