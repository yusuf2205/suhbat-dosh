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
await cdp.send('Profiler.enable');await cdp.send('Profiler.setSamplingInterval',{interval:200});await cdp.send('Profiler.start');
await p.reload({waitUntil:'load'});await p.waitForTimeout(2500);
const {profile}=await cdp.send('Profiler.stop');
const self=new Map();const byId=new Map(profile.nodes.map(n=>[n.id,n]));
const dt=profile.timeDeltas;profile.samples.forEach((id,i)=>{const n=byId.get(id);const u=(n.callFrame.url||'(native)').replace(BASE,'').replace(/\?.*/,'');const k=u+' :: '+(n.callFrame.functionName||'(anon)');self.set(k,(self.get(k)||0)+dt[i])});
const byFile=new Map();for(const [k,v] of self){const f=k.split(' :: ')[0];byFile.set(f,(byFile.get(f)||0)+v)}
console.log('--- by file (ms, 4x slow)');[...byFile].sort((x,y)=>y[1]-x[1]).slice(0,14).forEach(([k,v])=>console.log(Math.round(v/1000),k));
console.log('--- top functions');[...self].sort((x,y)=>y[1]-x[1]).slice(0,14).forEach(([k,v])=>console.log(Math.round(v/1000),k));
await b.close();s.kill();
