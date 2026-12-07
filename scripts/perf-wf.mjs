import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { chromium } from 'playwright-core';
const PORT=21995,BASE=`http://127.0.0.1:${PORT}`;
const env={...process.env,PORT:String(PORT),HOST:'127.0.0.1',NODE_ENV:'development',OTP_MODE:'dev',LOG_LEVEL:'error',DATA_DIR:fs.mkdtempSync(path.join(os.tmpdir(),'suhbat-wf-'))};
delete env.NODE_OPTIONS;delete env.NODE_TEST_CONTEXT;
const s=spawn(process.execPath,['server/src/index.js'],{env,stdio:'inherit'});
for(let i=0;i<200;i++){try{if((await fetch(BASE+'/healthz')).ok)break}catch{}await new Promise(r=>setTimeout(r,100))}
const b=await chromium.launch({executablePath:'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
const ctx=await b.newContext();const p=await ctx.newPage();
await p.goto(BASE+'/',{waitUntil:'networkidle'});await p.waitForTimeout(1500);
const cdp=await ctx.newCDPSession(p);await cdp.send('Emulation.setCPUThrottlingRate',{rate:4});
await p.reload({waitUntil:'networkidle'});
const r=await p.evaluate(()=>{const e=performance.getEntriesByType('resource').filter(x=>/\.js/.test(x.name));
const nav=performance.getEntriesByType('navigation')[0];
const ends=e.map(x=>x.responseEnd);return {mods:e.length,firstStart:Math.round(Math.min(...e.map(x=>x.startTime))),lastEnd:Math.round(Math.max(...ends)),domInteractive:Math.round(nav.domInteractive),loadEnd:Math.round(nav.loadEventEnd),
buckets:Object.entries(e.reduce((m,x)=>{const k=Math.floor(x.startTime/100)*100;m[k]=(m[k]||0)+1;return m},{})).join(' '),
sw:!!navigator.serviceWorker.controller}});
console.log(JSON.stringify(r));
await b.close();s.kill();
