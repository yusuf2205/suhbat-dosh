// Switches of the NAS network show up in the administrators' journal, once each.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21973;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER = '+998900097003';
let server;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-netlog-'));
before(async () => {
  fs.writeFileSync(path.join(dir, 'events.log'), '1796537000|LAN1|LAN2|на LAN1 пропал интернет\n1796537600|LAN2|LAN1|LAN1 быстрее\n');
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-nl-')), SUPERADMIN_PHONES: OWNER, NETCTL_DIR: dir, NETCTL_EVERY_MS: '500' };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('no start');
});
after(() => server?.kill());

test('the switches are in the journal, with the original time, and not twice', async () => {
  const ask = await fetch(`${BASE}/api/auth/request`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: OWNER }) }).then((r) => r.json());
  const ver = await fetch(`${BASE}/api/auth/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: OWNER, code: ask.dev_code, name: 'Главный' }) });
  const cookie = (ver.headers.get('set-cookie') || '').split(';')[0];
  let events = [];
  for (let i = 0; i < 40 && events.length < 2; i++) {
    await new Promise((r) => setTimeout(r, 300));
    const j = await fetch(`${BASE}/api/admin/audit?action=net.switch`, { headers: { cookie } }).then((r) => r.json());
    events = (j.events || j.items || j.rows || []).filter((e) => e.action === 'net.switch');
  }
  assert.equal(events.length, 2, 'both switches imported');
  assert.ok(events.some((e) => e.ts === 1796537000 * 1000 && e.details.from === 'LAN1' && e.details.to === 'LAN2'));
  fs.appendFileSync(path.join(dir, 'events.log'), '1796538000|LAN1|LAN2|test\n');
});

test('actions of the bot and the panel are in the journal too', async () => {
  fs.writeFileSync(path.join(dir, 'actions.log'), `${Date.now()}|Юсуф (1750615601), панель|restart|suhbat-suhbat-1\n`);
  const ask = await fetch(`${BASE}/api/auth/request`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: OWNER }) }).then((r) => r.json());
  const ver = await fetch(`${BASE}/api/auth/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: OWNER, code: ask.dev_code }) });
  const cookie = (ver.headers.get('set-cookie') || '').split(';')[0];
  let ev = [];
  for (let i = 0; i < 260 && !ev.length; i++) {   // the importer looks once a minute
    await new Promise((r) => setTimeout(r, 300));
    const j = await fetch(`${BASE}/api/admin/audit?action=net.action`, { headers: { cookie } }).then((r) => r.json());
    ev = (j.events || j.items || j.rows || []).filter((e) => e.action === 'net.action');
  }
  assert.equal(ev.length, 1);
  assert.equal(ev[0].details.action, 'restart');
  assert.match(ev[0].details.who, /Юсуф/);
});

test('messages of the bot are in the journal, once each', async () => {
  const t = Date.now();
  fs.writeFileSync(path.join(dir, 'notices.log'), `${t - 1000}|info|первая строка / вторая\n${t}|crit|🚨 интернета нет | с чертой\n`);
  const ask = await fetch(`${BASE}/api/auth/request`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: OWNER }) }).then((r) => r.json());
  const ver = await fetch(`${BASE}/api/auth/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: OWNER, code: ask.dev_code }) });
  const cookie = (ver.headers.get('set-cookie') || '').split(';')[0];
  let ev = [];
  for (let i = 0; i < 100 && ev.length < 2; i++) {
    await new Promise((r) => setTimeout(r, 300));
    const j = await fetch(`${BASE}/api/admin/audit?action=net.notice`, { headers: { cookie } }).then((r) => r.json());
    ev = (j.events || j.items || j.rows || []).filter((e) => e.action === 'net.notice');
  }
  assert.equal(ev.length, 2);
  assert.ok(ev.some((e) => e.details.level === 'crit' && e.details.text.includes('с чертой')));
});
