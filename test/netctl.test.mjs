// The NAS network panel is passed through the site, with its own page rules.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21971;
const BASE = `http://127.0.0.1:${PORT}`;
let server; let upstream; const seen = [];
before(async () => {
  upstream = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c));
    req.on('end', () => { seen.push({ url: req.url, init: req.headers['x-init-data'], body: b }); res.writeHead(req.url.startsWith('/api') ? 401 : 200, { 'content-type': 'text/html' }); res.end('<p>panel</p>'); });
  }).listen(21972, '127.0.0.1');
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-net-')), NETBOT_URL: 'http://127.0.0.1:21972' };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('no start');
});
after(() => { server?.kill(); upstream?.close(); });

test('the panel page opens inside Telegram, and the signed data goes to the panel unchanged', async () => {
  const redirect = await fetch(`${BASE}/netctl`, { redirect: 'manual' });
  assert.equal(redirect.status, 301);
  const page = await fetch(`${BASE}/netctl/`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('x-frame-options'), null);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors https:\/\/web\.telegram\.org/);
  assert.match(page.headers.get('content-security-policy'), /script-src 'self' https:\/\/telegram\.org/);
  const api = await fetch(`${BASE}/netctl/api/cmd`, { method: 'POST', headers: { 'x-init-data': 'signed=1', 'content-type': 'application/json' }, body: '{"cmd":"measure"}' });
  assert.equal(api.status, 401, 'the panel decides, not the site');
  const last = seen.at(-1);
  assert.equal(last.url, '/api/cmd'); assert.equal(last.init, 'signed=1'); assert.equal(last.body, '{"cmd":"measure"}');
  // the rest of the site keeps its strict rules
  const home = await fetch(`${BASE}/`);
  assert.equal(home.headers.get('x-frame-options'), 'DENY');
});

test('when the panel is down the site answers 502 and stays up', async () => {
  upstream.close();
  const r = await fetch(`${BASE}/netctl/`);
  assert.equal(r.status, 502);
  assert.equal((await fetch(`${BASE}/healthz`)).status, 200);
});
