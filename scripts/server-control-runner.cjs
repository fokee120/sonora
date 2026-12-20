// Run the server in the same process as the tray launcher entry point.
const { Console } = require('node:console');
const fs = require('node:fs');
const path = require('node:path');

if (process.argv[2] === '--ports') {
  process.env.DOTENV_CONFIG_QUIET = 'true';
  require('dotenv').config();
  const serverPort = Number(process.env.PORT || 3000);
  const adminPort = Number(process.env.SONORA_ADMIN_PORT || serverPort + 2);
  const validPort = port => Number.isInteger(port) && port > 0 && port <= 65535;
  if (!validPort(serverPort) || !validPort(adminPort) || serverPort === adminPort) {
    process.stderr.write('Configure distinct PORT and SONORA_ADMIN_PORT values from 1 to 65535.\n');
    process.exitCode = 1;
  } else {
    process.stdout.write(JSON.stringify({ serverPort, adminPort }));
  }
  return;
}

const root = path.resolve(__dirname, '..');
const logPath = path.join(root, '.sonora', 'logs', 'server-control.log');
fs.mkdirSync(path.dirname(logPath), { recursive: true });
const log = fs.createWriteStream(logPath, { flags: 'a' });
log.on('error', error => {
  process.stderr.write(`Cannot write server log: ${error.message}\n`);
  process.exit(1);
});
global.console = new Console({ stdout: log, stderr: log, colorMode: false });
process.on('uncaughtExceptionMonitor', error => {
  try { fs.appendFileSync(logPath, `${error.stack || error}\n`); } catch {}
});
const start = () => import('./start-server.mjs');
if (process.argv[2] === '--managed') {
  process.env.SONORA_MANAGED_FUNNEL = '1';
  const stop = () => process.exit(0);
  process.stdin.once('end', stop);
  process.stdin.once('error', stop);
  process.stdin.once('data', start);
} else {
  void start();
}
