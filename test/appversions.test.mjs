// The administrator sees which version of the Android app people have, and can send those who lag behind a private reminder.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22016;
const BASE = `http://127.0.0.1:${PORT}`;
let server; let admin; let old; let fresh;
async function call(cookie, method, url, body, ua = 'node-test') {
  const r = await fetch(BASE + url, { method, headers: { 'user-agent': ua, ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ') };
}
const login = async (phone, name, ua) => { const r = await call('', 'POST', '/api/auth/request', { phone }, ua); return call('', 'POST', '/api/auth/verify', { phone, code: r.data.dev_code, name }, ua); };

before(async () => {
  const dl = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-dl-'));
  fs.writeFileSync(path.join(dl, 'suhbat-dosh-0.3.0-android.apk'), 'x');
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', SUPERADMIN_PHONES: '+998900089001', DOWNLOADS_DIR: dl, DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-av-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  admin = await login('+998900089001', 'Админ');
  old = await login('+998900089002', 'Старый', 'Mozilla/5.0 (Linux; Android 13; SM-A135F) Chrome/120 Mobile SuhbatApp/0.2.5');
  fresh = await login('+998900089003', 'Свежий', 'Mozilla/5.0 (Linux; Android 14; Pixel 7) Chrome/120 Mobile SuhbatApp/0.3.0');
});
after(() => { server?.kill(); });

test('versions are counted, the ones behind are named, and the reminder reaches only them', async () => {
  const r = await call(admin.cookie, 'GET', '/api/admin/app-versions');
  assert.equal(r.status, 200);
  assert.equal(r.data.latest, '0.3.0');
  assert.deepEqual(r.data.groups.map((g) => g.version).sort(), ['0.2.5', '0.3.0']);
  assert.deepEqual(r.data.outdated.map((p) => p.name), ['Старый']);
  assert.equal((await call(admin.cookie, 'POST', '/api/admin/app-versions/remind', {})).status, 400, 'asks for a confirmation');
  const sent = await call(admin.cookie, 'POST', '/api/admin/app-versions/remind', { confirm: true });
  assert.equal(sent.data.sent, 1);
  const chats = (await call(old.cookie, 'GET', '/api/chats')).data.chats;
  const svc = chats.find((c) => /Suhbat|Сухбат/i.test(c.title || c.peer?.name || '') || c.last_message?.text?.includes('новая версия'));
  assert.ok(svc, 'the one behind has a message about the new version');
  const none = (await call(fresh.cookie, 'GET', '/api/chats')).data.chats;
  assert.equal(none.some((c) => c.last_message?.text?.includes('новая версия')), false);
});
