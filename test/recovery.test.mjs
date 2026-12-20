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
let server; let dataDir; let ownerCookie;
before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', DATA_DIR: (dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-rec-'))), SUPERADMIN_PHONES: OWNER };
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
  ownerCookie = owner.cookie;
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
  assert.equal((await call(owner.cookie, 'POST', '/api/me/password', { username: 'bossman', new_password: 'ordinary-pass-1' })).status, 403, 'a person does not set it alone');
  {   // the ordinary login and password of the administrator are given from outside (as the owner has nobody above)
    const { DatabaseSync } = await import('node:sqlite');
    const { hashPassword } = await import('../server/src/passwords.js');
    const db = new DatabaseSync(path.join(dataDir, 'suhbat.db'));
    db.function('nrm', (x) => x); db.function('lc', (x) => (x == null ? x : String(x).toLowerCase()));
    db.prepare('UPDATE users SET username = ?, pw_hash = ? WHERE id = ?').run('bossman', hashPassword('ordinary-pass-1'), owner.data.user.id);
    db.close();
  }
  assert.equal((await call(owner.cookie, 'PUT', '/api/admin/credentials', { login: 'console.boss', password: 'console-password-1' })).status, 200);
  const plain = await call('', 'POST', '/api/auth/login', { login: 'bossman', password: 'ordinary-pass-1' });
  assert.equal(plain.data.error, 'admin_password_required');
  for (const [url, login] of [['/api/auth/login', 'bossman'], ['/api/auth/login', '@bossman'], ['/api/auth/login', 'console.boss'], ['/api/auth/admin-login', 'bossman'], ['/api/auth/admin-login', 'console.boss']]) {
    assert.equal((await call('', 'POST', url, { login, password: 'console-password-1' })).status, 200, `${url} ${login}`);
  }
  assert.equal((await call('', 'POST', '/api/auth/admin-login', { login: 'bossman', password: 'ordinary-pass-1' })).status, 401);
});

test('the administrator types the new password himself; a person without a login gets one; the card shows how the person signs in', async () => {
  const owner = { cookie: ownerCookie };
  const p2 = '+998900097002';
  const a2 = await call('', 'POST', '/api/auth/request', { phone: p2 });
  const plain = await call('', 'POST', '/api/auth/verify', { phone: p2, code: a2.data.dev_code, name: 'Без логина' });
  const id = plain.data.user.id;
  // the card: the login, the phone and whether a password exists
  const card0 = (await call(owner.cookie, 'GET', `/api/admin/users/${id}`)).data.user;
  assert.equal(card0.username, null);
  assert.equal(card0.has_password, false);
  assert.equal(card0.phone, p2);
  // no login yet: one has to be given with the password
  assert.equal((await call(owner.cookie, 'POST', `/api/admin/users/${id}/password`, { password: 'typed-by-admin-1' })).data.error, 'no_login');
  assert.equal((await call(owner.cookie, 'POST', `/api/admin/users/${id}/password`, { username: 'ab', password: 'typed-by-admin-1' })).data.error, 'invalid_username');
  assert.equal((await call(owner.cookie, 'POST', `/api/admin/users/${id}/password`, { username: 'nologin_user', password: 'short' })).data.error, 'weak_password');
  const given = await call(owner.cookie, 'POST', `/api/admin/users/${id}/password`, { username: 'nologin_user', password: 'typed-by-admin-1' });
  assert.equal(given.status, 200, JSON.stringify(given.data));
  assert.equal(given.data.password, 'typed-by-admin-1', 'the typed password is the one that works');
  assert.equal((await call('', 'POST', '/api/auth/login', { login: 'nologin_user', password: 'typed-by-admin-1' })).status, 200);
  const card1 = (await call(owner.cookie, 'GET', `/api/admin/users/${id}`)).data.user;
  assert.equal(card1.username, 'nologin_user');
  assert.equal(card1.has_password, true);
  // a login already taken by somebody else
  const a3 = await call('', 'POST', '/api/auth/request', { phone: '+998900097003' });
  const third = await call('', 'POST', '/api/auth/verify', { phone: '+998900097003', code: a3.data.dev_code, name: 'Третий' });
  assert.equal((await call(owner.cookie, 'POST', `/api/admin/users/${third.data.user.id}/password`, { username: 'NOLOGIN_USER', password: 'typed-by-admin-2' })).data.error, 'username_taken');
});
