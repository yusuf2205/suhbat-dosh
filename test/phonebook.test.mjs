// People from the phone book: the (pretend) contacts of the phone are matched with accounts; local numbers get the country code of the owner. Skipped when there is no browser.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21987;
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
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-pb-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  me = await login('+998900099001', 'Аня');
  await login('+998900099002', 'Боб Петров');
  browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
});
after(async () => { await browser?.close(); server?.kill(); });

test('the phone book of the Android app finds the people who are here, by local and by international numbers', { skip: !canRun }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 420, height: 860 } });
  await ctx.addCookies(cookiesOf(me.cookie));
  await ctx.addInitScript(() => {
    window.SuhbatNative = {
      readContacts() {
        setTimeout(() => window.__contactsLoaded([
          { name: 'Бобби', phones: ['90 009 90 02', '+1 202 555 0100'] },   // a local number: 9 digits, the country code of the owner is added
          { name: 'Чужой', phones: ['+998 90 000 00 00'] },
          { name: 'Мусор', phones: ['12'] },
        ], ''), 30);
      },
    };
  });
  const page = await ctx.newPage();
  await page.goto(BASE + '/');
  await page.waitForFunction(() => !document.getElementById('splash'), null, { timeout: 15000 });
  await page.evaluate(() => { const m = document.querySelector('.bottomnav button[data-id="contacts"]'); m.click(); });
  await page.waitForSelector('.pb-entry');
  await page.locator('.pb-entry').click();
  await page.getByRole('button', { name: 'Найти знакомых' }).click();
  await page.waitForSelector('.pb-row');
  const rows = await page.locator('.pb-row').allInnerTexts();
  assert.equal(rows.length, 1);
  assert.match(rows[0], /Бобби/);   // shown under the name in the phone book
  await ctx.close();
});
