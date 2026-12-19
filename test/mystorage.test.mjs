// "Free the room": a person clears their own old files of one kind from the server; the conversation stays, the others see it at once.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22003;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-ms-'));
let server;
before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'log', LOG_LEVEL: 'error', DATA_DIR: dataDir, REGISTRATION_OPEN: '1' };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('no start');
});
after(() => server?.kill());

async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
}
const signup = (username) => call('', 'POST', '/api/auth/register', { name: username, username, password: 'longenough1' });
const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');
async function upload(cookie, chatId, name) {
  const r = await fetch(`${BASE}/api/chats/${chatId}/files?name=${encodeURIComponent(name)}&client_id=up-${Math.random().toString(36).slice(2, 12)}`, { method: 'POST', headers: { cookie }, body: pdf });
  return (await r.json()).message;
}

test('a person clears their own old files of one kind, the messages stay', async () => {
  const a = await signup('alice_ms');
  const b = await signup('boris_ms');
  const chat = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.data.user.id })).data.chat;
  const old1 = await upload(a.cookie, chat.id, 'old1.pdf');
  const old2 = await upload(a.cookie, chat.id, 'old2.pdf');
  const fresh = await upload(a.cookie, chat.id, 'fresh.pdf');
  const theirs = await upload(b.cookie, chat.id, 'theirs.pdf');
  const db = new DatabaseSync(path.join(dataDir, 'suhbat.db'));
  const past = Date.now() - 200 * 86400_000;
  for (const m of [old1, old2, theirs]) db.prepare('UPDATE files SET created_at = ? WHERE id = ?').run(past, m.file.id);
  db.close();

  const q = `kind=file&days=90&chat_id=${chat.id}`;
  assert.deepEqual((await call(a.cookie, 'GET', `/api/me/storage/cleanable?${q}`)).data.files, 2, 'only my own old files count');
  assert.equal((await call(a.cookie, 'GET', '/api/me/storage/cleanable?kind=nonsense&days=90')).status, 400);
  assert.equal((await call(a.cookie, 'GET', `/api/me/storage/cleanable?kind=video&days=90&chat_id=${chat.id}`)).data.files, 0, 'another kind: nothing');

  const r = await call(a.cookie, 'POST', '/api/me/storage/clean', { kind: 'file', days: 90, chat_id: chat.id });
  assert.equal(r.data.files, 2);
  assert.equal(r.data.bytes, pdf.length * 2);
  const open = async (cookie, m) => (await fetch(`${BASE}/api/files/${m.file.id}`, { headers: { cookie } })).status;
  assert.equal(await open(b.cookie, old1), 404, 'the file is gone for the other side too');
  assert.equal(await open(a.cookie, fresh), 200, 'a fresh file stays');
  assert.equal(await open(b.cookie, theirs), 200, "someone else's file is never touched");
  const msgs = (await call(b.cookie, 'GET', `/api/chats/${chat.id}/messages`)).data.messages;
  assert.ok(msgs.some((m) => m.id === old1.id), 'the message itself stays');
  assert.equal((await call(a.cookie, 'POST', '/api/me/storage/clean', { kind: 'file', days: 90, chat_id: chat.id })).data.files, 0, 'nothing left to clear');
});
