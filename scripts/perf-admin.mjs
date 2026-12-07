// Speed probe of the administrator panel: load time, what it fetches and how long the main thread works (CPU slowed 4x like a middle phone).
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { chromium } from 'playwright-core';
const PORT = 21986, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '3000', SUPERADMIN_PHONES: '+998900200001', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-pa-')) };
delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
const s = spawn(process.execPath, ['server/src/index.js'], { env, stdio: 'inherit' });
for (let i = 0; i < 200; i++) { try { if ((await fetch(BASE + '/healthz')).ok) break; } catch { /* up soon */ } await new Promise((r) => setTimeout(r, 100)); }
const call = async (c, m, u, b) => { const r = await fetch(BASE + u, { method: m, headers: { ...(c ? { cookie: c } : {}), ...(b ? { 'content-type': 'application/json' } : {}) }, body: b ? JSON.stringify(b) : undefined }); return { data: await r.json().catch(() => ({})), cookie: (r.headers.getSetCookie?.() || []).map((x) => x.split(';')[0]).join('; ') }; };
const login = async (ph, n) => { const a = await call('', 'POST', '/api/auth/request', { phone: ph }); return call('', 'POST', '/api/auth/verify', { phone: ph, code: a.data.dev_code, name: n }); };
const admin = await login('+998900200001', 'Админ');
const people = [];
for (let i = 0; i < 60; i++) people.push(await login(`+99890020${String(1000 + i).padStart(4, '0')}`, `Человек ${i}`));
const ids = []; for (const p of people) ids.push((await call(p.cookie, 'GET', '/api/me')).data.user.id);
for (let i = 1; i < 40; i++) { const c = (await call(people[0].cookie, 'POST', '/api/chats/direct', { user_id: ids[i] })).data.chat; for (let k = 0; k < 8; k++) await call(people[0].cookie, 'POST', `/api/chats/${c.id}/messages`, { text: `сообщение ${k}`, client_id: crypto.randomUUID() }); }
const b = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' });
const ctx = await b.newContext({ viewport: { width: 1280, height: 800 } });
await ctx.addCookies(admin.cookie.split('; ').filter(Boolean).map((p) => { const i = p.indexOf('='); return { name: p.slice(0, i), value: p.slice(i + 1), domain: '127.0.0.1', path: '/' }; }));
const p = await ctx.newPage();
const cdp = await ctx.newCDPSession(p);
const reqs = []; p.on('requestfinished', async (r) => { const u = r.url().replace(BASE, ''); const sz = (await r.response().then((x) => x?.headers()['content-length'])) || 0; reqs.push([u, Number(sz)]); });
await p.goto(BASE + '/admin', { waitUntil: 'networkidle' }); await p.waitForTimeout(1500);
await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
reqs.length = 0;
const t0 = Date.now();
await p.reload({ waitUntil: 'load' });
const marks = {};
await p.waitForFunction(() => document.body.innerText.length > 200, null, { timeout: 30000 }).catch(() => {});
marks.content = Date.now() - t0;
await p.waitForLoadState('networkidle').catch(() => {});
marks.idle = Date.now() - t0;
console.log('admin load (4x CPU):', JSON.stringify(marks), 'requests', reqs.length);
reqs.filter(([u]) => /\/api\//.test(u)).slice(0, 25).forEach(([u]) => console.log('  api', u));
console.log('  heavy:', reqs.filter(([u, z]) => z > 60000).map(([u, z]) => `${u.split('?')[0]} ${Math.round(z / 1024)}KB`).join(', '));
const tabs = await p.evaluate(() => [...document.querySelectorAll('nav button, .tabs button, [role=tab], aside a, aside button')].map((e) => e.textContent.trim().slice(0, 24)).filter(Boolean).slice(0, 30));
console.log('tabs:', tabs.join(' | '));
// click through each tab and time it
for (const name of tabs.slice(0, 14)) {
  const el = p.locator('nav button, .tabs button, [role=tab], aside a, aside button').filter({ hasText: name }).first();
  try {
    await p.evaluate(() => { window.__m = { first: 0, last: 0, t: performance.now(), n: 0 }; window.__mo?.disconnect(); window.__mo = new MutationObserver(() => { const now = performance.now(); if (!window.__m.first) window.__m.first = now - window.__m.t; window.__m.last = now - window.__m.t; window.__m.n++; }); window.__mo.observe(document.body, { childList: true, subtree: true, characterData: true }); });
    await el.click({ timeout: 3000 }); await p.waitForTimeout(2500);
  } catch { continue; }
  const r = await p.evaluate(() => ({ ...window.__m, nodes: document.querySelectorAll('*').length }));
  console.log(`  tab "${name}": first change ${Math.round(r.first)} ms, settled ${Math.round(r.last)} ms, ${r.n} mutations, ${r.nodes} nodes`);
}
await b.close(); s.kill();
