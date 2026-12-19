// A person takes the chat away as a page or an archive. One tap on the bookmark of a message puts a copy into Saved messages. A long record remembers the second it stopped at: back from another chat, it goes on from there.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22012;
const BASE = `http://127.0.0.1:${PORT}`;
const home = os.homedir();
const browserPath = [
  process.env.UI_TEST_BROWSER, process.env.PLAYWRIGHT_CHROMIUM,
  ...['chromium-1243', 'chromium-1200', 'chromium-1181'].map((d) => path.join(home, 'AppData/Local/ms-playwright', d, 'chrome-win64/chrome.exe')),
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
].find((p) => p && fs.existsSync(p)) || null;
let chromium = null;
try { ({ chromium } = await import('playwright-core')); } catch { /* not installed */ }
const canRun = !!(browserPath && chromium);

let server; let browser; let a; let b; let chat; let chat2;
async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const cookies = (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: cookies };
}
const cookiesOf = (str) => str.split('; ').filter(Boolean).map((p) => { const i = p.indexOf('='); return { name: p.slice(0, i), value: p.slice(i + 1), domain: '127.0.0.1', path: '/' }; });
const login = async (phone, name) => { const r = await call('', 'POST', '/api/auth/request', { phone }); return call('', 'POST', '/api/auth/verify', { phone, code: r.data.dev_code, name }); };

before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-rq-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  a = await login('+998900085001', 'Автор');
  b = await login('+998900085002', 'Читатель');
  chat = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.data.user.id })).data.chat;
  const c = await login('+998900085003', 'Третий');
  chat2 = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: c.data.user.id })).data.chat;
  const rate = 8000; const n = rate * 80; const w = Buffer.alloc(44 + n, 128);
  w.write('RIFF', 0); w.writeUInt32LE(36 + n, 4); w.write('WAVEfmt ', 8); w.writeUInt32LE(16, 16); w.writeUInt16LE(1, 20); w.writeUInt16LE(1, 22); w.writeUInt32LE(rate, 24); w.writeUInt32LE(rate, 28); w.writeUInt16LE(1, 32); w.writeUInt16LE(8, 34); w.write('data', 36); w.writeUInt32LE(n, 40);
  await fetch(`${BASE}/api/chats/${chat.id}/files?name=long.wav&kind=voice&duration=80`, { method: 'POST', headers: { cookie: a.cookie, 'content-type': 'audio/wav' }, body: w });
  if (canRun) browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
});
after(async () => { await browser?.close(); server?.kill(); });

test('a time code under a record jumps the player to that second', { skip: !canRun, timeout: 90_000 }, async () => {
  const list = await call(b.cookie, "GET", `/api/chats/${chat.id}/messages`);
  const voice = list.data.messages.find((m) => ['voice', 'audio'].includes(m.kind));
  assert.ok(voice, 'the record is there');
  await call(a.cookie, 'POST', `/api/chats/${chat.id}/messages`, { text: 'важное: 01:05, ещё 99:00 и 7:77', reply_to: voice.id });
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 } });
  await ctx.addCookies(cookiesOf(b.cookie));
  const page = await ctx.newPage();
  try {
    await page.goto(BASE + '/');
    await page.waitForSelector('.chatlist .ci');
    await page.click('.chatlist .ci:has-text("Автор")');
    await page.waitForSelector('.msg .text');
    await page.waitForSelector('.timecode', { timeout: 10000 });
    assert.equal(await page.locator('.timecode').count(), 1, 'only a time inside the record is a button');
    assert.equal((await page.locator('.timecode').first().textContent()).trim(), '01:05');
    await page.locator('.timecode').first().click();
    await page.waitForFunction(() => document.querySelector('.voice.playing'), null, { timeout: 10000 });
    await page.waitForFunction(() => Object.values(JSON.parse(localStorage.getItem('suhbat.playpos') || '{}')).some((v) => v[0] >= 64) || document.querySelector('.voice-time, .voice .t')?.textContent.includes('1:0'), null, { timeout: 15000 });
  } finally { await ctx.close(); }
});
