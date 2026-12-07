import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { chromium } from 'playwright-core';
const PORT=21994,BASE=`http://127.0.0.1:${PORT}`;
const env={...process.env,PORT:String(PORT),HOST:'127.0.0.1',NODE_ENV:'development',OTP_MODE:'dev',LOG_LEVEL:'error',DATA_DIR:fs.mkdtempSync(path.join(os.tmpdir(),'suhbat-pl-'))};
delete env.NODE_OPTIONS;delete env.NODE_TEST_CONTEXT;
const s=spawn(process.execPath,['server/src/index.js'],{env,stdio:'inherit'});
for(let i=0;i<200;i++){try{if((await fetch(BASE+'/healthz')).ok)break}catch{}await new Promise(r=>setTimeout(r,100))}
const b=await chromium.launch({executablePath:'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
const p=await (await b.newContext()).newPage();
const rows=[];
p.on('response',async r=>{if(/\.js/.test(r.url()))rows.push([r.url().replace(BASE,''),r.status(),r.headers()['cache-control'],r.headers()['content-encoding']||'',(await r.body().catch(()=>Buffer.alloc(0))).length])});
await p.goto(BASE+'/',{waitUntil:'networkidle'});
await p.reload({waitUntil:'networkidle'});
console.log(rows.length);
rows.sort((a,c)=>c[4]-a[4]).slice(0,25).forEach(r=>console.log(r.join(' | ')));
await b.close();s.kill();
