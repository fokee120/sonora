import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const defaultPort = 8443;
type FunnelStatus = {
  TCP?: Record<string, { HTTPS?: boolean }>;
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
  AllowFunnel?: Record<string, boolean>;
};

function recordPublishedOrigin(host: string) {
  const url = 'https://' + host.replace(/:443$/, '');
  if (!process.env.SONORA_PUBLIC_ORIGIN) process.env.SONORA_PUBLIC_ORIGIN = url;
  console.log('[Funnel] Sonora is published at ' + url);
}

export async function ensureManagedFunnel(localPort: number) {
  if (process.env.SONORA_MANAGED_FUNNEL !== '1' || process.env.SONORA_TAILSCALE_FUNNEL === 'false') return;
  try {
    const origin = process.env.SONORA_PUBLIC_ORIGIN ? new URL(process.env.SONORA_PUBLIC_ORIGIN) : undefined;
    if (origin && (origin.protocol !== 'https:' || !origin.hostname.endsWith('.ts.net'))) return;
    const httpsPort = origin ? Number(origin.port || 443) : defaultPort;
    if (![443, 8443, 10000].includes(httpsPort)) throw new Error('Funnel requires HTTPS port 443, 8443, or 10000.');
    const programFiles = process.env.ProgramFiles || 'C:/Program Files';
    const installed = join(programFiles, 'Tailscale', 'tailscale.exe');
    const executable = process.platform === 'win32' ? existsSync(installed) ? installed : 'tailscale.exe' : 'tailscale';
    const options = { windowsHide: true, timeout: 12_000, maxBuffer: 128 * 1024 };
    const target = 'http://127.0.0.1:' + localPort;
    const result = await run(executable, ['funnel', 'status', '--json'], options);
    const status: FunnelStatus = JSON.parse(result.stdout || '{}') || {};
    const hosts = Object.entries(status.Web || {}).filter(([name]) => name.endsWith(':' + httpsPort));
    const current = hosts.find(([name, entry]) =>
      (!origin || name === origin.hostname + ':' + httpsPort)
      && status.AllowFunnel?.[name]
      && entry.Handlers?.['/']?.Proxy?.replace(/\/$/, '') === target);
    if (current) {
      recordPublishedOrigin(current[0]);
      return;
    }
    if (status.TCP?.[String(httpsPort)] || hosts.length) {
      throw new Error('HTTPS port ' + httpsPort + ' already has Tailscale routes. Existing routes were preserved.');
    }
    await run(executable, ['funnel', '--bg', '--https=' + httpsPort, target], options);
    const confirmation = await run(executable, ['funnel', 'status', '--json'], options);
    const configured: FunnelStatus = JSON.parse(confirmation.stdout || '{}') || {};
    const published = Object.entries(configured.Web || {}).find(([name, entry]) =>
      name.endsWith(':' + httpsPort) && configured.AllowFunnel?.[name] && entry.Handlers?.['/']?.Proxy === target);
    if (!published) throw new Error('Funnel is not active. Check Tailscale sign-in and tailnet policy.');
    recordPublishedOrigin(published[0]);
  } catch (error) {
    const detail = error instanceof Error ? error.message.split('\n')[0] : 'Unknown Tailscale error';
    console.warn('[Funnel] ' + detail);
  }
}
