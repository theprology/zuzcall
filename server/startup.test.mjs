import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,symlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
test('a release symlink starts the HTTP service instead of exiting silently',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'zeuxvc-entry-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const link=join(dir,'entry.mjs');await symlink(fileURLToPath(new URL('./server.mjs',import.meta.url)),link);
 const child=spawn(process.execPath,[link],{env:{...process.env,VOICE_APP_TOKEN:'test-token-'.repeat(5),OPENAI_API_KEY:'test-key',PORT:'0',HOST:'127.0.0.1'},stdio:['ignore','pipe','pipe']});
 t.after(()=>{child.kill();});
 await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(new Error('server did not start')),3000);
  child.stdout.on('data',data=>{if(String(data).includes('relay started')){clearTimeout(timer);resolve();}});
  child.once('exit',code=>{clearTimeout(timer);reject(new Error('server exited before ready: '+code));});
  child.once('error',reject);
 });
 assert.equal(child.exitCode,null);
});
