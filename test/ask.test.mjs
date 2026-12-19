// "Ask": a question in plain words → passages of the person's own chats only, with the way each was found; the window opens the original.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contentWords } from '../server/src/ask.js';

const home = os.homedir();
const browserPath = [process.env.UI_TEST_BROWSER, process.env.PLAYWRIGHT_CHROMIUM,
  ...['chromium-1243', 'chromium-1200', 'chromium-1181'].map((d) => path.join(home, 'AppData/Local/ms-playwright', d, 'chrome-win64/chrome.exe')),
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find((p) => p && fs.existsSync(p)) || null;
let chromium = null;
try { ({ chromium } = await import('playwright-core')); } catch { /* not installed */ }
const canRun = !!(browserPath && chromium);
const cookiesOf = (str) => str.split('; ').filter(Boolean).map((p) => { const i = p.indexOf('='); return { name: p.slice(0, i), value: p.slice(i + 1), domain: '127.0.0.1', path: '/' }; });

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22018;
const BASE = `http://127.0.0.1:${PORT}`;
let server; let me; let other; let stranger; let chat;
async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ') };
}
const login = async (phone, name) => { const r = await call('', 'POST', '/api/auth/request', { phone }); return call('', 'POST', '/api/auth/verify', { phone, code: r.data.dev_code, name }); };
before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', EMBED_URL: '', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-ask-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  me = await login('+998900100001', 'Я');
  other = await login('+998900100002', 'Друг');
  stranger = await login('+998900100003', 'Чужой');
  chat = (await call(me.cookie, 'POST', '/api/chats/direct', { user_id: other.data.user.id })).data.chat;
  const secret = (await call(other.cookie, 'POST', '/api/chats/direct', { user_id: stranger.data.user.id })).data.chat;
  const say = (cookie, id, text) => call(cookie, 'POST', `/api/chats/${id}/messages`, { text, client_id: `c${Math.random().toString(16).slice(2)}aaaa` });
  await say(me.cookie, chat.id, 'Договорились встретиться в пятницу у фонтана в шесть вечера');
  await say(other.cookie, chat.id, 'Не забудь взять документы на машину');
  await say(me.cookie, chat.id, 'Ок, фонтан так фонтан');
  await say(other.cookie, secret.id, 'Секретная встреча у фонтана в субботу, никому не говори');
});
after(() => { server?.kill(); });

test('the words of a question: the empty ones are dropped, the rest are kept', () => {
  assert.deepEqual(contentWords('Когда мы договорились о встрече у фонтана?'), ['договорились', 'встрече', 'фонтана']);
  assert.deepEqual(contentWords('what is the price'), ['price']);
  assert.deepEqual(contentWords('да нет'), []);
});

test('the sources are the passages of my chats that hold the words, each with the way it was found', async () => {
  const r = await call(me.cookie, 'GET', '/api/ask?q=' + encodeURIComponent('где встретиться у фонтана'));
  assert.equal(r.status, 200);
  assert.equal(r.data.semantic, false, 'no model of meaning in this test');
  const texts = r.data.sources.map((s) => s.message.text);
  assert.ok(texts.some((x) => x.includes('в пятницу у фонтана')), 'the agreement is found');
  assert.ok(r.data.sources.every((s) => s.via.includes('words')));
  assert.ok(r.data.sources.every((s) => s.chat_title === 'Друг'), 'the title of a direct chat is the other person');
});

test('what is written in the chats of other people is never shown', async () => {
  const r = await call(me.cookie, 'GET', '/api/ask?q=' + encodeURIComponent('секретная встреча в субботу'));
  assert.equal(r.status, 200);
  assert.equal(r.data.sources.length, 0);
  const s = await call(stranger.cookie, 'GET', '/api/ask?q=' + encodeURIComponent('секретная встреча в субботу'));
  assert.equal(s.data.sources.length, 1, 'the one who is in that chat does see it');
});

test('a too short question and a question without a session are refused', async () => {
  assert.equal((await call(me.cookie, 'GET', '/api/ask?q=ab')).status, 400);
  assert.equal((await call('', 'GET', '/api/ask?q=фонтан')).status, 401);
});

test('the window: type a question, see the passage, the number and the way it was found', { skip: !canRun, timeout: 60_000 }, async () => {
  const browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 } });
  await ctx.addCookies(cookiesOf(me.cookie));
  const page = await ctx.newPage();
  try {
    await page.goto(BASE + '/');
    await page.waitForSelector('.chatlist .ci');
    await page.evaluate(async () => { (await import('/js/ask.js')).openAsk(); });
    await page.fill('.modal input[type=search]', 'где встретиться у фонтана');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.modal .gs-results .ci');
    const first = await page.locator('.modal .gs-results .ci').first().innerText();
    assert.match(first, /\[1\]/);
    assert.match(first, /фонтан/);
    assert.match(await page.locator('.modal').innerText(), /по словам/);
    await page.locator('.modal .gs-results .ci').first().click();
    await page.waitForSelector('.modal', { state: 'detached' });
  } finally { await browser.close(); }
});
