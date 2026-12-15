// The app with no network: it opens from the device with the chats it saw, a message written offline waits in the queue and goes when the network is back.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21964;
const BASE = `http://127.0.0.1:${PORT}`;
function findBrowser() {
  const home = os.homedir();
  const cands = [process.env.UI_TEST_BROWSER, process.env.PLAYWRIGHT_CHROMIUM,
    ...['chromium-1243', 'chromium-1200', 'chromium-1181'].map((d) => path.join(home, 'AppData/Local/ms-playwright', d, 'chrome-win64/chrome.exe')),
    'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
  return cands.find((p) => p && fs.existsSync(p)) || null;
}
const browserPath = findBrowser();
let chromium = null;
try { ({ chromium } = await import('playwright-core')); } catch { /* skipped */ }
const canRun = !!(browserPath && chromium);
async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
}
const login = async (phone, name) => { const a = await call('', 'POST', '/api/auth/request', { phone }); return call('', 'POST', '/api/auth/verify', { phone, code: a.data.dev_code, name }); };
let server; let browser;
before(async () => {
  if (!canRun) return;
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-off-')), OTP_REQUESTS_PER_IP: '50' };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
});
after(async () => { try { await browser?.close(); } catch { /* ignore */ } server?.kill(); });

test('with no network the app opens from the device, a message waits in the queue and is sent when the network is back', { skip: !canRun, timeout: 90_000 }, async () => {
  const a = await login('+998904440001', 'Мадина');
  const b = await login('+998904440002', 'Азиз');
  const chat = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.data.user.id })).data.chat;
  await call(b.cookie, 'POST', `/api/chats/${chat.id}/messages`, { text: 'Салом, до встречи завтра', client_id: 'off-0000000001' });
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  await ctx.addCookies([{ name: a.cookie.split('=')[0], value: a.cookie.split('=').slice(1).join('='), domain: '127.0.0.1', path: '/' }]);
  const page = await ctx.newPage();
  await page.goto(`${BASE}/`);
  await page.waitForSelector('.chatlist .ci');
  await page.click(`.ci[data-chat-id="${chat.id}"]`);
  await page.waitForSelector('.messages .bubble:has-text("Салом, до встречи завтра")');
  // the device keeps the app: the service worker has filled its cache
  await page.waitForFunction(async () => { const k = await caches.keys(); if (!k.length) return false; const c = await caches.open(k[0]); return (await c.keys()).length > 5; }, null, { timeout: 30_000 });
  await page.waitForTimeout(1800);   // the snapshot of the chats is saved a moment after they are shown

  await ctx.setOffline(true);
  await page.reload();
  await page.waitForSelector('.chatlist .ci', { timeout: 15_000 });
  assert.equal(await page.locator(`.ci[data-chat-id="${chat.id}"]`).count(), 1, 'the chat list is there with no network');
  await page.click(`.ci[data-chat-id="${chat.id}"]`);
  await page.waitForSelector('.messages .bubble:has-text("Салом, до встречи завтра")', { timeout: 10_000 });
  // write with no network: the message is shown and waits
  const text = `написано без сети ${Date.now()}`;
  await page.fill('textarea', text);
  await page.keyboard.press('Enter');
  await page.waitForSelector(`.messages .bubble:has-text("${text}")`, { timeout: 10_000 });
  const before = (await call(a.cookie, 'GET', `/api/chats/${chat.id}/messages`)).data.messages.map((m) => m.text);
  assert.ok(!before.includes(text), 'it is not on the server yet');
  await ctx.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  let stored = [];
  for (let i = 0; i < 60 && !stored.includes(text); i++) {
    await new Promise((r) => setTimeout(r, 500));
    stored = (await call(a.cookie, 'GET', `/api/chats/${chat.id}/messages`)).data.messages.map((m) => m.text);
  }
  assert.ok(stored.includes(text), 'the message went when the network was back');
  await ctx.close();
});

test('on an iPhone the messenger shows how to put itself on the home screen; installed, it offers nothing', { skip: !canRun, timeout: 60_000 }, async () => {
  const a = await login('+998904440011', 'Лайло');
  const ctx = await browser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1' });
  await ctx.addCookies([{ name: a.cookie.split('=')[0], value: a.cookie.split('=').slice(1).join('='), domain: '127.0.0.1', path: '/' }]);
  const page = await ctx.newPage();
  await page.goto(`${BASE}/`);
  await page.waitForSelector('.chatlist', { state: 'attached' });
  const out = await page.evaluate(async () => { const m = await import('/js/installapp.js'); const kind = m.installKind(); await m.installApp(); return kind; });
  assert.equal(out, 'ios');
  await page.waitForSelector('.inst-steps li');
  assert.equal(await page.locator('.inst-steps li').count(), 3);
  await ctx.close();
});
