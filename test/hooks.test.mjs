import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22014;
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

// An owner of a group makes a webhook; a script posts to its address and the text appears in the chat from the webhook. A plain member cannot make one; a deleted one stops working.
let server; let owner; let member;
before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-hk-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  owner = await login('+998900087001', 'Хозяин');
  member = await login('+998900087002', 'Участник');
});
after(() => { server?.kill(); });

test('a webhook of a group takes JSON, a form and plain text, and is shown as its own sender', async () => {
  const chat = (await call(owner.cookie, 'POST', '/api/chats', { type: 'group', title: 'Дом', member_ids: [member.data.user.id] })).data.chat;
  assert.equal((await call(member.cookie, 'POST', `/api/chats/${chat.id}/hooks`, { name: 'Чужой' })).status, 403);
  const made = await call(owner.cookie, 'POST', `/api/chats/${chat.id}/hooks`, { name: 'Сервер' });
  assert.equal(made.status, 200);
  const url = `${BASE}/hook/${made.data.token}`;
  let r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'диск почти полон' }) });
  assert.equal(r.status, 200);
  r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'text=из+формы' });
  assert.equal(r.status, 200);
  r = await fetch(url, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'просто текст' });
  assert.equal(r.status, 200);
  assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) })).status, 400);
  assert.equal((await fetch(`${BASE}/hook/1:${'x'.repeat(24)}`, { method: 'POST', body: 'a' })).status, 404);
  const msgs = (await call(member.cookie, 'GET', `/api/chats/${chat.id}/messages`)).data.messages;
  const texts = msgs.map((m) => m.text);
  assert.ok(texts.includes('диск почти полон') && texts.includes('из формы') && texts.includes('просто текст'), texts.join('|'));
  const hookMsg = msgs.find((m) => m.text === 'диск почти полон');
  assert.notEqual(hookMsg.sender_id, owner.data.user.id);
  assert.equal((await call(member.cookie, 'GET', `/api/chats/${chat.id}/hooks`)).status, 403);
  const list = (await call(owner.cookie, 'GET', `/api/chats/${chat.id}/hooks`)).data.hooks;
  assert.equal(list.length, 1);
  assert.equal((await call(owner.cookie, 'DELETE', `/api/chats/${chat.id}/hooks/${list[0].id}`)).status, 200);
  assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'ещё' }) })).status, 404);
});
