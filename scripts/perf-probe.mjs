// Speed probe: cold start, opening a long chat, scrolling. Runs a throw-away local server and a real browser with a throttled CPU.
// Usage: node scripts/perf-probe.mjs [cpuSlowdown=4] [messages=1500]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21993; const BASE = `http://127.0.0.1:${PORT}`;
const SLOW = Number(process.argv[2] || 4); const N = Number(process.argv[3] || 1500);
const browserPath = [process.env.UI_TEST_BROWSER, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((p) => p && fs.existsSync(p));

async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const cookies = (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: cookies };
}
async function login(phone, name) {
  const a = await call('', 'POST', '/api/auth/request', { phone });
  return call('', 'POST', '/api/auth/verify', { phone, code: a.data.dev_code, name });
}
const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '3000', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-perf-')) };
delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
const server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
try {
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  const a = await login('+998900092001', 'Аня'); const b = await login('+998900092002', 'Боб');
  const idB = (await call(b.cookie, 'GET', '/api/me')).data.user.id;
  const cr = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: idB })).data;
  console.log('direct ->', JSON.stringify(cr).slice(0, 120));
  const chat = cr.chat || { id: cr.id || cr.chat_id };
  const t0 = Date.now();
  for (let i = 0; i < N; i++) {
    const who = i % 3 ? a : b;
    await call(who.cookie, 'POST', `/api/chats/${chat.id}/messages`, { text: `Сообщение ${i} ` + 'слово '.repeat(1 + (i % 17)), client_id: crypto.randomUUID() });
  }
  console.log(`seeded ${N} messages in ${Date.now() - t0} ms, chat ${chat.id}`);

  const browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 420, height: 860 } });
  const ck = a.cookie.split('; ').filter(Boolean).map((p) => { const i = p.indexOf('='); return { name: p.slice(0, i), value: p.slice(i + 1), domain: '127.0.0.1', path: '/' }; });
  await ctx.addCookies(ck);
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: SLOW });
  let bytes = 0; let reqs = 0; let jsBytes = 0; let jsReqs = 0;
  page.on('response', async (r) => { try { const len = Number(r.headers()['content-length'] || 0) || (await r.body()).length; bytes += len; reqs++; if (/\.js(\?|$)/.test(r.url())) { jsBytes += len; jsReqs++; } } catch { /* ignore */ } });

  async function cold(label) {
    bytes = reqs = jsBytes = jsReqs = 0;
    const t = Date.now();
    await page.goto(BASE + '/', { waitUntil: 'commit' });
    await page.waitForSelector('.chat-item, .chat-row, [data-chat-id]', { timeout: 60000 }).catch(() => {});
    const tList = Date.now() - t;
    await page.waitForLoadState('networkidle').catch(() => {});
    const paint = await page.evaluate(() => performance.getEntriesByType('paint').map((p) => `${p.name}=${Math.round(p.startTime)}`).join(' '));
    console.log(`${label}: chat list visible in ${tList} ms; ${paint}; requests ${reqs} (js ${jsReqs}, ${Math.round(jsBytes / 1024)} KB), total ${Math.round(bytes / 1024)} KB`);
  }
  await cold('cold start (empty cache)');
  await cold('warm start (cache + snapshot)');

  // Open the long chat
  const sel = await page.evaluate(() => { const el = document.querySelector('.chat-item, .chat-row, [data-chat-id]'); return el ? el.className : null; });
  console.log('chat row class:', sel);
  const t1 = Date.now();
  await page.goto(`${BASE}/#/chat/${chat.id}`);
  await page.waitForSelector('.msg, .message, .bubble', { timeout: 60000 });
  await page.waitForFunction(() => document.querySelectorAll('.msg, .message, .bubble').length > 5, null, { timeout: 60000 });
  console.log(`open chat: first messages in ${Date.now() - t1} ms`);
  await page.waitForTimeout(1500);
  const dom = await page.evaluate(() => ({ nodes: document.querySelectorAll('*').length, msgs: document.querySelectorAll('.msg, .message, .bubble').length, heap: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : 0 }));
  console.log('after open:', JSON.stringify(dom));

  // Scroll: frame times while scrolling up through history
  const res = await page.evaluate(async () => {
    const sc = [...document.querySelectorAll('*')].filter((e) => e.scrollHeight > e.clientHeight + 200 && /auto|scroll/.test(getComputedStyle(e).overflowY)).sort((x, y) => y.scrollHeight - x.scrollHeight)[0];
    if (!sc) return { err: 'no scroller' };
    const frames = []; let last = performance.now(); let long = 0;
    const lo = new PerformanceObserver((l) => { for (const e of l.getEntries()) long += e.duration; }); try { lo.observe({ entryTypes: ['longtask'] }); } catch { /* none */ }
    let n = 0; const total = 90;
    await new Promise((resolve) => {
      function step(now) {
        frames.push(now - last); last = now;
        sc.scrollTop = Math.max(0, sc.scrollTop - 120);
        if (++n < total) requestAnimationFrame(step); else resolve();
      }
      requestAnimationFrame(step);
    });
    frames.shift(); frames.sort((x, y) => x - y);
    const avg = frames.reduce((s, x) => s + x, 0) / frames.length;
    return { frames: frames.length, avgMs: +avg.toFixed(1), p95: +frames[Math.floor(frames.length * 0.95)].toFixed(1), worst: +frames[frames.length - 1].toFixed(1), jank: frames.filter((x) => x > 34).length, longTaskMs: Math.round(long), msgsNow: document.querySelectorAll('.msg, .message, .bubble').length, nodes: document.querySelectorAll('*').length };
  });
  console.log('scroll:', JSON.stringify(res));
  await browser.close();
} finally { server.kill(); }
