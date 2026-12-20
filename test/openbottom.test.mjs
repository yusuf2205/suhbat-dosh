// A chat opens at its very last message: with unread messages, without them, after the reader had scrolled up before, and when the app starts in it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22023;
const BASE = `http://127.0.0.1:${PORT}`;
let server; let a; let b; let chat;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ') };
}
const login = async (phone, name) => { const r = await call('', 'POST', '/api/auth/request', { phone }); return call('', 'POST', '/api/auth/verify', { phone, code: r.data.dev_code, name }); };
const say = (who, id, text) => call(who.cookie, 'POST', `/api/chats/${id}/messages`, { text, client_id: crypto.randomUUID() });

const home = os.homedir();
const browserPath = [process.env.UI_TEST_BROWSER, process.env.PLAYWRIGHT_CHROMIUM,
  ...['chromium-1255', 'chromium-1243', 'chromium-1200', 'chromium-1181'].map((d) => path.join(home, 'AppData/Local/ms-playwright', d, 'chrome-win64/chrome.exe')),
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find((p) => p && fs.existsSync(p)) || null;
let chromium = null;
try { ({ chromium } = await import('playwright-core')); } catch { /* not installed */ }
const cookiesOf = (str) => str.split('; ').filter(Boolean).map((p) => { const i = p.indexOf('='); return { name: p.slice(0, i), value: p.slice(i + 1), domain: '127.0.0.1', path: '/' }; });

before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-ob-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await sleep(100); }
  a = await login('+998900330001', 'Anvar'); b = await login('+998900330002', 'Bobur');
  chat = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.data.user.id })).data.chat;
  for (let i = 0; i < 140; i++) await say(a, chat.id, i % 7 === 0 ? `Сообщение ${i}\nвторая строка\nтретья строка, подлиннее, чтобы пузырь был выше ${'слово '.repeat(i % 5 * 6)}` : `Сообщение ${i}`);
});
after(() => server?.kill());

const gap = (page) => page.evaluate(() => { const l = document.querySelector('.messages'); return l ? Math.round(l.scrollHeight - l.scrollTop - l.clientHeight) : -1; });

for (const [name, viewport] of [['phone', { width: 390, height: 780 }], ['computer', { width: 1280, height: 800 }]]) {
  test(`${name}: the chat opens at its last message (unread, read, after scrolling up, at the start of the app)`, { skip: !(browserPath && chromium), timeout: 120_000 }, async () => {
    const browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
    try {
      const ctx = await browser.newContext({ viewport, hasTouch: name === 'phone', isMobile: name === 'phone' });
      await ctx.addCookies(cookiesOf(b.cookie));
      const page = await ctx.newPage();
      page.on('pageerror', (e) => { throw e; });
      await page.goto(BASE + '/');
      await page.waitForSelector('.chatlist .ci');
      const open = async () => { await page.click('.chatlist .ci:has-text("Anvar")'); await page.waitForSelector('.messages .msg', { state: 'attached', timeout: 8000 }); };
      const settle = async (label) => { const seen = []; for (let i = 0; i < 40; i++) { seen.push(await gap(page)); await page.waitForTimeout(i < 20 ? 40 : 150); } console.log(name, label, seen.join(' ')); assert.ok(seen.slice(8).every((g) => g >= 0 && g <= 4), `${label}: px above the end: ${seen.join(' ')}`); };
      // 1. unread messages: it goes to the very end, not to the first unread one
      await open(); await settle('unread');
      // 2. the reader goes up and out, and comes back
      await page.evaluate(() => { const l = document.querySelector('.messages'); l.scrollTop = 200; l.dispatchEvent(new Event('wheel')); });
      await page.waitForTimeout(300);
      await say(a, chat.id, 'ещё одно, пока вас не было');
      if (name === 'phone') await page.click('.chat-head .back'); else await page.click('.rail-item:has-text("Контакты")').catch(() => {});
      await page.waitForTimeout(500);
      if (name !== 'phone') await page.click('.rail-item:has-text("Сообщения")').catch(() => {});
      await open(); await settle('back again');
      // 3. the app starts in this chat
      await page.reload();
      await page.waitForSelector('.messages .msg', { state: 'attached', timeout: 10_000 }).catch(() => {});
      if (!(await page.locator('.messages .msg').count())) await open();
      await settle('after the start');
    } finally { await browser.close(); }
  });
}
