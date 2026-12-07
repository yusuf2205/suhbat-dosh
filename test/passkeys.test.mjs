// Passkeys: a virtual authenticator (fingerprint of a device) adds a key and then signs in with it, no password. Skipped when there is no browser.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21991;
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
const cookiesOf = (str) => str.split('; ').filter(Boolean).map((p) => { const i = p.indexOf('='); return { name: p.slice(0, i), value: p.slice(i + 1), domain: 'localhost', path: '/' }; });

let server; let browser; let me;
before(async () => {
  if (!canRun) return;
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-pk-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  me = await login('+998900097001', 'Ключник');
  browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
});
after(async () => { await browser?.close(); server?.kill(); });

const LOCAL = `http://localhost:${PORT}`;
test('a passkey is added and then signs in without a password; an unknown key is refused', { skip: !canRun }, async () => {
  const ctx = await browser.newContext();
  await ctx.addCookies(cookiesOf(me.cookie));
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  await page.goto(`${LOCAL}/#/`);
  await page.waitForSelector('#root *');
  const added = await page.evaluate(async () => { const m = await import('/js/passkeys.js'); const r = await m.addPasskey('Тест'); return { key: r.key, list: (await m.listPasskeys()).keys.length }; });
  assert.equal(added.list, 1);
  // sign out (cookies gone) and sign in with the key
  await ctx.clearCookies();
  const me2 = await page.evaluate(async () => {
    const before = await fetch('/api/me');
    const m = await import('/js/passkeys.js');
    const r = await m.loginWithPasskey();
    const after = await fetch('/api/me');
    return { before: before.status, user: r.user?.name, after: after.status };
  });
  assert.equal(me2.before, 401);
  assert.equal(me2.user, 'Ключник');
  assert.equal(me2.after, 200);
  // a second sign-in works too (the counter moves forward)
  await ctx.clearCookies();
  const again = await page.evaluate(async () => { const m = await import('/js/passkeys.js'); return (await m.loginWithPasskey()).user?.name; });
  assert.equal(again, 'Ключник');
  // an unknown key / a bad signature are refused
  const bad = await page.evaluate(async () => {
    const o = await (await fetch('/api/auth/passkey/options', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
    const r = await fetch('/api/auth/passkey/verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'AAAA', response: { clientDataJSON: 'e30', authenticatorData: 'AA', signature: 'AA' } }) });
    return { status: r.status, ch: !!o.challenge };
  });
  assert.equal(bad.status, 401);
  assert.ok(bad.ch);
  await ctx.close();
});
