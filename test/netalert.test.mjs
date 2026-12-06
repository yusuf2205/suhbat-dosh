// Sign-ins that look wrong are reported to the NAS bot.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21974;
const BASE = `http://127.0.0.1:${PORT}`;
let server; let upstream; const got = [];
before(async () => {
  upstream = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c));
    req.on('end', () => { got.push({ url: req.url, secret: req.headers['x-secret'], body: JSON.parse(b || '{}') }); res.end('{}'); });
  }).listen(21975, '127.0.0.1');
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-na-')), NETBOT_URL: 'http://127.0.0.1:21975', NETBOT_SECRET: 'test-secret' };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('no start');
});
after(() => { server?.kill(); upstream?.close(); });

const post = (url, body) => fetch(BASE + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('many failed sign-ins from one address are reported once, with the secret', async () => {
  for (let i = 0; i < 9; i++) await post('/api/auth/login', { login: `nobody${i}`, password: 'wrong-password' });
  await new Promise((r) => setTimeout(r, 400));
  const alerts = got.filter((g) => g.url === '/internal/alert');
  assert.equal(alerts.length, 1, JSON.stringify(got));
  assert.equal(alerts[0].secret, 'test-secret');
  assert.equal(alerts[0].body.level, 'warn');
  assert.match(alerts[0].body.text, /Много неудачных входов/);
  assert.ok(!alerts[0].body.text.includes('wrong-password'), 'a password is never sent');
});
