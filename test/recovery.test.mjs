// A forgotten password, and the sign-in of an administrator.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21970;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER = '+998900097001';
let server;
before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-rec-')), SUPERADMIN_PHONES: OWNER };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT; delete env.RESEND_API_KEY;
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

test('the main administrator gives a new password to somebody who forgot theirs; an administrator signs in with the console password', async () => {
  const ask = await call('', 'POST', '/api/auth/request', { phone: OWNER });
  const owner = await call('', 'POST', '/api/auth/verify', { phone: OWNER, code: ask.data.dev_code, name: 'Главный' });
  const person = await call('', 'POST', '/api/auth/register', { name: 'Забывчивый', username: 'forgetful', password: 'old-password-1' });
  assert.equal(person.status, 201);
  const id = person.data.user.id;
  assert.equal((await call(person.cookie, 'POST', `/api/admin/users/${id}/password`)).status, 403, 'not for ordinary people');
  const given = await call(owner.cookie, 'POST', `/api/admin/users/${id}/password`);
  assert.equal(given.status, 200, JSON.stringify(given.data));
  assert.equal(given.data.login, 'forgetful');
  assert.equal((await call(person.cookie, 'GET', '/api/me')).status, 401, 'the old sessions end');
  assert.equal((await call('', 'POST', '/api/auth/login', { login: 'forgetful', password: 'old-password-1' })).status, 401);
  assert.equal((await call('', 'POST', '/api/auth/login', { login: 'forgetful', password: given.data.password })).status, 200);

  // the administrator: an ordinary password and a console password
  assert.equal((await call(owner.cookie, 'POST', '/api/me/password', { username: 'bossman', new_password: 'ordinary-pass-1' })).status, 200);
  assert.equal((await call(owner.cookie, 'PUT', '/api/admin/credentials', { login: 'console.boss', password: 'console-password-1' })).status, 200);
  const plain = await call('', 'POST', '/api/auth/login', { login: 'bossman', password: 'ordinary-pass-1' });
  assert.equal(plain.data.error, 'admin_password_required');
  for (const [url, login] of [['/api/auth/login', 'bossman'], ['/api/auth/login', '@bossman'], ['/api/auth/login', 'console.boss'], ['/api/auth/admin-login', 'bossman'], ['/api/auth/admin-login', 'console.boss']]) {
    assert.equal((await call('', 'POST', url, { login, password: 'console-password-1' })).status, 200, `${url} ${login}`);
  }
  assert.equal((await call('', 'POST', '/api/auth/admin-login', { login: 'bossman', password: 'ordinary-pass-1' })).status, 401);
});
