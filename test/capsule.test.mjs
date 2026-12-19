// A time capsule: a text for the future that waits in the list of scheduled messages (between a day and ten years ahead) with the day it was written.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22017;
const BASE = `http://127.0.0.1:${PORT}`;
let server; let me; let chat;
async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ') };
}
const login = async (phone, name) => { const r = await call('', 'POST', '/api/auth/request', { phone }); return call('', 'POST', '/api/auth/verify', { phone, code: r.data.dev_code, name }); };
before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-cp-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  me = await login('+998900090001', 'Я');
  const other = await login('+998900090002', 'Сын');
  chat = (await call(me.cookie, 'POST', '/api/chats/direct', { user_id: other.data.user.id })).data.chat;
});
after(() => { server?.kill(); });

test('a capsule is accepted from a day to ten years ahead and waits in the list', async () => {
  const y = 366 * 86400_000;
  const post = (at, text = 'Привет из прошлого') => call(me.cookie, 'POST', `/api/chats/${chat.id}/capsule`, { text, send_at: at });
  assert.equal((await post(Date.now() + 3600_000)).status, 400, 'less than a day');
  assert.equal((await post(Date.now() + 11 * y)).status, 400, 'more than ten years');
  assert.equal((await post(Date.now() + 5 * y, '')).status, 400, 'empty');
  const ok = await post(Date.now() + 5 * y);
  assert.equal(ok.status, 201);
  const s = ok.data.scheduled[0];
  assert.match(s.text, /Капсула времени, написана \d\d\.\d\d\.\d{4}/);
  assert.match(s.text, /Привет из прошлого/);
  assert.equal(s.chat_id, chat.id);
});
