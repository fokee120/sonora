import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { sourceChanges } from './studioSource.js';

export type SourceHistory = {
  id:string;
  createdAt:number;
  prompt:string;
  message:string;
  provider:string;
  patch:string;
  changes:ReturnType<typeof sourceChanges>;
  state:'deploying'|'deployed'|'failed'|'reverting'|'reverted';
  revertedAt?:number;
  error?:string;
};
const historyDirectory = (root:string) => join(root,'.sonora','studio-source-history');
const validId = (id:unknown): id is string => typeof id==='string' && /^[a-f0-9-]{36}$/.test(id);

export function saveSourceHistory(root:string, record:SourceHistory) {
  if (!validId(record.id)) throw new Error('Invalid source history ID.');
  const directory = historyDirectory(root);
  mkdirSync(directory,{recursive:true});
  const target = join(directory,record.id+'.json');
  writeFileSync(target+'.tmp',JSON.stringify(record),{mode:0o600});
  renameSync(target+'.tmp',target);
}

export function loadSourceHistory(root:string, id:unknown):SourceHistory|undefined {
  if (!validId(id)) return;
  try { return JSON.parse(readFileSync(join(historyDirectory(root),id+'.json'),'utf8')); }
  catch(error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function listSourceHistory(root:string) {
  try {
    return readdirSync(historyDirectory(root)).filter(file=>file.endsWith('.json'))
      .map(file=>loadSourceHistory(root,file.slice(0,-5)))
      .flatMap(record=>record ? [{
        id:record.id,createdAt:record.createdAt,prompt:record.prompt,message:record.message,provider:record.provider,
        state:record.state,revertedAt:record.revertedAt,error:record.error,files:record.changes.map(change=>change.file),
      }] : []).sort((a,b)=>b.createdAt-a.createdAt);
  } catch(error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
