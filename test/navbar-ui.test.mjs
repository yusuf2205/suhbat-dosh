// The bottom bar of the phone: a long press opens the editor, the person picks the places, the choice stays. Skipped when there is no browser.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21999;
const BASE = `http://127.0.0.1:${PORT}`;

function findBrowser() {
  const home = os.homedir();
  const cands = [
    process.env.UI_TEST_BROWSER, process.env.PLAYWRIGHT_CHROMIUM,
    ...['chromium-1243', 'chromium-1200', 'chromium-1181'].map((d) => path.join(home, 'AppData/Local/ms-playwright', d, 'chrome-win64/chrome.exe')),
    'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  return cands.find((p) => p && fs.existsSync(p)) || null;
}
const browserPath = findBrowser();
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

let server; let browser; let me;
before(async () => {
  if (!canRun) return;
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-nvb-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  me = await login('+998900096001', 'Навигатор');
  browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
});
after(async () => { await browser?.close(); server?.kill(); });

test('the bottom bar can be edited: long press, add, remove, limit, reset', { skip: !canRun }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 420, height: 860 }, hasTouch: true, isMobile: true });
  await ctx.addCookies(cookiesOf(me.cookie));
  const page = await ctx.newPage();
  await page.goto(BASE + '/');
  await page.waitForSelector('.bottomnav button', { state: 'attached' });
  await page.waitForFunction(() => !document.getElementById('splash'), null, { timeout: 15000 });
  const count = () => page.evaluate(() => document.querySelectorAll('.bottomnav button').length);
  assert.equal(await count(), 5);
  // a long press on the dock opens the editor
  const box = await page.locator('.bottomnav').boundingBox();
  await page.mouse.move(box.x + box.width - 8, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(800);
  await page.mouse.up();
  await page.waitForSelector('.navbar-edit .nbe-row');
  const sw = (name) => page.locator(`.navbar-edit .nbe-sw[aria-label="${name}"]`);
  await sw('Рядом').click();                 // remove "Nearby"
  assert.equal(await count(), 4);
  await sw('Избранное').click();             // add "Saved"
  assert.equal(await count(), 5);
  // the bar is full: another one is refused and the count stays
  await page.locator('.navbar-edit .nbe-sw[aria-checked="false"]').first().click();
  assert.equal(await count(), 5);
  const ids = await page.evaluate(() => [...document.querySelectorAll('.bottomnav button')].map((b) => b.dataset.id));
  assert.equal(ids[0], 'messages');
  assert.ok(ids.includes('saved') && ids.includes('settings') && !ids.includes('nearby'), ids.join());
  await page.locator('.navbar-edit .btn.secondary').click();   // reset
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.bottomnav button')].map((b) => b.dataset.id)), ['messages', 'calls', 'contacts', 'nearby', 'settings']);
  await ctx.close();
});
