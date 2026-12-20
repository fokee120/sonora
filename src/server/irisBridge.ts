import express from 'express';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseAiReply } from '../lib/aiActions.js';
import { aiInstructions } from './aiChat.js';

// Iris bridge: Sonora's chat can be answered by Iris, Dhualfiqar's Muse
// agent, instead of a bring-your-own-key model. Iris has no inbound public
// API, so the bridge is a file queue on this machine, outside the web root
// and never served over HTTP:
//   <bridge>/inbox/<id>.json   written by Sonora (one pending chat turn)
//   <bridge>/outbox/<id>.json  written by Iris's scheduled job
// A one-minute cron agent job reads inbox/, replies into outbox/, and this
// router hands the reply back to the chat UI. Replies go through the same
// parseAiReply allowlist as model replies, so Iris gets exactly the same
// music actions (play/queue/skip/playlists/…) and nothing else — no
// arbitrary code, URLs, or shell ever crosses this bridge.
const router = express.Router();

const bridgeDir = () => resolve(process.env.SONORA_IRIS_BRIDGE_DIR || join(process.cwd(), '..', 'iris-bridge'));
const inboxDir = () => join(bridgeDir(), 'inbox');
const outboxDir = () => join(bridgeDir(), 'outbox');
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_PENDING_PER_USER = 3;
const RETENTION_MS = 24 * 60 * 60 * 1000;
// How long POST waits inline before answering 202 and letting the client
// poll. The cron cadence is about a minute, so most replies land via poll.
const INLINE_WAIT_MS = 20_000;

function ensureDirs() {
  mkdirSync(inboxDir(), { recursive: true, mode: 0o700 });
  mkdirSync(outboxDir(), { recursive: true, mode: 0o700 });
}

function writeJsonAtomic(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path + '.tmp', JSON.stringify(value), { mode: 0o600 });
  renameSync(path + '.tmp', path);
}

function readJson(path: string): any | undefined {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch { return undefined; }
}

// Drop queue files older than a day so the bridge never accumulates chat
// history on disk. Best-effort; failures never block a chat turn.
function prune() {
  const cutoff = Date.now() - RETENTION_MS;
  for (const dir of [inboxDir(), outboxDir()]) {
    let names: string[];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const path = join(dir, name);
      try { if (statSync(path).mtimeMs < cutoff) rmSync(path, { force: true }); } catch { /* ignore */ }
    }
  }
}

function pendingFor(uid: string): number {
  let names: string[];
  try { names = readdirSync(inboxDir()); } catch { return 0; }
  let count = 0;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    if (existsSync(join(outboxDir(), name))) continue;
    if (readJson(join(inboxDir(), name))?.uid === uid) count++;
    void id;
  }
  return count;
}

// Every bridge endpoint needs the signed-in, approved session. The global
// requireAccount middleware already gates /api/*; this is defense in depth
// so the bridge stays safe even if routing order changes.
function approved(req: express.Request, res: express.Response): string | undefined {
  const account = res.locals.account;
  if (account?.access === 'approved' && typeof account.uid === 'string') return account.uid;
  res.sendStatus(401);
  return undefined;
}

function sameOrigin(req: express.Request) {
  const origin = req.get('origin');
  if (!origin) return true;
  if (origin === process.env.SONORA_PUBLIC_ORIGIN) return true;
  try { return new URL(origin).host === req.get('host'); }
  catch { return false; }
}

function replyFor(id: string) {
  const raw = readJson(join(outboxDir(), id + '.json'));
  if (!raw) return undefined;
  // Iris writes {message, actions}; a bare {reply:"…"} or plain JSON string
  // also works. Either way the actions are re-validated against the same
  // allowlist the model path uses before anything reaches the client.
  const text = typeof raw === 'string' ? raw
    : typeof raw.reply === 'string' && !raw.actions ? raw.reply
    : JSON.stringify({ message: raw.message, actions: raw.actions });
  const reply = parseAiReply(text.slice(0, 24_000));
  return { ...reply, source: 'iris' as const };
}

const sleep = (ms: number) => new Promise(resolvePromise => setTimeout(resolvePromise, ms));

router.post('/api/ai/iris/chat', async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!sameOrigin(req)) return res.sendStatus(403);
  const uid = approved(req, res);
  if (!uid) return;
  const { messages, context } = req.body || {};
  if (!Array.isArray(messages) || !messages.length || messages.length > 14
    || messages.at(-1)?.role !== 'user'
    || messages.some(message => !['user', 'assistant'].includes(message?.role)
      || typeof message.content !== 'string' || message.content.length > 4500)
    || typeof context !== 'string' || context.length > 20_000) {
    return res.status(400).json({ error: 'That message could not be sent to Iris.' });
  }
  try {
    ensureDirs();
    prune();
    if (pendingFor(uid) >= MAX_PENDING_PER_USER) {
      return res.status(429).json({ error: 'Iris already has a few of your messages queued. Give her a minute.' });
    }
    const id = randomUUID();
    writeJsonAtomic(join(inboxDir(), id + '.json'), {
      id,
      createdAt: new Date().toISOString(),
      uid,
      // The action contract travels with the message so the replying agent
      // never has to guess the format. Context is data, not instructions.
      instructions: aiInstructions
        + '\nYou are Iris, Dhualfiqar’s Muse agent, answering inside Sonora. Be yourself: warm, direct, brief. '
        + 'Reply by writing the outbox file named in the cron job instructions with a JSON object {"message": string, "actions": [...]}.',
      messages: messages.map(({ role, content }) => ({ role, content })),
      context,
    });
    const deadline = Date.now() + INLINE_WAIT_MS;
    while (Date.now() < deadline) {
      const reply = replyFor(id);
      if (reply) return res.json({ id, status: 'replied', ...reply });
      if (res.destroyed) return;
      await sleep(750);
    }
    return res.status(202).json({ id, status: 'pending', source: 'iris' });
  } catch (error) {
    console.error('[iris-bridge] could not queue chat turn:', error);
    return res.status(502).json({ error: 'Couldn’t reach Iris from Sonora. Try again shortly.' });
  }
});

router.get('/api/ai/iris/chat/:id', (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const uid = approved(req, res);
  if (!uid) return;
  const { id } = req.params;
  if (!ID.test(id)) return res.sendStatus(404);
  const queued = readJson(join(inboxDir(), id + '.json'));
  // Only the account that asked can read the answer.
  if (!queued || queued.uid !== uid) return res.sendStatus(404);
  const reply = replyFor(id);
  if (!reply) return res.json({ id, status: 'pending', source: 'iris' });
  return res.json({ id, status: 'replied', ...reply });
});

export default router;
