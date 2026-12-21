// A scheduled message can repeat: after it is sent it stays in the list for its next time.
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
const PORT = 22027;
const BASE = `http://127.0.0.1:${PORT}`;
let server; let me; let chat; let dataDir;
async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ') };
}
const login = async (phone, name) => { const r = await call('', 'POST', '/api/auth/request', { phone }); return call('', 'POST', '/api/auth/verify', { phone, code: r.data.dev_code, name }); };
before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: (dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-repeat-'))) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  me = await login('+998900091001', 'Я');
  const other = await login('+998900091002', 'Сын');
  chat = (await call(me.cookie, 'POST', '/api/chats/direct', { user_id: other.data.user.id })).data.chat;
});
after(() => { server?.kill(); });

test('a repeating message is sent and stays for its next time; one that does not repeat is gone', { timeout: 90_000 }, async () => {
  const bad = await call(me.cookie, 'POST', `/api/chats/${chat.id}/schedule`, { text: 'x', send_at: Date.now() + 60_000, repeat: 'hourly' });
  assert.equal(bad.status, 400, 'an unknown rule');
  const at = Date.now() + 6000;
  const rep = await call(me.cookie, 'POST', `/api/chats/${chat.id}/schedule`, { text: 'every day', send_at: at, repeat: 'daily' });
  assert.equal(rep.status, 201);
  assert.equal(rep.data.scheduled.find((s) => s.text === 'every day').repeat, 'daily');
  await call(me.cookie, 'POST', `/api/chats/${chat.id}/schedule`, { text: 'once', send_at: at });
  let texts = [];
  for (let i = 0; i < 40 && !(texts.includes('every day') && texts.includes('once')); i++) {
    await new Promise((r) => setTimeout(r, 1000));
    texts = (await call(me.cookie, 'GET', `/api/chats/${chat.id}/messages`)).data.messages.map((m) => m.text);
  }
  assert.ok(texts.includes('every day') && texts.includes('once'), 'both were sent');
  const left = (await call(me.cookie, 'GET', '/api/scheduled')).data.scheduled;
  assert.equal(left.filter((s) => s.text === 'once').length, 0, 'the single one is gone');
  const again = left.find((s) => s.text === 'every day');
  assert.ok(again, 'the repeating one stays');
  assert.ok(Math.abs(again.send_at - (at + 86400_000)) < 2 * 3600_000, 'for the same time the next day');
  // the rule can be changed and taken off
  const p = await call(me.cookie, 'PATCH', `/api/scheduled/${again.id}`, { repeat: 'monthly' });
  assert.equal(p.data.scheduled.find((s) => s.id === again.id).repeat, 'monthly');
  const off = await call(me.cookie, 'PATCH', `/api/scheduled/${again.id}`, { repeat: null });
  assert.equal(off.data.scheduled.find((s) => s.id === again.id).repeat, null);
});
