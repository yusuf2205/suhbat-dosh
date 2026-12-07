// The storage screen in a real browser: traffic with bars, auto-delete choices, and the tags bar of Saved messages without colour codes. Skipped when there is no browser.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21992;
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
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-sto-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  me = await login('+998900091001', 'Хранитель');
  const saved = (await call(me.cookie, 'POST', '/api/chats/saved')).data.chat;
  for (const text of ['купить хлеб #дом', 'цвет #fbc700 и #fff, номер #12', 'позвонить #работа #дом']) {
    await call(me.cookie, 'POST', `/api/chats/${saved.id}/messages`, { text, client_id: crypto.randomUUID() });
  }
  me.saved = saved.id;
  browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
});
after(async () => { await browser?.close(); server?.kill(); });

test('the storage screen shows traffic and the choices; the tags bar has real tags only', { skip: !canRun }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
  await ctx.addCookies(cookiesOf(me.cookie));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`${BASE}/#/chat/${me.saved}`);
  await page.waitForTimeout(500);
  // folded by default: only the # button is in the header; the chips appear when it is pressed
  await page.waitForSelector('.tag-toggle:not([hidden])', { timeout: 20000 });
  assert.equal(await page.$$eval('.tag-bar .chip', (l) => l.length), 0);
  await page.locator('.tag-toggle').click();
  await page.waitForSelector('.tag-bar .chip', { timeout: 20000 });
  const tags = await page.$$eval('.tag-bar .chip', (l) => l.map((c) => c.textContent.trim()));
  assert.deepEqual(tags.map((x) => x.split(' ')[0]), ['#дом', '#работа']);
  const widths = await page.$$eval('.tag-bar .chip', (l) => l.map((c) => c.getBoundingClientRect().width));
  assert.ok(widths.every((w) => w > 40), 'the chips are not squeezed');
  // a colour code in a message is not a link
  assert.equal(await page.$$eval('.text a.hashtag', (l) => l.filter((a) => /^#(fbc700|fff|12)$/i.test(a.textContent)).length), 0);

  const { openStorage } = await page.evaluate(async () => { const m = await import('/js/storage.js'); window.__open = m.openStorage; return { openStorage: true }; });
  assert.ok(openStorage);
  await page.evaluate(() => window.__open());
  await page.waitForSelector('.tr-card', { timeout: 15000 });
  await page.waitForTimeout(1500);
  const text = await page.$eval('.storage', (e) => e.innerText);
  assert.match(text, /использование трафика|trafik/i);
  assert.ok((await page.$$('.tr-row')).length >= 9, 'networks and kinds of data are listed');
  assert.ok((await page.$$('.storage select')).length >= 4, 'auto-delete for three kinds of chat and the size of the cache');
  const big = await page.$eval('.tr-big', (e) => e.textContent);
  assert.match(big, /\d/);
  await page.$eval('.tr-card', (e) => e.scrollIntoView({ block: 'start' })); await page.waitForTimeout(1600);
  await page.screenshot({ path: path.join(os.tmpdir(), 'suhbat-storage.png') });
  assert.deepEqual(errors, []);
  await ctx.close();
});
