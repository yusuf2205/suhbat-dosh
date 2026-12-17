// A 3.5" phone (320x480 points, like the Duoqin F22 Pro): nothing runs past the edge, the compact interface is on by itself, and with the keyboard open the chat header folds to a thin row. Skipped when there is no browser.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21997;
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

let server; let browser; let me; let chatId;
before(async () => {
  if (!canRun) return;
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-small-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  me = await call('', 'POST', '/api/auth/register', { name: 'Small One', username: 'small_one', password: 'longenough1' });
  const mate = await call('', 'POST', '/api/auth/register', { name: 'Small Two', username: 'small_two', password: 'longenough1' });
  chatId = (await call(me.cookie, 'POST', '/api/chats/direct', { user_id: mate.data.user.id })).data.chat.id;
  await call(me.cookie, 'POST', `/api/chats/${chatId}/messages`, { text: 'Длинное сообщение чтобы проверить, как переносится текст на узком экране https://example.com/very/long/path/to/some/page?with=params&and=more' });
  browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
});
after(async () => { try { await browser?.close(); } catch { /* ignore */ } server?.kill(); });

test('a 320x480 phone: no sideways scroll, the compact interface is on, the keyboard folds the chat header', { skip: !canRun, timeout: 120_000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 320, height: 480 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  await ctx.addCookies(me.cookie.split('; ').map((c) => ({ name: c.split('=')[0], value: c.split('=').slice(1).join('='), domain: '127.0.0.1', path: '/' })));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  try {
    await page.goto(BASE + '/');
    await page.waitForSelector('.chatlist .ci', { timeout: 20000 });
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains('compact-ui')), true, 'compact on its own');
    const wide = () => page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
    assert.equal(await wide(), false, 'the list fits');
    await page.click('.chatlist .ci');
    await page.waitForSelector('.messages .msg');
    assert.equal(await wide(), false, 'the chat fits');
    const tall = await page.$eval('.chat-head', (e) => e.getBoundingClientRect().height);
    await page.setViewportSize({ width: 320, height: 250 });   // the keyboard is up
    await page.waitForTimeout(300);
    const thin = await page.$eval('.chat-head', (e) => e.getBoundingClientRect().height);
    assert.ok(thin < 56 && thin < tall, `the header folds (${tall} -> ${thin})`);
    assert.equal(await wide(), false, 'it still fits with the keyboard');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
