// A photo sent with no signal or a failing connection waits and goes by itself (nothing is lost, no "error" to press), also after a long bad stretch.
// Skipped when there is no browser on the machine.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import zlib from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22007;
const BASE = `http://127.0.0.1:${PORT}`;
const home = os.homedir();
const browserPath = [
  process.env.UI_TEST_BROWSER, process.env.PLAYWRIGHT_CHROMIUM,
  ...['chromium-1243', 'chromium-1200', 'chromium-1181'].map((d) => path.join(home, 'AppData/Local/ms-playwright', d, 'chrome-win64/chrome.exe')),
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
].find((p) => p && fs.existsSync(p)) || null;
let chromium = null;
try { ({ chromium } = await import('playwright-core')); } catch { /* not installed: skipped */ }
const canRun = !!(browserPath && chromium);

function png(w, h) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = (x * 7) & 255; raw[o + 1] = (y * 5) & 255; raw[o + 2] = 120; }
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const x of buf) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const cookies = (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: cookies };
}
async function login(phone, name) {
  const a = await call('', 'POST', '/api/auth/request', { phone });
  return call('', 'POST', '/api/auth/verify', { phone, code: a.data.dev_code, name });
}
const cookiesOf = (str) => str.split('; ').filter(Boolean).map((p) => { const i = p.indexOf('='); return { name: p.slice(0, i), value: p.slice(i + 1), domain: '127.0.0.1', path: '/' }; });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let server; let browser; let me; let chatId;
before(async () => {
  if (!canRun) return;
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-uq-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await wait(100); }
  me = await login('+998900083001', 'Дорога');
  const mate = await login('+998900083002', 'Дом');
  chatId = (await call(me.cookie, 'POST', '/api/chats/direct', { user_id: mate.data.user.id })).data.chat.id;
  browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
});
after(async () => { await browser?.close(); server?.kill(); });

const photosInChat = async () => (await call(me.cookie, 'GET', `/api/chats/${chatId}/messages`)).data.messages.filter((m) => m.kind === 'image').length;

async function sendPhoto(page, name) {
  await page.setInputFiles('input[type=file].sr', { name, mimeType: 'image/png', buffer: png(240, 160) });
  await page.waitForSelector('.modal .btn:has-text("Отправить"), .modal .btn:has-text("Send")');
  const squeeze = page.locator('.compress-opt input[type=checkbox]').first();
  if (await squeeze.count()) await squeeze.uncheck().catch(() => {});
  await page.click('.modal .btn:has-text("Отправить")');
}

test('a photo sent with no signal waits and goes by itself when the signal is back', { skip: !canRun, timeout: 90_000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 } });
  await ctx.addCookies(cookiesOf(me.cookie));
  const page = await ctx.newPage();
  try {
    await page.goto(BASE + '/');
    await page.waitForSelector('.chatlist .ci');
    await page.click('.chatlist .ci:has-text("Дом")');
    await page.waitForSelector('.composer, .composer-box, textarea');
    await ctx.setOffline(true);
    await sendPhoto(page, 'offline.png');
    await wait(1500);
    assert.equal(await photosInChat(), 0, 'nothing reached the server without a signal');
    assert.ok(await page.$('.msg.pending, .msg .up-card, .msg [class*="up-"]'), 'the photo stands in the chat as waiting');
    await ctx.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    for (let i = 0; i < 40 && (await photosInChat()) < 1; i++) await wait(500);
    assert.equal(await photosInChat(), 1, 'it went by itself');
  } finally { await ctx.close(); }
});

test('a connection that keeps failing does not end in an error: the photo goes when it works again', { skip: !canRun, timeout: 90_000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 } });
  await ctx.addCookies(cookiesOf(me.cookie));
  const page = await ctx.newPage();
  try {
    await page.goto(BASE + '/');
    await page.waitForSelector('.chatlist .ci');
    await page.click('.chatlist .ci:has-text("Дом")');
    await page.waitForSelector('.composer, .composer-box, textarea');
    // quick pauses for the test; the app's own are 1 s growing to 30 s
    await page.evaluate(async () => { const u = performance.getEntriesByType('resource').map((r) => r.name).find((n) => /\/js\/uploads\.js/.test(n)); const m = await import(u); m.tuning.base = 30; m.tuning.max = 120; });   // the module of the app itself (its address carries a version)
    let failed = 0;
    await page.route(/\/api\/(uploads|chats\/\d+\/uploads)/, (route) => { if (failed < 9) { failed += 1; route.abort('failed'); } else route.continue(); });
    const before = await photosInChat();
    await sendPhoto(page, 'weak.png');
    for (let i = 0; i < 60 && (await photosInChat()) <= before; i++) await wait(500);
    assert.ok(failed >= 7, `more failures than the old limit of six: ${failed}`);
    assert.equal(await photosInChat(), before + 1, 'the photo arrived after the bad stretch');
  } finally { await ctx.close(); }
});
