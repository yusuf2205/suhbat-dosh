// The administrator puts a notice on top for everybody ("the server is being updated until 22:00"); it appears live and can switch itself off by time.
// A person takes the chat away as a page or an archive. One tap on the bookmark of a message puts a copy into Saved messages. A long record remembers the second it stopped at: back from another chat, it goes on from there.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22013;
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

async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const cookies = (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: cookies };
}
const cookiesOf = (str) => str.split('; ').filter(Boolean).map((p) => { const i = p.indexOf('='); return { name: p.slice(0, i), value: p.slice(i + 1), domain: '127.0.0.1', path: '/' }; });
const login = async (phone, name) => { const r = await call('', 'POST', '/api/auth/request', { phone }); return call('', 'POST', '/api/auth/verify', { phone, code: r.data.dev_code, name }); };

let server; let browser; let admin; let user;
before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', SUPERADMIN_PHONES: '+998900086001', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-mt-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  admin = await login('+998900086001', 'Админ');
  user = await login('+998900086002', 'Человек');
  if (canRun) browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
});
after(async () => { await browser?.close(); server?.kill(); });

test('the administrator puts up a notice; it reaches the config, and a past time or a stranger is refused', async () => {
  assert.equal((await call(user.cookie, 'PUT', '/api/admin/maintenance', { text: 'x' })).status >= 400, true);
  assert.equal((await call(admin.cookie, 'PUT', '/api/admin/maintenance', { text: 'x', until: Date.now() - 1000 })).status, 400);
  const ok = await call(admin.cookie, 'PUT', '/api/admin/maintenance', { text: 'Обновляем сервер', until: Date.now() + 3600_000 });
  assert.equal(ok.status, 200);
  assert.equal((await call(user.cookie, 'GET', '/api/config')).data.maintenance.text, 'Обновляем сервер');
  await call(admin.cookie, 'PUT', '/api/admin/maintenance', { text: '' });
  assert.equal((await call(user.cookie, 'GET', '/api/config')).data.maintenance, null);
});

test('the bar shows at once for people who are online, and goes away when it is taken down', { skip: !canRun, timeout: 60_000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 700 } });
  await ctx.addCookies(cookiesOf(user.cookie));
  const page = await ctx.newPage();
  try {
    await page.goto(BASE + '/');
    await page.waitForSelector('.chatlist, .rail', { timeout: 20000 });
    assert.equal(await page.locator('#maint-bar').count(), 0);
    await call(admin.cookie, 'PUT', '/api/admin/maintenance', { text: 'Работы на сервере' });
    await page.waitForSelector('#maint-bar', { timeout: 10000 });
    assert.match(await page.locator('#maint-bar').textContent(), /Работы на сервере/);
    await call(admin.cookie, 'PUT', '/api/admin/maintenance', { text: '' });
    await page.waitForSelector('#maint-bar', { state: 'detached', timeout: 10000 });
  } finally { await ctx.close(); }
});
