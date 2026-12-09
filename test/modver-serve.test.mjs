// What the server hands out: a page whose scripts carry the version of each script, scripts whose imports carry the version of what they import, and the right caching for both.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21989;
const BASE = `http://127.0.0.1:${PORT}`;
let server;
before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-mv-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('no start');
});
after(() => server?.kill());

test('scripts have their own versions, imports follow them, and a matching address is kept for a year', async () => {
  const page = await (await fetch(`${BASE}/`)).text();
  const entry = /<script type="module" src="(\/js\/main\.js\?v=([a-f0-9]+))"/.exec(page);
  assert.ok(entry, 'the entry script is in the page');
  const shell = await (await fetch(`${BASE}/shell.json`)).json();
  assert.ok(shell.includes(entry[1]), 'the list of the service worker names the same address');
  const res = await fetch(BASE + entry[1]);
  assert.match(res.headers.get('cache-control'), /immutable/);
  const text = await res.text();
  // every import of ours in it points at the address that the list gives for that file
  const imports = [...text.matchAll(/from\s*['"](\.\/[\w.-]+\.js\?v=[a-f0-9]+)['"]/g)].map((m) => m[1]);
  assert.ok(imports.length > 10);
  for (const i of imports.slice(0, 40)) assert.ok(shell.includes(`/js/${i.slice(2)}`), `${i} is in the list`);
  // an old address still answers, but is not kept
  const stale = await fetch(`${BASE}/js/main.js?v=000000000000`);
  assert.equal(stale.status, 200);
  assert.match(stale.headers.get('cache-control'), /no-cache/);
  // the same text twice: nothing in a module that depends on the build, except the one that carries it
  const again = await (await fetch(BASE + entry[1])).text();
  assert.equal(again, text);
});

test('the same module is the same bytes whatever the build: only the module that names the build carries it', async () => {
  const list = await (await fetch(`${BASE}/shell.json`)).json();
  const chat = list.find((u) => u.startsWith('/js/chat.js'));
  const body = await (await fetch(BASE + chat)).text();
  assert.doesNotMatch(body, /__BUILD__/);
  const upd = await (await fetch(BASE + list.find((u) => u.startsWith('/js/updates.js')))).text();
  assert.match(upd, /\/\^\[a-f0-9\]\{12\}\$\/\.exec\('[a-f0-9]{12}'\)/, 'the update check knows its build');
});
