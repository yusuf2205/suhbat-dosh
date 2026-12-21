// Search: a kind of documents, a person, a period, endings that differ, and the calendar of a chat.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const home = os.homedir();
const browserPath = [process.env.UI_TEST_BROWSER, process.env.PLAYWRIGHT_CHROMIUM,
  ...['chromium-1243', 'chromium-1200', 'chromium-1181'].map((d) => path.join(home, 'AppData/Local/ms-playwright', d, 'chrome-win64/chrome.exe')),
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find((p) => p && fs.existsSync(p)) || null;
let chromium = null;
try { ({ chromium } = await import('playwright-core')); } catch { /* not installed */ }
const canRun = !!(browserPath && chromium);
const cookiesOf = (str) => str.split('; ').filter(Boolean).map((p) => { const i = p.indexOf('='); return { name: p.slice(0, i), value: p.slice(i + 1), domain: '127.0.0.1', path: '/' }; });

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22029;
const BASE = `http://127.0.0.1:${PORT}`;
let server; let me; let chat; let dataDir;
async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ') };
}
const login = async (phone, name) => { const r = await call('', 'POST', '/api/auth/request', { phone }); return call('', 'POST', '/api/auth/verify', { phone, code: r.data.dev_code, name }); };
before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: (dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-srch-'))) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
});
after(() => { server?.kill(); });

test('search by a kind of documents, a person, a period and a different ending; the calendar of a chat finds a day', async () => {
  const a = await login('+998900093001', 'Анвар');
  const b = await login('+998900093002', 'Бобур');
  const ch = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.data.user.id })).data.chat;
  const up = async (who, name, type) => {
    const r = await fetch(`${BASE}/api/chats/${ch.id}/files?name=${name}`, { method: 'POST', headers: { cookie: who.cookie, 'content-type': type }, body: Buffer.from('data ' + name) });
    assert.equal(r.status, 201);
    return (await r.json()).message;
  };
  const pdfA = await up(a, 'report.pdf', 'application/pdf');
  const pdfB = await up(b, 'contract.PDF', 'application/pdf');
  const docA = await up(a, 'notes.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  await call(a.cookie, 'POST', `/api/chats/${ch.id}/messages`, { text: 'документы для отчёта' });
  const ids = (r) => (r.data.results || []).map((x) => x.message.id).sort();
  const g = (qs) => call(a.cookie, 'GET', `/api/search/global?${qs}`);
  assert.deepEqual(ids(await g('ext=pdf')), [pdfA.id, pdfB.id].sort(), 'all the PDFs, whatever the case of the ending');
  assert.deepEqual(ids(await g(`ext=pdf&from_user=${b.data.user.id}`)), [pdfB.id], 'the PDFs of one person');
  assert.deepEqual(ids(await g('ext=doc')), [docA.id], 'text documents');
  assert.deepEqual(ids(await g(`ext=pdf&until=${Date.now() - 86400_000}`)), [], 'a period in the past: nothing');
  assert.equal(ids(await g(`ext=pdf&since=${Date.now() - 86400_000}`)).length, 2, 'a period that holds today');
  const wrong = await g('q=' + encodeURIComponent('документами'));
  assert.equal(wrong.data.results.length, 1, 'a different ending is found');
  const inChat = await call(a.cookie, 'GET', `/api/search/messages?q=${encodeURIComponent('документами')}&chat_id=${ch.id}&from_user=${a.data.user.id}`);
  assert.equal(inChat.data.messages.length, 1);
  // the calendar
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const day = await call(a.cookie, 'GET', `/api/chats/${ch.id}/day?ts=${today.getTime()}`);
  assert.equal(day.data.id, pdfA.id, 'the first message of the day');
  assert.equal(day.data.same_day, true);
  const far = await call(a.cookie, 'GET', `/api/chats/${ch.id}/day?ts=${today.getTime() + 5 * 86400_000}`);
  assert.equal(far.data.same_day, false, 'a later day: the last one before it');
  assert.equal((await call(b.cookie, 'GET', `/api/chats/999999/day?ts=0`)).status >= 400, true);
});
