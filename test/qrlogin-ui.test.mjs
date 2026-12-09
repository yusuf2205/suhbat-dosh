// The sign-in screen keeps watching the codes it showed before: a phone that confirms a code after the screen has moved on to the next one still signs the screen in. Skipped when there is no browser.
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

let server; let browser; let phone;
before(async () => {
  if (!canRun) return;
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-qrui-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  phone = await call('', 'POST', '/api/auth/register', { name: 'Qr UI', username: 'qr_ui', password: 'longenough1' });
  browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
});
after(async () => { try { await browser?.close(); } catch { /* ignore */ } server?.kill(); });

test('a phone confirms the first code after the screen showed a second one: the screen signs in', { skip: !canRun, timeout: 120_000 }, async () => {
  const page = await browser.newPage();
  const started = [];
  // the code lives 13 s instead of two minutes, so that the screen replaces it quickly
  await page.route('**/api/auth/qr/start', async (route) => {
    const r = await route.fetch();
    const j = await r.json();
    started.push(j);
    await route.fulfill({ response: r, json: { ...j, expires_in: 13_000 } });
  });
  await page.goto(BASE + '/');
  for (let i = 0; i < 160 && started.length < 2; i++) await page.waitForTimeout(250);
  assert.ok(started.length >= 2, 'the screen did not replace the code');
  // the phone answers about the FIRST code, which the screen no longer shows
  const first = started[0];
  assert.equal((await call(phone.cookie, 'POST', '/api/auth/qr/approve', { token: first.token })).status, 200);
  let signed = false;
  for (let i = 0; i < 90 && !signed; i++) {
    await page.waitForTimeout(500);
    signed = await page.evaluate(() => fetch('/api/me').then((r) => r.ok).catch(() => false));
  }
  assert.ok(signed, 'the screen was not signed in by the confirmation of the older code');
  await page.close();
});
