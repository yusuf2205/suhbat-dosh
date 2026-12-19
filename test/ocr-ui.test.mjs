// "Copy the text" from a picture, in a real browser: the picture is read on the device (Tesseract served by our own server), the text is shown
// and copied, kept on the server, found by the search, and the second time it is instant. Skipped when there is no browser on the machine.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22004;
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

let server; let browser; let me; let fileId;
before(async () => {
  if (!canRun) return;
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-ocr-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  me = await login('+998900082001', 'Читатель');
  const mate = await login('+998900082002', 'Сосед');
  me.chat = (await call(me.cookie, 'POST', '/api/chats/direct', { user_id: mate.data.user.id })).data.chat.id;
  browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
  // a receipt drawn in the browser itself
  const page = await browser.newPage();
  const b64 = await page.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 900; c.height = 300;
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 900, 300); x.fillStyle = '#000'; x.font = 'bold 64px Arial';
    x.fillText('Total 12345 sum', 40, 110); x.fillText('Card 4276 1234', 40, 220);
    return c.toDataURL('image/png').split(',')[1];
  });
  await page.close();
  const r = await fetch(`${BASE}/api/chats/${me.chat}/files?name=receipt.png`, { method: 'POST', headers: { cookie: me.cookie, 'content-type': 'image/png' }, body: Buffer.from(b64, 'base64') });
  assert.equal(r.status, 201);
  fileId = (await r.json()).message.file.id;
});
after(async () => { await browser?.close(); server?.kill(); });

test('copy the text of a picture: read on the device, kept and found by the search', { skip: !canRun, timeout: 240_000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 } });
  await ctx.addCookies(cookiesOf(me.cookie));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  if (process.env.OCR_DEBUG) { page.on('console', (m) => console.log('console:', m.text().slice(0, 300))); page.on('requestfailed', (r) => console.log('failed:', r.url(), r.failure()?.errorText)); page.on('response', (r) => { if (r.url().includes('vendor/ocr')) console.log('resp:', r.status(), r.url()); }); }
  const outside = [];
  page.on('request', (r) => { if (!r.url().startsWith(BASE) && !r.url().startsWith('blob:') && !r.url().startsWith('data:') && !r.url().startsWith('ws')) outside.push(r.url()); });
  try {
    await page.goto(BASE + '/');
    await page.waitForSelector('.chatlist .ci');
    await page.click('.chatlist .ci:has-text("Сосед")');
    await page.waitForSelector('.media-btn img');
    await page.locator('.media-btn').first().click();
    await page.waitForSelector('.viewer .viewer-img');
    await page.waitForFunction(() => { const i = document.querySelector('.viewer-img'); return i && i.complete && !i.classList.contains('loading'); });
    await page.click('.viewer .ocr-btn');
    await page.waitForFunction(() => document.querySelector('.ocr-body textarea')?.value, null, { timeout: process.env.OCR_DEBUG ? 40_000 : 200_000 });
    const text = await page.$eval('.ocr-body textarea', (e) => e.value);
    assert.match(text, /12345/, `the number is read: ${text}`);
    assert.match(text, /4276/, `the card number is read: ${text}`);

    // kept on the server and found by the search (both alphabets: the text is Latin, the query Cyrillic-looking letters of the same word are not needed)
    await page.waitForFunction(async (id) => (await (await fetch(`/api/files/${id}/ocr`)).json()).ocr?.text, fileId, { timeout: 10_000 });
    const found = await call(me.cookie, 'GET', '/api/search/messages?q=12345');
    assert.equal(found.data.messages.length, 1, 'the message is found by the words that were on the picture');

    assert.deepEqual(outside, [], 'nothing was fetched from outside our server');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
