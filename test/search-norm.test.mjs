// The search in one alphabet: Sharif = Шариф = Ifhba (wrong layout), Uzbek Latin and Cyrillic, safe against the signs of the FTS5 syntax.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { swapLayout, normalizeForSearch, buildFtsQuery, highlightRanges } from '../shared/search-norm.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22002;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-sn-'));
let server;

test('swapLayout goes both ways', () => {
  assert.equal(swapLayout('Ifhba'), 'шариф');
  assert.equal(swapLayout('ыфдщь'), 'salom');
  assert.equal(swapLayout(swapLayout('hello')), 'hello');
});

test('normalizeForSearch brings Latin and Cyrillic Uzbek to one form', () => {
  const same = (...xs) => { const n = xs.map(normalizeForSearch); assert.ok(n.every((x) => x === n[0]), `${xs.join(' | ')} -> ${n.join(' | ')}`); };
  same('Sharif', 'Шариф', 'SHARIF');
  same("O'zbekiston", 'O‘zbekiston', 'Oʻzbekiston', 'Ўзбекистон', 'Uzbekiston');
  same('Qalam', 'Қалам', 'Kalam');
  same("a'lo", 'аъло', 'ало');
  assert.equal(normalizeForSearch('  a - b,,c  '), 'а б с'.replace('с', 'к'));
});

test('buildFtsQuery never produces a broken query', () => {
  assert.equal(buildFtsQuery('***'), '');
  assert.equal(buildFtsQuery(''), '');
  for (const s of ['"test"', 'a-b', 'foo:bar', '(x OR y)', 'NEAR(a b)', 'col:*']) {
    const f = buildFtsQuery(s);
    assert.ok(f === '' || /^\("[^"]+"( AND "[^"]+")*\)( OR \("[^"]+"( AND "[^"]+")*\))*$/.test(f), `${s} -> ${f}`);
  }
  assert.match(buildFtsQuery('Sharif'), /"шариф"/);
  assert.match(buildFtsQuery('Sharif'), /^\(.*\) OR \(.*\)$/);
});

test('highlightRanges marks the words of the original text', () => {
  const t = 'Привет Sharif и Шариф';
  assert.deepEqual(highlightRanges(t, 'Ifh').map((r) => t.slice(r.start, r.end)), ['Sharif', 'Шариф']);
  assert.deepEqual(highlightRanges(t, 'xyz'), []);
});

before(async () => {
  const env = {
    ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error',
    DATA_DIR: dataDir, OTP_REQUESTS_PER_IP: '500',
  };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});
after(() => server?.kill());

async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), headers: r.headers };
}
async function login(phone, name) {
  const a = await call('', 'POST', '/api/auth/request', { phone });
  const v = await call('', 'POST', '/api/auth/verify', { phone, code: a.data.dev_code, name });
  return { cookie: v.headers.get('set-cookie').split(';')[0], user: v.data.user };
}

test('the search finds one set of messages in any alphabet and layout, and names too', async () => {
  const a = await login('+998900000041', 'Admin');
  const b = await login('+998900000042', 'Шариф');
  const dm = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.user.id })).data.chat;
  for (const text of ['Привет Шариф, как дела?', 'Sharif keldi', "O'zbekiston zo'r", 'Ўзбекистон гўзал', 'salom dunyo', 'ничего общего']) {
    await call(a.cookie, 'POST', `/api/chats/${dm.id}/messages`, { text });
  }
  const find = async (q) => (await call(a.cookie, 'GET', `/api/search/messages?q=${encodeURIComponent(q)}`)).data.messages.map((m) => m.text).sort();
  const sh = ['Sharif keldi', 'Привет Шариф, как дела?'].sort();
  for (const q of ['Sharif', 'Шариф', 'Ifhba', 'SHARIF', 'Shar', 'Ifh', 'шар']) assert.deepEqual(await find(q), sh, q);
  const uz = ['Ўзбекистон гўзал', "O'zbekiston zo'r"].sort();
  for (const q of ["O'zbekiston", 'O‘zbekiston', 'Ўзбекистон', 'Uzbekiston']) assert.deepEqual(await find(q), uz, q);
  assert.deepEqual(await find('ыфдщь'), ['salom dunyo'], 'wrong layout of a Latin word');
  assert.deepEqual(await find('салом'), ['salom dunyo'], 'Cyrillic query, Latin text');
  assert.deepEqual(await find('xyzzy'), []);

  // signs of the FTS5 syntax must not break the query
  for (const q of ['"test"', 'a-b', 'foo:bar', '***', '(', 'sharif*', 'NEAR(', 'a OR']) {
    const r = await call(a.cookie, 'GET', `/api/search/messages?q=${encodeURIComponent(q)}`);
    assert.ok(r.status < 500, `${q}: ${r.status}`);
  }

  // an edit and a delete reach the index
  const m = (await call(a.cookie, 'POST', `/api/chats/${dm.id}/messages`, { text: 'Qalam kitob' })).data.message;
  assert.equal((await find('Қалам')).length, 1);
  await call(a.cookie, 'PATCH', `/api/messages/${m.id}`, { text: 'Daftar kitob' });
  assert.equal((await find('Қалам')).length, 0);
  assert.equal((await find('дафтар')).length, 1);
  await call(a.cookie, 'DELETE', `/api/messages/${m.id}`);
  assert.equal((await find('Daftar')).length, 0);

  // people are found by name in any alphabet
  const names = async (q) => (await call(a.cookie, 'GET', `/api/users/search?q=${encodeURIComponent(q)}`)).data.users.map((u) => u.name);
  for (const q of ['Sharif', 'Шариф', 'Ifhba']) assert.deepEqual(await names(q), ['Шариф'], q);
});
