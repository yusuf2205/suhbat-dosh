// The full restore test: the app is started on a copy of a database in the "restore test" mode (nothing runs in the background), and the check of
// scripts/restore-full-check.mjs signs in, opens the chats, reads messages and opens a file, as scripts/restore-full.sh does inside its container.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22001;
const BASE = `http://127.0.0.1:${PORT}`;
async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ') };
}
const env0 = () => { const e = { ...process.env, HOST: '127.0.0.1', PORT: String(PORT), NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'info', APP_SECRET: 'restore-test-only-secret-not-used-anywhere' }; delete e.NODE_OPTIONS; delete e.NODE_TEST_CONTEXT; return e; };
async function up(env) {
  const p = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'inherit'] });
  let log = ''; p.stdout.on('data', (d) => { log += d; });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  return { p, log: () => log };
}
const stop = (p) => new Promise((r) => { p.once('exit', r); p.kill(); });

test('a restored copy comes up in the restore-test mode, people sign in, chats and messages and files open', { timeout: 120_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-restorefull-'));
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-restorefull-copy-'));
  // 1. a normal server makes the "live" data
  let s = await up({ ...env0(), DATA_DIR: dir });
  const login = async (phone, name) => { const a = await call('', 'POST', '/api/auth/request', { phone }); return call('', 'POST', '/api/auth/verify', { phone, code: a.data.dev_code, name }); };
  const a = await login('+998900041001', 'Мадина'); const b = await login('+998900041002', 'Азиз');
  const chat = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.data.user.id })).data.chat;
  for (let i = 0; i < 6; i++) await call((i % 2 ? b : a).cookie, 'POST', `/api/chats/${chat.id}/messages`, { text: `привет ${i}`, client_id: `c${i}-${Date.now()}` });
  const up1 = await fetch(`${BASE}/api/chats/${chat.id}/files?name=x.txt`, { method: 'POST', headers: { cookie: a.cookie, 'content-type': 'text/plain' }, body: 'hello' });
  assert.equal(up1.status, 201);
  await stop(s.p);   // closed in order: the database is whole in one file
  // 2. the copy, and a second server on it that does nothing in the background
  const live = new DatabaseSync(path.join(dir, 'suhbat.db'));   // like the nightly snapshot: one whole file, whatever is still in the log of the database
  live.exec(`VACUUM INTO '${path.join(scratch, 'suhbat.db').replaceAll('\\', '/')}'`);
  live.close();
  s = await up({ ...env0(), DATA_DIR: dir, DB_DIR: scratch, RESTORE_TEST: '1' });
  try {
    assert.match(s.log(), /"restore_test":true/, 'the app knows it is only a test');
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/restore-full-check.mjs'], { cwd: root, env: { ...env0(), RESTORE_DB: path.join(scratch, 'suhbat.db'), RESTORE_TEST: '1' }, encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 0, `the check failed:\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /"ok":true/);
    assert.match(r.stdout, /the newest messages of a chat are read/);
    assert.match(r.stdout, /files open from the data folder/);
  } finally { await stop(s.p); }
});
