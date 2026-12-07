import fs from 'node:fs'; import path from 'node:path';
const dir='web/js';const g={};
for(const f of fs.readdirSync(dir).filter(x=>x.endsWith('.js'))){const s=fs.readFileSync(path.join(dir,f),'utf8');g[f]={size:s.length,st:[...s.matchAll(/^\s*(?:import|export)[^'"\n]*?from\s*['"]\.\/([\w-]+\.js)/gm)].map(m=>m[1]),dy:[...s.matchAll(/import\(\s*['"]\.\/([\w-]+\.js)/g)].map(m=>m[1])}}
const seen=new Map();(function w(f,by){if(seen.has(f))return;seen.set(f,by);for(const d of g[f]?.st||[])w(d,f)})('main.js','-');
let tot=0;const rows=[...seen].map(([f,by])=>{tot+=g[f].size;return [f,g[f].size,by]}).sort((a,b)=>b[1]-a[1]);
console.log('static from main:',seen.size,'modules',Math.round(tot/1024),'KB');rows.slice(0,30).forEach(r=>console.log(r.join('\t')));
