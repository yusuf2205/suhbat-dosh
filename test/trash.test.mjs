// What a person deletes is kept for the administrator and can be put back, with its file; a secret message or a timer is not kept.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21966;
const BASE = `http://127.0.0.1:${PORT}`;
let server;
async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
}
const login = async (phone, name) => { const a = await call('', 'POST', '/api/auth/request', { phone }); return call('', 'POST', '/api/auth/verify', { phone, code: a.data.dev_code, name }); };

before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-trash-')), SUPERADMIN_PHONES: '+998900000001', OTP_REQUESTS_PER_IP: '50' };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
});
after(() => server?.kill());

test('a deleted message and its file come back with the same number', { timeout: 60_000 }, async () => {
  const admin = await login('+998900000001', 'Админ');
  const a = await login('+998902220001', 'Камила');
  const b = await login('+998902220002', 'Рустам');
  const chat = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.data.user.id })).data.chat;
  const text = (await call(a.cookie, 'POST', `/api/chats/${chat.id}/messages`, { text: 'Адрес склада: Чиланзар, 5', client_id: 'trash-0000001' })).data.message;
  const bytes = Buffer.from('%PDF-1.4 test file for the trash');
  const init = await call(a.cookie, 'POST', `/api/chats/${chat.id}/uploads`, { name: 'накладная.pdf', size: bytes.length, client_id: 'trash-file-0001' });
  await fetch(`${BASE}/api/uploads/${init.data.upload_id}?offset=0`, { method: 'PUT', headers: { cookie: a.cookie, 'content-type': 'application/octet-stream' }, body: bytes });
  const filed = (await call(a.cookie, 'POST', `/api/uploads/${init.data.upload_id}/complete`)).data.message;
  assert.ok(filed?.file?.id);

  // the person deletes both: the people of the chat do not see them
  assert.equal((await call(a.cookie, 'DELETE', `/api/messages/${text.id}`)).status, 200);
  assert.equal((await call(a.cookie, 'DELETE', `/api/messages/${filed.id}`)).status, 200);
  const seen = (await call(b.cookie, 'GET', `/api/chats/${chat.id}/messages`)).data.messages;
  assert.equal(seen.length, 0);
  assert.equal((await fetch(`${BASE}/api/files/${filed.file.id}`, { headers: { cookie: b.cookie } })).status, 404, 'a deleted file is closed to the people');

  // the administrator sees them in the trash, the file still opens for the administrator
  const list = (await call(admin.cookie, 'GET', `/api/admin/trash?chat_id=${chat.id}`)).data.trash;
  assert.deepEqual(list.map((t) => t.id).sort(), [text.id, filed.id].sort());
  assert.equal((await fetch(`${BASE}/api/admin/files/${filed.file.id}`, { headers: { cookie: admin.cookie } })).status, 200);
  const view = (await call(admin.cookie, 'GET', `/api/admin/chats/${chat.id}/messages`)).data;
  assert.ok(view.trash.includes(text.id));

  // put back
  assert.equal((await call(admin.cookie, 'POST', `/api/admin/trash/${text.id}/restore`)).status, 200);
  assert.equal((await call(admin.cookie, 'POST', `/api/admin/trash/${filed.id}/restore`)).status, 200);
  const back = (await call(b.cookie, 'GET', `/api/chats/${chat.id}/messages`)).data.messages;
  assert.deepEqual(back.map((m) => m.id), [text.id, filed.id]);
  assert.equal(back[0].text, 'Адрес склада: Чиланзар, 5');
  const file = await fetch(`${BASE}/api/files/${filed.file.id}`, { headers: { cookie: b.cookie } });
  assert.equal(file.status, 200);
  assert.ok(Buffer.from(await file.arrayBuffer()).equals(bytes));
  // a second restore is refused, and an ordinary person cannot reach the trash
  assert.equal((await call(admin.cookie, 'POST', `/api/admin/trash/${text.id}/restore`)).status, 404);
  assert.ok([401, 403, 404].includes((await call(b.cookie, 'GET', '/api/admin/trash')).status));
});

test('the trash lists everything from all chats, finds by words, and a message can be thrown away for good', { timeout: 60_000 }, async () => {
  const admin = await login('+998900000001', 'Админ');
  const a = await login('+998902220011', 'Гулнора');
  const b = await login('+998902220012', 'Отабек');
  const chat = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.data.user.id })).data.chat;
  const m1 = (await call(a.cookie, 'POST', `/api/chats/${chat.id}/messages`, { text: 'Пароль от склада 4471', client_id: 'trash-1000001' })).data.message;
  const m2 = (await call(a.cookie, 'POST', `/api/chats/${chat.id}/messages`, { text: 'Увидимся завтра', client_id: 'trash-1000002' })).data.message;
  await call(a.cookie, 'DELETE', `/api/messages/${m1.id}`);
  await call(a.cookie, 'DELETE', `/api/messages/${m2.id}`);
  const all = (await call(admin.cookie, 'GET', '/api/admin/trash')).data;
  assert.ok(all.items.length >= 2);
  assert.ok(all.totals.count >= 2);
  assert.equal(all.days, 30);
  const one = all.items.find((t) => t.id === m1.id);
  assert.equal(one.author, 'Гулнора');
  assert.match(one.chat_title, /Гулнора/);
  const found = (await call(admin.cookie, 'GET', `/api/admin/trash?q=${encodeURIComponent('ПАРОЛЬ')}`)).data.items;
  assert.deepEqual(found.map((t) => t.id), [m1.id], 'finds by words, whatever the letter case');
  // for good: gone from the trash and cannot be restored
  assert.equal((await call(admin.cookie, 'DELETE', `/api/admin/trash/${m1.id}`)).status, 200);
  assert.equal((await call(admin.cookie, 'POST', `/api/admin/trash/${m1.id}/restore`)).status, 404);
  assert.equal((await call(admin.cookie, 'GET', `/api/admin/trash?q=${encodeURIComponent('пароль')}`)).data.items.length, 0);
  assert.ok([401, 403, 404].includes((await call(b.cookie, 'DELETE', `/api/admin/trash/${m2.id}`)).status));
});
