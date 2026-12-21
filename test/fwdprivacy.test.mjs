// The author of a message may ask not to be named when it is forwarded.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const home = os.homedir();
const browserPath = [process.env.UI_TEST_BROWSER, process.env.PLAYWRIGHT_CHROMIUM,
  ...['chromium-1243', 'chromium-1200', 'chromium-1181'].map((d) => path.join(home, 'AppData/Local/ms-playwright', d, 'chrome-win64/chrome.exe')),
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find((p) => p && fs.existsSync(p)) || null;
let chromium = null;
try { ({ chromium } = await import('playwright-core')); } catch { /* not installed */ }
const canRun = !!(browserPath && chromium);
const cookiesOf = (str) => str.split('; ').filter(Boolean).map((p) => { const i = p.indexOf('='); return { name: p.slice(0, i), value: p.slice(i + 1), domain: '127.0.0.1', path: '/' }; });

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22028;
const BASE = `http://127.0.0.1:${PORT}`;
let server; let me; let chat; let dataDir;
async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ') };
}
const login = async (phone, name) => { const r = await call('', 'POST', '/api/auth/request', { phone }); return call('', 'POST', '/api/auth/verify', { phone, code: r.data.dev_code, name }); };
before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: (dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-fwdpriv-'))) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
});
after(() => { server?.kill(); });

test('with the setting on, a forwarded message does not name its author; with it off it does', async () => {
  const a = await login('+998900092001', 'Автор');
  const b = await login('+998900092002', 'Второй');
  const c = await login('+998900092003', 'Третий');
  const ab = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.data.user.id })).data.chat;
  const bc = (await call(b.cookie, 'POST', '/api/chats/direct', { user_id: c.data.user.id })).data.chat;
  const m1 = (await call(a.cookie, 'POST', `/api/chats/${ab.id}/messages`, { text: 'one' })).data.message;
  const f1 = (await call(b.cookie, 'POST', `/api/chats/${bc.id}/messages`, { forward_of: m1.id })).data.message;
  assert.equal(f1.forward_from, 'Автор', 'by default the author is named');
  assert.equal((await call(a.cookie, 'PATCH', '/api/me', { privacy: { forward: 'sometimes' } })).status, 400);
  const set = await call(a.cookie, 'PATCH', '/api/me', { privacy: { forward: 'nobody' } });
  assert.equal(set.data.user.privacy.forward, 'nobody');
  const f2 = (await call(b.cookie, 'POST', `/api/chats/${bc.id}/messages`, { forward_of: m1.id })).data.message;
  assert.equal(f2.forward_from, '~hidden', 'now it is a hidden author');
  assert.ok(!JSON.stringify(f2).includes('Автор'), 'the name is nowhere in what the third person receives');
  const own = (await call(a.cookie, 'POST', `/api/chats/${ab.id}/messages`, { forward_of: m1.id })).data.message;
  assert.equal(own.forward_from, 'Автор', 'the author forwarding their own message is shown as usual');
});
