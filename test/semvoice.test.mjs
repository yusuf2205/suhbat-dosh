// Search by meaning also covers voice messages: once the transcript is ready it is embedded, and the voice message is found by what was said in it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22020; const EPORT = 22021;
const BASE = `http://127.0.0.1:${PORT}`;
let server; let fake; let me; let chat; let dataDir; let voiceId;
const WORDS = ['машина', 'документы', 'встреча', 'цена'];
const vec = (text) => WORDS.map((w) => (String(text).toLowerCase().includes(w) ? 1 : 0)).concat([0.01]);   // a toy "model": one axis per topic
async function call(cookie, method, url, body, raw) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body && !raw ? { 'content-type': 'application/json' } : {}) }, body: raw ? body : body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ') };
}
const login = async (phone, name) => { const r = await call('', 'POST', '/api/auth/request', { phone }); return call('', 'POST', '/api/auth/verify', { phone, code: r.data.dev_code, name }); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  fake = http.createServer((req, res) => {
    if (req.url === '/health') { res.end('ok'); return; }
    let b = ''; req.on('data', (d) => { b += d; });
    req.on('end', () => { const { texts } = JSON.parse(b || '{}'); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ vectors: (texts || []).map(vec) })); });
  }).listen(EPORT, '127.0.0.1');
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', EMBED_URL: `http://127.0.0.1:${EPORT}`, EMBED_TICK_MS: '300', EMBED_MAX_LOAD: '50', DATA_DIR: (dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-sv-'))) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await sleep(100); }
  me = await login('+998900110001', 'Я');
  const other = await login('+998900110002', 'Друг');
  chat = (await call(me.cookie, 'POST', '/api/chats/direct', { user_id: other.data.user.id })).data.chat;
});
after(() => { server?.kill(); fake?.close(); });

test('a voice message is found by meaning after its transcript is ready, not before', async () => {
  const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(2000, 3)]);
  const up = await call(me.cookie, 'POST', `/api/chats/${chat.id}/files?name=v.webm&voice=1&duration=5`, webm, true);
  assert.equal(up.status, 201);
  voiceId = up.data.message.id;
  await call(me.cookie, 'POST', `/api/chats/${chat.id}/messages`, { text: 'Привет, как дела у тебя сегодня?', client_id: 'cid-semvoice-1' });
  await sleep(1500);
  const q1 = await call(me.cookie, 'GET', '/api/search/semantic?q=' + encodeURIComponent('где документы на машину'));
  assert.equal(q1.status, 200);
  assert.ok(!q1.data.results.some((x) => x.message.id === voiceId), 'no transcript yet: nothing to find');
  const db = new DatabaseSync(path.join(dataDir, 'suhbat.db'));
  for (const fn of ['nrm', 'lc']) db.function(fn, (x) => String(x ?? '').toLowerCase());   // the functions the search triggers call
  db.prepare("INSERT INTO transcripts (message_id, status, requested_by, created_at, updated_at, text) VALUES (?, 'done', ?, ?, ?, ?)").run(voiceId, me.data.user.id, Date.now(), Date.now(), 'Не забудь взять документы на машину и права');
  db.close();
  let hit = null;
  for (let i = 0; i < 30 && !hit; i++) {
    await sleep(500);
    const r = await call(me.cookie, 'GET', '/api/search/semantic?q=' + encodeURIComponent('где документы на машину'));
    hit = r.data.results?.find((x) => x.message.id === voiceId && x.score > 0.9);
  }
  assert.ok(hit, 'the voice message is found by what was said in it');
  assert.equal(hit.message.kind, 'voice');
});
