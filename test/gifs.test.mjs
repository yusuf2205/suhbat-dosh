// GIFs: a search through the (here: pretend) outside library, previews and the chosen GIF through our own server, a personal collection.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21990; const MOCK = 21989;
const BASE = `http://127.0.0.1:${PORT}`;
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(40, 1)]);

async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const cookies = (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
  return { status: r.status, type: r.headers.get('content-type'), data: await r.json().catch(() => ({})), cookie: cookies, headers: r.headers };
}
async function login(phone, name) {
  const a = await call('', 'POST', '/api/auth/request', { phone });
  return call('', 'POST', '/api/auth/verify', { phone, code: a.data.dev_code, name });
}
const start = (extra, port, dir) => {
  const env = { ...process.env, PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: dir, ...extra };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  return spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
};
const waitUp = async (port) => { for (let i = 0; i < 300; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) return; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); } };

let server; let mock; let a; let b; let chat;
before(async () => {
  mock = http.createServer((req, res) => {
    if (req.url.startsWith('/v1/gifs/search') || req.url.startsWith('/v1/gifs/trending')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'x1', title: 'cat', images: { fixed_height_small: { url: `http://127.0.0.1:${MOCK}/p.gif`, width: '100', height: '80' }, downsized: { url: `http://127.0.0.1:${MOCK}/f.gif` } } }] }));
    } else { res.setHeader('content-type', 'image/gif'); res.end(GIF); }
  }).listen(MOCK, '127.0.0.1');
  server = start({ GIPHY_API_KEY: 'k', GIF_API_BASE: `http://127.0.0.1:${MOCK}` }, PORT, fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-gif-')));
  await waitUp(PORT);
  a = await login('+998900098001', 'Аня'); b = await login('+998900098002', 'Боб');
  const idB = (await call(b.cookie, 'GET', '/api/me')).data.user.id;
  chat = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: idB })).data.chat;
});
after(() => { server?.kill(); mock?.close(); });

test('search, preview through the server, send, keep, send the kept one', async () => {
  const s = await call(a.cookie, 'GET', '/api/gifs/search?q=cat');
  assert.equal(s.data.configured, true);
  assert.equal(s.data.items.length, 1);
  const id = s.data.items[0].id;
  assert.ok(!JSON.stringify(s.data).includes('127.0.0.1'), 'the library address never reaches the client');
  const pv = await fetch(`${BASE}/api/gifs/preview/${id}`, { headers: { cookie: a.cookie } });
  assert.equal(pv.status, 200);
  assert.equal(pv.headers.get('content-type'), 'image/gif');
  const sent = await call(a.cookie, 'POST', `/api/chats/${chat.id}/gifs`, { remote_id: id, client_id: crypto.randomUUID() });
  assert.equal(sent.status, 201);
  assert.equal(sent.data.message.file.mime, 'image/gif');
  // the other person keeps it from the message
  const kept = await call(b.cookie, 'POST', '/api/gifs', { message_id: sent.data.message.id });
  assert.equal(kept.status, 201);
  const mine = await call(b.cookie, 'GET', '/api/gifs');
  assert.equal(mine.data.saved.length, 1);
  assert.equal(mine.data.search, true);
  const again = await call(b.cookie, 'POST', '/api/gifs', { message_id: sent.data.message.id });
  assert.equal(again.status, 201);
  assert.equal((await call(b.cookie, 'GET', '/api/gifs')).data.saved.length, 1, 'the same GIF is not kept twice');
  const back = await call(b.cookie, 'POST', `/api/chats/${chat.id}/gifs`, { saved_id: mine.data.saved[0].id, client_id: crypto.randomUUID() });
  assert.equal(back.status, 201);
  // somebody else cannot send or keep with a foreign saved id
  assert.equal((await call(a.cookie, 'POST', `/api/chats/${chat.id}/gifs`, { saved_id: mine.data.saved[0].id, client_id: crypto.randomUUID() })).status, 404);
  assert.equal((await call(b.cookie, 'DELETE', `/api/gifs/${mine.data.saved[0].id}`)).status, 200);
  assert.equal((await call(b.cookie, 'GET', '/api/gifs')).data.saved.length, 0);
});

test('an id that was never offered is refused; a text message cannot be kept as a GIF', async () => {
  assert.equal((await call(a.cookie, 'POST', `/api/chats/${chat.id}/gifs`, { remote_id: 'nope', client_id: crypto.randomUUID() })).status, 404);
  const m = await call(a.cookie, 'POST', `/api/chats/${chat.id}/messages`, { text: 'hi', client_id: crypto.randomUUID() });
  assert.equal((await call(a.cookie, 'POST', '/api/gifs', { message_id: m.data.message.id })).status, 415);
});

test('without a key the search says so and the collection still works', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-gif2-'));
  const s2 = start({ GIPHY_API_KEY: '', TENOR_API_KEY: '' }, 21988, dir);
  try {
    await waitUp(21988);
    const r = await fetch('http://127.0.0.1:21988/api/auth/request', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: '+998900098003' }) });
    const code = (await r.json()).dev_code;
    const v = await fetch('http://127.0.0.1:21988/api/auth/verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: '+998900098003', code, name: 'Вика' }) });
    const cookie = (v.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
    const s = await (await fetch('http://127.0.0.1:21988/api/gifs/search?q=cat', { headers: { cookie } })).json();
    assert.equal(s.configured, false);
    assert.equal((await (await fetch('http://127.0.0.1:21988/api/gifs', { headers: { cookie } })).json()).search, false);
  } finally { s2.kill(); }
});
