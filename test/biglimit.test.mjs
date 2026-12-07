// The limit of one file is 5 GB (parts are resumable, so big files are fine): an upload of 4 GB is accepted, 6 GB is refused, and the config tells the clients.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21984; const BASE = `http://127.0.0.1:${PORT}`;
let server;
before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'log', LOG_LEVEL: 'error', REGISTRATION_OPEN: '1', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-big-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT; delete env.MAX_UPLOAD_MB;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('no start');
});
after(() => server?.kill());
async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
}

test('5 GB per file', async () => {
  const a = await call('', 'POST', '/api/auth/register', { name: 'big_a', username: 'big_a', password: 'longenough1' });
  const b = await call('', 'POST', '/api/auth/register', { name: 'big_b', username: 'big_b', password: 'longenough1' });
  const chat = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.data.user.id })).data.chat;
  assert.equal((await call(a.cookie, 'GET', '/api/config')).data.max_upload_bytes, 5120 * 1024 * 1024);
  const ok = await call(a.cookie, 'POST', `/api/chats/${chat.id}/uploads`, { name: 'film.mp4', size: 4 * 1024 * 1024 * 1024, client_id: 'big-upload-0001' });
  assert.equal(ok.status, 201);
  assert.equal(ok.data.received, 0);
  const tooBig = await call(a.cookie, 'POST', `/api/chats/${chat.id}/uploads`, { name: 'huge.mkv', size: 6 * 1024 * 1024 * 1024, client_id: 'big-upload-0002' });
  assert.equal(tooBig.status, 400);
  await call(a.cookie, 'DELETE', `/api/uploads/${ok.data.upload_id}`);
});
