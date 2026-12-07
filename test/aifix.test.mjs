// Better translation and speech-to-text: the glossary is applied after the model, corrections are kept only with consent, the administrator sees frequent fixes and can export them.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21980; const BASE = `http://127.0.0.1:${PORT}`;
let server; let stub; let stubPort;

before(async () => {
  stub = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/health' || req.url === '/languages') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('[]'); }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url.startsWith('/translate')) return res.end(JSON.stringify({ translatedText: 'Привет Мир и Ташкент', detectedLanguage: { language: 'uz' } }));
      return res.end(JSON.stringify({ language: 'uz', text: 'salom dunyo bugun', model: 'stub', words: [{ w: 'salom', p: 0.9 }, { w: 'dunyo', p: 0.4 }, { w: 'bugun', p: 0.9 }] }));
    });
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  stubPort = stub.address().port;
  const env = {
    ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300',
    DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-ai-')), SUPERADMIN_PHONES: '+998900100001',
    WHISPER_URL: `http://127.0.0.1:${stubPort}`, TRANSLATE_URL: `http://127.0.0.1:${stubPort}`,
  };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('no start');
});
after(() => { server?.kill(); stub?.close(); });

async function call(cookie, method, url, body, raw) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = raw ? await r.text() : null;
  const cookies = (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
  return { status: r.status, data: raw ? text : await r.json().catch(() => ({})), cookie: cookies };
}
async function login(phone, name) {
  const a = await call('', 'POST', '/api/auth/request', { phone });
  return call('', 'POST', '/api/auth/verify', { phone, code: a.data.dev_code, name });
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('the glossary fixes translation and transcript after the model; only administrators manage it', async () => {
  const admin = await login('+998900100001', 'Хозяин');
  const user = await login('+998900100002', 'Гость');
  assert.equal((await call(user.cookie, 'GET', '/api/ai/admin/glossary')).status, 403);
  assert.equal((await call(user.cookie, 'POST', '/api/ai/admin/glossary', { kind: 'translate', lang: 'ru', from: 'Мир', to: 'мир' })).status, 403);
  assert.equal((await call(admin.cookie, 'POST', '/api/ai/admin/glossary', { kind: 'translate', lang: 'ru', from: 'Мир', to: 'мира' })).status, 201);
  assert.equal((await call(admin.cookie, 'POST', '/api/ai/admin/glossary', { kind: 'translate', lang: '', from: 'ташкент', to: 'Ташкента' })).status, 201);
  await wait(50);
  const tr = await call(user.cookie, 'POST', '/api/translate', { text: 'salom dunyo', target: 'ru' });
  // whole words, any case: "Мир" -> "Мира" (the capital stays), the second one by its own rule; "Привет" is not touched
  assert.match(tr.data.text, /Привет Мира и Ташкента/);
  assert.equal((await call(user.cookie, 'POST', '/api/ai/admin/glossary', { kind: 'translate', from: 'a', to: 'a' })).status, 403);
  const list = await call(admin.cookie, 'GET', '/api/ai/admin/glossary');
  assert.equal(list.data.items.length, 2);
  assert.equal((await call(admin.cookie, 'DELETE', `/api/ai/admin/glossary/${list.data.items[0].id}`)).status, 200);
});

test('corrections are kept only with consent, taking consent back removes them, the administrator sees frequent word fixes and can export', async () => {
  const admin = await login('+998900100001', 'Хозяин');
  const user = await login('+998900100003', 'Вика');
  assert.equal((await call(user.cookie, 'GET', '/api/ai/consent')).data.on, false);
  const none = await call(user.cookie, 'POST', '/api/ai/correct', { kind: 'translate', source: 'salom dunyo', model_text: 'привет мир', text: 'здравствуй мир', lang: 'ru' });
  assert.equal(none.data.kept, false);
  assert.equal((await call(user.cookie, 'POST', '/api/ai/consent', { on: true })).data.on, true);
  for (let i = 0; i < 3; i++) await call(user.cookie, 'POST', '/api/ai/correct', { kind: 'translate', source: `salom ${i}`, model_text: 'привет мир', text: 'здравствуй мир', lang: 'ru' });
  const s = await call(admin.cookie, 'GET', '/api/ai/admin/suggest?kind=translate');
  assert.equal(s.data.total, 3);
  assert.deepEqual(s.data.items[0], { lang: 'ru', from: 'привет', to: 'здравствуй', n: 3 });
  const ex = await call(admin.cookie, 'GET', '/api/ai/admin/export.jsonl?kind=translate', undefined, true);
  assert.equal(ex.data.trim().split('\n').length, 3);
  assert.equal(JSON.parse(ex.data.split('\n')[0]).fixed_text, 'здравствуй мир');
  // taking the consent back removes what was kept
  await call(user.cookie, 'POST', '/api/ai/consent', { on: false });
  assert.equal((await call(admin.cookie, 'GET', '/api/ai/admin/suggest?kind=translate')).data.total, 0);
});

test('a voice message text can be corrected by a member of the chat; a stranger cannot', async () => {
  const a = await login('+998900100004', 'Аня');
  const b = await login('+998900100005', 'Боб');
  const c = await login('+998900100006', 'Чужой');
  const idB = (await call(b.cookie, 'GET', '/api/me')).data.user.id;
  const chat = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: idB })).data.chat;
  const ogg = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(300, 1)]);
  const up = await fetch(`${BASE}/api/chats/${chat.id}/files?name=voice.ogg&voice=1&duration=3&client_id=voice-ai-00001`, { method: 'POST', headers: { cookie: a.cookie }, body: ogg });
  const msg = (await up.json()).message;
  await call(b.cookie, 'POST', `/api/messages/${msg.id}/transcribe`, { lang: 'uz' });
  let tr = null;
  for (let i = 0; i < 50 && tr?.status !== 'done'; i++) { await wait(100); tr = (await call(a.cookie, 'GET', `/api/chats/${chat.id}/messages`)).data.messages.find((m) => m.id === msg.id).transcript; }
  assert.equal(tr.status, 'done');
  assert.equal((await call(c.cookie, 'POST', '/api/ai/correct', { kind: 'transcribe', message_id: msg.id, text: 'x' })).status, 404);
  const fix = await call(b.cookie, 'POST', '/api/ai/correct', { kind: 'transcribe', message_id: msg.id, text: 'salom dunyo, bugun yaxshi' });
  assert.equal(fix.status, 200);
  const after = (await call(a.cookie, 'GET', `/api/chats/${chat.id}/messages`)).data.messages.find((m) => m.id === msg.id).transcript;
  assert.equal(after.text, 'salom dunyo, bugun yaxshi');
  assert.deepEqual(after.words, []);
});
