import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { chromium } from 'playwright-core';
const PORT=21997,BASE=`http://127.0.0.1:${PORT}`;
const env={...process.env,PORT:String(PORT),HOST:'127.0.0.1',NODE_ENV:'development',OTP_MODE:'dev',LOG_LEVEL:'error',OTP_REQUESTS_PER_IP:'300',DATA_DIR:fs.mkdtempSync(path.join(os.tmpdir(),'suhbat-pr-'))};
delete env.NODE_OPTIONS;delete env.NODE_TEST_CONTEXT;
const s=spawn(process.execPath,['server/src/index.js'],{env,stdio:'inherit'});
for(let i=0;i<200;i++){try{if((await fetch(BASE+'/healthz')).ok)break}catch{}await new Promise(r=>setTimeout(r,100))}
const call=async(c,m,u,b)=>{const r=await fetch(BASE+u,{method:m,headers:{...(c?{cookie:c}:{}),...(b?{'content-type':'application/json'}:{})},body:b?JSON.stringify(b):undefined});return {data:await r.json().catch(()=>({})),cookie:(r.headers.getSetCookie?.()||[]).map(x=>x.split(';')[0]).join('; ')}};
const a0=await call('','POST','/api/auth/request',{phone:'+998900094001'});const a=await call('','POST','/api/auth/verify',{phone:'+998900094001',code:a0.data.dev_code,name:'A'});
const b=await chromium.launch({executablePath:'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
const ctx=await b.newContext({viewport:{width:420,height:860}});
await ctx.addCookies(a.cookie.split('; ').filter(Boolean).map(p=>{const i=p.indexOf('=');return {name:p.slice(0,i),value:p.slice(i+1),domain:'127.0.0.1',path:'/'}}));
const p=await ctx.newPage();
await p.goto(BASE+'/',{waitUntil:'networkidle'});await p.waitForTimeout(2500);
const cdp=await ctx.newCDPSession(p);await cdp.send('Emulation.setCPUThrottlingRate',{rate:4});
await cdp.send('Tracing.start',{traceConfig:{includedCategories:['devtools.timeline','v8','v8.compile']},transferMode:'ReportEvents'});const evs=[];cdp.on('Tracing.dataCollected',e=>evs.push(...e.value));
await p.reload({waitUntil:'load'});await p.waitForTimeout(2500);
const done=new Promise(r=>cdp.once('Tracing.tracingComplete',r));await cdp.send('Tracing.end');await done;
const sum=new Map();for(const e of evs){if(e.ph!=='X'||!e.dur)continue;const k=e.name;const o=sum.get(k)||[0,0];o[0]+=e.dur;o[1]++;sum.set(k,o)}
[...sum].sort((x,y)=>y[1][0]-x[1][0]).slice(0,28).forEach(([k,[d,c]])=>console.log(String(Math.round(d/1000)).padStart(6),'ms',String(c).padStart(5),'x',k));
await b.close();s.kill();
