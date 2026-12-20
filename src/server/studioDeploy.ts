import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

function run(root:string, entry:string, args:string[]) {
  return new Promise<void>((resolve,reject)=>{
    execFile(process.execPath,[join(root,'node_modules',entry),...args],{
      cwd:root,windowsHide:true,timeout:240_000,maxBuffer:1_000_000,
    },(error,stdout,stderr)=>{
      if (!error) return resolve();
      const details = (stdout+'\n'+stderr).trim().replace(/\x1b\[[\d;]*m/g,'').split(/\r?\n/).slice(-15).join('\n');
      reject(new Error(details || error.message));
    });
  });
}

export async function buildAndPublishStudio(root:string, onPhase:(phase:'checking'|'building'|'publishing')=>void) {
  const work = join(root,'.sonora');
  await mkdir(work,{recursive:true});
  const release = await mkdtemp(join(work,'studio-build-'));
  const stage = join(release,'dist'), live = join(root,'dist');
  try {
    onPhase('checking');
    await run(root,'typescript/bin/tsc',['--noEmit']);
    onPhase('building');
    await run(root,'vite/bin/vite.js',['build','--outDir',stage]);
    const index = await readFile(join(stage,'index.html'),'utf8');
    const worker = await readFile(join(stage,'sw.js'),'utf8');
    const entry = index.match(/\/assets\/(index-[\w-]+\.js)/)?.[1];
    if (!entry || !worker.includes('assets/'+entry)) throw new Error('The new frontend and service worker do not match.');
    await readFile(join(stage,'assets',entry));
    onPhase('publishing');
    for (const item of await readdir(stage)) {
      if (item==='index.html' || item==='sw.js') continue;
      await cp(join(stage,item),join(live,item),{recursive:true,force:true});
    }
    const previous = await readFile(join(live,'index.html'));
    await writeFile(join(release,'previous-index.html'),previous);
    await rename(join(stage,'index.html'),join(live,'index.html'));
    try { await rename(join(stage,'sw.js'),join(live,'sw.js')); }
    catch (error) {
      await rename(join(release,'previous-index.html'),join(live,'index.html'));
      throw error;
    }
    return entry;
  } finally {
    await rm(release,{recursive:true,force:true}).catch(()=>{});
  }
}
