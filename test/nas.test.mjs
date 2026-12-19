// "Choose from the NAS": only administrators; only inside the folder that was shown; the file goes into the chat as a message.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22011;
const BASE = `http://127.0.0.1:${PORT}`;
let server;
const share = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-nas-'));
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-out-'));
fs.mkdirSync(path.join(share, 'Фильмы'));
fs.writeFileSync(path.join(share, 'Фильмы', 'кино.mp4'), Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(200)]));
fs.writeFileSync(path.join(share, 'заметка.txt'), 'привет с диска');
fs.writeFileSync(path.join(share, '.скрытый'), 'x');
fs.writeFileSync(path.join(outside, 'secret.txt'), 'за пределами');
let linked = false;
try { fs.symlinkSync(outside, path.join(share, 'ссылка'), 'junction'); linked = true; } catch { /* no right to make links here */ }

before(async () => {
  const env = {
    ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', NAS_ROOT: share,
    DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-nasd-')), SUPERADMIN_PHONES: '+998900085001', OTP_REQUESTS_PER_IP: '500',
  };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('server did not start');
});
after(() => server?.kill());

async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
async function login(phone, name) {
  const r = await fetch(`${BASE}/api/auth/request`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone }) });
  const code = (await r.json()).dev_code;
  const v = await fetch(`${BASE}/api/auth/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone, code, name }) });
  return { cookie: v.headers.get('set-cookie').split(';')[0], user: (await v.json()).user };
}

test('the administrator browses the folder and sends a file; others and escapes are refused', async () => {
  const admin = await login('+998900085001', 'Админ');
  const bob = await login('+998900085002', 'Боб');
  const chat = (await call(admin.cookie, 'POST', '/api/chats/direct', { user_id: bob.user.id })).data.chat;

  assert.equal((await call(bob.cookie, 'GET', '/api/nas/list')).status, 403, 'not an administrator');
  assert.equal((await call(bob.cookie, 'POST', '/api/nas/send', { chat_id: chat.id, path: 'заметка.txt' })).status, 403);

  const top = (await call(admin.cookie, 'GET', '/api/nas/list')).data;
  assert.equal(top.configured, true);
  assert.deepEqual(top.entries.map((e) => e.name).filter((n) => n !== 'ссылка'), ['Фильмы', 'заметка.txt'], 'folders first, hidden ones not shown');
  const inner = (await call(admin.cookie, 'GET', '/api/nas/list?path=' + encodeURIComponent('Фильмы'))).data;
  assert.deepEqual(inner.entries.map((e) => e.name), ['кино.mp4']);

  assert.equal((await call(admin.cookie, 'GET', '/api/nas/list?path=' + encodeURIComponent('../..'))).status, 403, 'no way up');
  assert.equal((await call(admin.cookie, 'POST', '/api/nas/send', { chat_id: chat.id, path: '../' + path.basename(outside) + '/secret.txt' })).status, 403);
  if (linked) assert.equal((await call(admin.cookie, 'POST', '/api/nas/send', { chat_id: chat.id, path: 'ссылка/secret.txt' })).status, 403, 'a link that leads out is no door');
  assert.equal((await call(admin.cookie, 'POST', '/api/nas/send', { chat_id: chat.id, path: 'Фильмы' })).status, 400, 'a folder is not a file');

  const sent = await call(admin.cookie, 'POST', '/api/nas/send', { chat_id: chat.id, path: 'заметка.txt' });
  assert.equal(sent.status, 201);
  assert.equal(sent.data.message.file.name, 'заметка.txt');
  const got = await fetch(BASE + sent.data.message.file.url, { headers: { cookie: bob.cookie } });
  assert.equal(await got.text(), 'привет с диска');
  const video = await call(admin.cookie, 'POST', '/api/nas/send', { chat_id: chat.id, path: 'Фильмы/кино.mp4' });
  assert.equal(video.status, 201);
  assert.equal(video.data.message.kind, 'video');
  assert.equal(fs.readFileSync(path.join(share, 'заметка.txt'), 'utf8'), 'привет с диска', 'the original stays');
});
