// The automatic cleaning of the disk: takes old files by the rule, keeps the messages, keeps what an administrator marked.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21965;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-acl-'));
let server;
async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
}
const login = async (phone, name) => { const a = await call('', 'POST', '/api/auth/request', { phone }); return call('', 'POST', '/api/auth/verify', { phone, code: a.data.dev_code, name }); };
before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', DATA_DIR: DATA, SUPERADMIN_PHONES: '+998900000001', OTP_REQUESTS_PER_IP: '50' };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
});
after(() => server?.kill());

async function sendFile(cookie, chatId, name, n) {
  const bytes = Buffer.from(`%PDF-1.4 ${name} ${n}`);
  const init = await call(cookie, 'POST', `/api/chats/${chatId}/uploads`, { name, size: bytes.length, client_id: `acl-${n}-0000001` });
  await fetch(`${BASE}/api/uploads/${init.data.upload_id}?offset=0`, { method: 'PUT', headers: { cookie, 'content-type': 'application/octet-stream' }, body: bytes });
  return (await call(cookie, 'POST', `/api/uploads/${init.data.upload_id}/complete`)).data.message;
}

test('old files are taken by the rule, the messages stay, a marked one is kept, a new one is not touched', { timeout: 60_000 }, async () => {
  const admin = await login('+998900000001', 'Админ');
  const a = await login('+998903330001', 'Нодира');
  const b = await login('+998903330002', 'Шавкат');
  const chat = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.data.user.id })).data.chat;
  const old = await sendFile(a.cookie, chat.id, 'старый.pdf', 1);
  const marked = await sendFile(a.cookie, chat.id, 'важный.pdf', 2);
  const fresh = await sendFile(a.cookie, chat.id, 'новый.pdf', 3);
  // two of them are old: the age is set straight in the database
  const db = new DatabaseSync(path.join(DATA, 'suhbat.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  const longAgo = Date.now() - 400 * 86400_000;
  for (const m of [old, marked]) db.prepare('UPDATE files SET created_at = ? WHERE id = ?').run(longAgo, m.file.id);
  db.close();
  assert.equal((await call(admin.cookie, 'POST', `/api/admin/messages/${marked.id}/mark`, {})).status, 200);

  // off by default; the rule is saved and shows what it would take
  assert.equal((await call(admin.cookie, 'GET', '/api/admin/autoclean')).data.rule.enabled, false);
  const set = await call(admin.cookie, 'PUT', '/api/admin/autoclean', { enabled: true, kinds: ['file'], chat_types: ['direct', 'group', 'channel'], older_days: 365, only_low: false });
  assert.equal(set.data.preview.files, 1, 'only the old one that is not marked');
  assert.equal((await call(admin.cookie, 'POST', '/api/admin/autoclean/run', {})).status, 400, 'asks for a confirmation');
  const run = await call(admin.cookie, 'POST', '/api/admin/autoclean/run', { confirm: true });
  assert.equal(run.data.files, 1);

  const msgs = (await call(b.cookie, 'GET', `/api/chats/${chat.id}/messages`)).data.messages;
  assert.equal(msgs.length, 3, 'the messages stay');
  assert.equal((await fetch(`${BASE}/api/files/${old.file.id}`, { headers: { cookie: b.cookie } })).status, 404, 'the old file is gone');
  assert.equal((await fetch(`${BASE}/api/files/${marked.file.id}`, { headers: { cookie: b.cookie } })).status, 200, 'a marked one is kept');
  assert.equal((await fetch(`${BASE}/api/files/${fresh.file.id}`, { headers: { cookie: b.cookie } })).status, 200, 'a new one is kept');
  // a person cannot reach it
  assert.ok([401, 403, 404].includes((await call(b.cookie, 'GET', '/api/admin/autoclean')).status));
  // nothing chosen, nothing taken
  const none = await call(admin.cookie, 'PUT', '/api/admin/autoclean', { enabled: true, kinds: [], chat_types: ['group'], older_days: 365, only_low: false });
  assert.equal(none.data.preview.files, 0);
});
