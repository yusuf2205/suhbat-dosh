// Settings follow the person: a change on one device reaches the other at once, and a device that connects later gets it too. Skipped when there is no browser.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21985;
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
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-ps-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  me = await login('+998900300001', 'Синхрон');
  browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
});
after(async () => { await browser?.close(); server?.kill(); });

const mod = (page, name) => page.evaluate(async (n) => import(document.querySelector(`link[rel=modulepreload][href*="/js/${n}.js"]`).href).then((m) => Object.keys(m).length), name);
const openApp = async (ctx) => {
  const page = await ctx.newPage();
  await page.goto(BASE + '/');
  await page.waitForFunction(() => !document.getElementById('splash'), null, { timeout: 15000 });
  return page;
};
const setPref = (page, k, v) => page.evaluate(async ([key, val]) => {
  const m = await import(document.querySelector('link[rel=modulepreload][href*="/js/state.js"]').href);
  m.S.prefs[key] = val; m.savePrefs();
}, [k, v]);
const getPref = (page, k) => page.evaluate(async (key) => (await import(document.querySelector('link[rel=modulepreload][href*="/js/state.js"]').href)).S.prefs[key], k);

test('a setting changed on one device reaches the other at once and a new device gets it on start; device-only settings stay', { skip: !canRun }, async () => {
  const mk = () => browser.newContext({ viewport: { width: 420, height: 860 } }).then(async (c) => { await c.addCookies(cookiesOf(me.cookie)); return c; });
  const a = await openApp(await mk());
  const b = await openApp(await mk());
  await mod(a, 'prefsync');
  await setPref(a, 'palette', 'ocean');
  await setPref(a, 'micId', 'only-this-device');
  await b.waitForFunction(async () => (await import(document.querySelector('link[rel=modulepreload][href*="/js/state.js"]').href)).S.prefs.palette === 'ocean', null, { timeout: 15000 });
  assert.equal(await getPref(b, 'micId'), undefined);
  // the later change wins, in both directions
  await setPref(b, 'palette', 'rose');
  await a.waitForFunction(async () => (await import(document.querySelector('link[rel=modulepreload][href*="/js/state.js"]').href)).S.prefs.palette === 'rose', null, { timeout: 15000 });
  // a device that was not there gets the settings when it starts
  const c = await openApp(await mk());
  await c.waitForFunction(async () => (await import(document.querySelector('link[rel=modulepreload][href*="/js/state.js"]').href)).S.prefs.palette === 'rose', null, { timeout: 15000 });
  assert.equal(await getPref(c, 'micId'), undefined);
  const server = await (await fetch(`${BASE}/api/prefs`, { headers: { cookie: me.cookie } })).json();
  assert.equal(server.prefs.palette.v, 'rose');
  assert.equal(server.prefs.micId, undefined);
});
