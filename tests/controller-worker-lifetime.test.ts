import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

function running(pid: number) {
  try { return process.kill(pid, 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

async function waitFor<T>(read: () => Promise<T | undefined>, message: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(25);
  }
  throw new Error(message);
}

for (const shutdown of ['controller', 'server', 'stop'] as const) {
  test('the Windows tray cleans up its worker after ' + shutdown + ' shutdown', {
    skip: process.platform !== 'win32',
  }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sonora-managed-worker-'));
    const scripts = join(dir, 'scripts');
    const controllerPath = join(dir, 'controller.ps1');
    const rootVariable = dir.replaceAll("'", "''");
    let controller: ReturnType<typeof spawn> | undefined;
    let pids: { server: number; worker: number } | undefined;
    try {
      await mkdir(scripts);
      await mkdir(join(dir, 'dist'));
      await writeFile(join(dir, 'dist', 'server.cjs'), '');
      await copyFile('scripts/server-control-runner.cjs', join(scripts, 'server-control-runner.cjs'));
      await writeFile(join(scripts, 'worker.cjs'), [
        "const { writeFileSync } = require('node:fs');",
        "writeFileSync('ready.json', JSON.stringify({ server: Number(process.env.SONORA_FIXTURE_SERVER), worker: process.pid }));",
        "setTimeout(() => {}, 15000);",
      ].join('\n'));
      await writeFile(join(scripts, 'provider.ps1'), [
        "$info = New-Object System.Diagnostics.ProcessStartInfo",
        "$info.FileName = $env:SONORA_FIXTURE_NODE",
        "$info.Arguments = 'scripts/worker.cjs'",
        "$info.UseShellExecute = $false",
        "$info.CreateNoWindow = $true",
        "$worker = [System.Diagnostics.Process]::Start($info)",
        "$worker.WaitForExit()",
      ].join('\r\n'));
      await writeFile(join(scripts, 'start-server.mjs'), [
        "import { spawn } from 'node:child_process';",
        "import { join } from 'node:path';",
        "const powershell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');",
        "spawn(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/provider.ps1'], {",
        "  windowsHide: true, stdio: 'ignore',",
        "  env: { ...process.env, SONORA_FIXTURE_SERVER: String(process.pid), SONORA_FIXTURE_NODE: process.execPath },",
        "});",
        "setTimeout(() => {}, 15000);",
      ].join('\n'));

      const source = await readFile('scripts/server-control.ps1', 'utf8');
      const start = source.slice(source.indexOf('function Start-Sonora {'), source.indexOf('function Show-Control'));
      const jobSource = resolve('scripts/ServerProcessJob.cs').replaceAll("'", "''");
      await writeFile(controllerPath, [
        "$ErrorActionPreference = 'Stop'",
        "$root = '" + rootVariable + "'",
        "$jobSource = '" + jobSource + "'",
        "if (Test-Path -LiteralPath $jobSource) { Add-Type -Path $jobSource }",
        "$runner = Join-Path $root 'scripts/server-control-runner.cjs'",
        "$logFile = Join-Path $root 'controller.log'",
        "$logBox = [pscustomobject]@{}",
        "$logBox | Add-Member ScriptMethod Clear {}",
        "$status = [pscustomobject]@{ Text = '' }",
        "$memory = [pscustomobject]@{ Text = '' }",
        "$script:serverProcess = $null",
        "$script:serverJob = $null",
        "function Test-ServerPort { return $false }",
        "function Add-Log([string]$message) { [Console]::WriteLine($message) }",
        start,
        "Start-Sonora",
        "if (-not $script:serverProcess) { exit 1 }",
        "while (!(Test-Path -LiteralPath (Join-Path $root 'stop.flag'))) { Start-Sleep -Milliseconds 25 }",
        "if (!(Stop-Sonora)) { exit 1 }",
      ].join('\r\n'));
      controller = spawn(join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'), [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', controllerPath,
      ], { windowsHide: true, env: { ...process.env, NODE_PATH: resolve('node_modules') }, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      controller.stdout?.on('data', chunk => output += chunk);
      controller.stderr?.on('data', chunk => output += chunk);
      pids = await waitFor(async () => {
        assert.equal(controller!.exitCode, null, output);
        try { return JSON.parse(await readFile(join(dir, 'ready.json'), 'utf8')); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
        }
      }, 'the isolated server did not start its worker');
      assert.ok(pids && running(pids.server) && running(pids.worker));
      if (shutdown === 'server') {
        process.kill(pids.server);
      } else {
        const exited = once(controller, 'exit', { signal: AbortSignal.timeout(5000) });
        if (shutdown === 'controller') controller.kill();
        else await writeFile(join(dir, 'stop.flag'), '');
        const [code] = await exited;
        if (shutdown === 'stop') assert.equal(code, 0, output);
      }
      await waitFor(async () => !running(pids!.worker) ? true : undefined, 'the server worker survived ' + shutdown + ' shutdown');
      assert.equal(running(pids.server), false);
      if (shutdown === 'server') assert.equal(controller.exitCode, null);
    } finally {
      if (controller?.exitCode === null && controller.signalCode === null) controller.kill();
      for (const pid of [pids?.server, pids?.worker]) {
        if (pid && running(pid)) {
          try { process.kill(pid); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
          await waitFor(async () => !running(pid) ? true : undefined, 'fixture process did not exit');
        }
      }
      await rm(dir, { recursive: true, force: true, maxRetries: 4 });
    }
  });
}
