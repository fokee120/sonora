import express from 'express';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { readPublishedStudioThemes, readStudioTheme, type PublishedStudio } from '../../lib/themeStudio.js';
import type { authenticatedAccount } from './googleLibrary.js';
import { studioCodexExecutable } from '../studioCodex.js';

type Publication = Pick<PublishedStudio,'themes'|'revision'>;
type Account = ReturnType<typeof authenticatedAccount>;

function canPublish(account: Account) {
  const owner = process.env.SONORA_THEME_OWNER_UID?.trim();
  return !!owner && account?.access === 'approved' && account.uid === owner;
}

function sameOrigin(req: express.Request) {
  const origin = req.get('Origin');
  const site = req.get('Sec-Fetch-Site');
  if (!origin || (site && site !== 'same-origin')) return false;
  try {
    const url = new URL(origin);
    const configured = process.env.SONORA_PUBLIC_ORIGIN;
    if (configured && url.origin === new URL(configured).origin) return true;
    const protocol = req.secure || req.get('X-Forwarded-Proto') === 'https' ? 'https:' : 'http:';
    return url.host === req.get('Host') && url.protocol === protocol;
  } catch { return false; }
}

export function studioPublishingRouter(filename = path.join(process.cwd(), '.sonora', 'published-theme.json')) {
  const router = express.Router();
  const readPublication = (): Publication => {
    try {
      const raw = JSON.parse(readFileSync(filename, 'utf8'));
      return { themes:readPublishedStudioThemes(raw.themes,raw.theme), revision:typeof raw.revision === 'string' ? raw.revision : null };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { themes:[], revision:null };
      throw error;
    }
  };
  router.use((_req,res,next) => { res.setHeader('Cache-Control','private, no-store'); next(); });
  router.get('/published', (_req,res) => {
    const account:Account = res.locals.account;
    if (account?.access !== 'approved') return res.sendStatus(403);
    try {
      const owner = canPublish(account);
      return res.json({ ...readPublication(), theme:null, canPublish:owner, ...(owner && studioCodexExecutable() && {canUseCodex:true}) });
    }
    catch { return res.status(500).json({ error:'The published theme could not be read.' }); }
  });
  const write: express.RequestHandler = (req,res) => {
    if (!canPublish(res.locals.account) || !sameOrigin(req)) {
      res.status(403).json({ error:'Only the Sonora server owner can publish a theme.' }); return;
    }
    const theme = req.method === 'PUT' ? readStudioTheme(req.body?.theme) : null;
    if (req.method === 'PUT' && !theme) { res.status(400).json({ error:'Choose a valid Sonora theme.' }); return; }
    try {
      const current = readPublication();
      if (req.body?.revision !== current.revision) {
        res.status(409).json({ error:'The server theme changed. Review the current theme and try again.' }); return;
      }
      const base = theme?.base ?? req.body?.base;
      if (!theme && !current.themes.some(item => item.base === base)) {
        res.status(404).json({ error:'This theme has no published edits.' }); return;
      }
      const themes = current.themes.filter(item => item.base !== base);
      if (theme) themes.push(theme);
      const next = { themes, revision:randomUUID() };
      mkdirSync(path.dirname(filename), {recursive:true});
      const temp = filename + '.tmp';
      writeFileSync(temp, JSON.stringify(next), {mode:0o600});
      renameSync(temp, filename);
      res.json({ ...next, theme:null, canPublish:true, ...(studioCodexExecutable() && {canUseCodex:true}) });
    } catch {
      res.status(500).json({ error:'The server theme could not be saved.' });
    }
  };
  router.put('/published', write);
  router.delete('/published', write);
  return router;
}
