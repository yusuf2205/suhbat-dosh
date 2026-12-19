// A link to a file from any chat for a person who has no account: 24 hours by default, works without a session, stops when revoked or expired.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22006;
const BASE = `http://127.0.0.1:${PORT}`;
let server;
before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'log', LOG_LEVEL: 'error', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-fl-')), REGISTRATION_OPEN: '1' };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('no start');
});
after(() => server?.kill());
async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
}
const signup = (username) => call('', 'POST', '/api/auth/register', { name: username, username, password: 'longenough1' });
const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');

test('a file of an ordinary chat is given by a link to somebody without an account', async () => {
  const a = await signup('alice_fl');
  const b = await signup('boris_fl');
  const chat = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.data.user.id })).data.chat;
  const up = await fetch(`${BASE}/api/chats/${chat.id}/files?name=big.pdf&client_id=up-flaaaaaaaa`, { method: 'POST', headers: { cookie: a.cookie }, body: pdf });
  const msg = (await up.json()).message;

  // the receiver makes the link, not only the sender; the file is not in anybody's Saved chat
  const item = await call(b.cookie, 'POST', '/api/drive', { file_id: msg.file.id, folder: '' });
  assert.equal(item.status, 201);
  const sh = await call(b.cookie, 'POST', `/api/drive/${item.data.item.id}/share`, { ttl_hours: 24 });
  assert.equal(sh.status, 201);
  const token = sh.data.share.url.split('/').filter(Boolean).pop();
  assert.ok(Math.abs(sh.data.share.expires_at - (Date.now() + 24 * 3600_000)) < 60_000, 'for 24 hours');

  // a stranger without a session
  const meta = await call('', 'GET', `/api/s/${token}/meta`);
  assert.equal(meta.status, 200);
  assert.equal(meta.data.name, 'big.pdf');
  const key = await call('', 'POST', `/api/s/${token}/unlock`, {});
  const dl = await fetch(BASE + key.data.url);
  assert.equal(dl.status, 200);
  assert.equal(Buffer.from(await dl.arrayBuffer()).equals(pdf), true);

  // revoked: gone
  await call(b.cookie, 'DELETE', `/api/drive/shares/${token}`);
  assert.equal((await call('', 'GET', `/api/s/${token}/meta`)).status, 404);

  // somebody outside the chat cannot make a link to it
  const c = await signup('cem_fl');
  assert.equal((await call(c.cookie, 'POST', '/api/drive', { file_id: msg.file.id, folder: '' })).status, 404);
});
