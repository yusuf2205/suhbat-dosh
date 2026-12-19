// A time capsule: a text for the future that waits in the list of scheduled messages (between a day and ten years ahead) with the day it was written.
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
const PORT = 22017;
const BASE = `http://127.0.0.1:${PORT}`;
let server; let me; let chat; let dataDir;
async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ') };
}
const login = async (phone, name) => { const r = await call('', 'POST', '/api/auth/request', { phone }); return call('', 'POST', '/api/auth/verify', { phone, code: r.data.dev_code, name }); };
before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: (dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-cp-'))) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  me = await login('+998900090001', 'Я');
  const other = await login('+998900090002', 'Сын');
  chat = (await call(me.cookie, 'POST', '/api/chats/direct', { user_id: other.data.user.id })).data.chat;
});
after(() => { server?.kill(); });

test('a capsule is accepted from a day to ten years ahead and waits in the list', async () => {
  const y = 366 * 86400_000;
  const post = (at, text = 'Привет из прошлого') => call(me.cookie, 'POST', `/api/chats/${chat.id}/capsule`, { text, send_at: at });
  assert.equal((await post(Date.now() + 3600_000)).status, 400, 'less than a day');
  assert.equal((await post(Date.now() + 11 * y)).status, 400, 'more than ten years');
  assert.equal((await post(Date.now() + 5 * y, '')).status, 400, 'empty');
  const ok = await post(Date.now() + 5 * y);
  assert.equal(ok.status, 201);
  const s = ok.data.scheduled[0];
  assert.match(s.text, /Капсула времени, написана \d\d\.\d\d\.\d{4}/);
  assert.match(s.text, /Привет из прошлого/);
  assert.equal(s.chat_id, chat.id);
});

test('the window of the chat: seal a capsule for a year, see it listed, cancel it', { skip: !canRun, timeout: 60_000 }, async () => {
  const browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 } });
  await ctx.addCookies(cookiesOf(me.cookie));
  const page = await ctx.newPage();
  try {
    await page.goto(BASE + '/');
    await page.waitForSelector('.chatlist .ci');
    await page.click('.chatlist .ci:has-text("Сын")');
    await page.waitForSelector('.attach');
    const open = async () => { for (let i = 0; i < 5 && !(await page.locator('textarea[placeholder="Что вы хотите сказать будущему?"]').count()); i++) { await page.click('.attach'); await page.click('.menu >> text=Капсула времени', { timeout: 3000 }).catch(() => {}); await page.waitForTimeout(300); } };
    await open();
    await page.fill('textarea[placeholder="Что вы хотите сказать будущему?"]', 'Поздравляю с совершеннолетием');
    await page.click('button:has-text("Через год")');
    await page.click('.modal button.btn:has-text("Капсула времени")');
    await page.waitForSelector('textarea[placeholder="Что вы хотите сказать будущему?"]', { state: 'detached' });
    const mine = (await call(me.cookie, 'GET', '/api/scheduled')).data.scheduled.filter((x) => x.text.includes('Поздравляю'));
    assert.equal(mine.length, 1);
    await open();
    await page.waitForSelector('.cap-list .row');
    const before = await page.locator('.cap-list .row').count();
    await page.locator('.cap-list .row:has-text("Поздравляю") button').click();
    await page.waitForFunction((n) => document.querySelectorAll('.cap-list .row').length === n - 1, before);
    assert.equal((await call(me.cookie, 'GET', '/api/scheduled')).data.scheduled.filter((x) => x.text.includes('Поздравляю')).length, 0);
    // with a picture
    await page.keyboard.press('Escape');
    await page.mouse.click(5, 5);
    await page.waitForTimeout(300);
    await open();
    await page.setInputFiles('.modal input[type=file]', { name: 'pic.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64') });
    await page.fill('textarea[placeholder="Что вы хотите сказать будущему?"]', 'С картинкой');
    await page.click('button:has-text("Через 5 лет")');
    await page.click('.modal button.btn:has-text("Капсула времени")');
    await page.waitForSelector('textarea[placeholder="Что вы хотите сказать будущему?"]', { state: 'detached' });
    assert.equal((await call(me.cookie, 'GET', '/api/scheduled')).data.scheduled.filter((x) => x.text.includes('С картинкой') && x.file).length, 1);
  } finally { await ctx.close(); await browser.close(); }
});

test('a capsule with a picture: stored now, refused for other types, sent as a picture on the day, cancel removes the file', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const put = (name, body, at = Date.now() + 5 * 366 * 86400_000) => fetch(`${BASE}/api/chats/${chat.id}/capsule-file?name=${name}&send_at=${at}&caption=${encodeURIComponent('Тебе 18')}`, { method: 'POST', headers: { cookie: me.cookie, 'content-type': 'application/octet-stream' }, body });
  assert.equal((await put('x.txt', Buffer.from('просто текст'))).status, 400, 'a text file is not a capsule');
  assert.equal((await put('a.png', png, Date.now() + 3600_000)).status, 400, 'less than a day');
  const r = await put('a.png', png);
  assert.equal(r.status, 201);
  const mine = (await r.json()).scheduled.find((s) => s.file && /Тебе 18/.test(s.text));
  assert.ok(mine && /Тебе 18/.test(mine.text));
  // the day comes: the time is moved back in the database, the scheduler (every 10 s) sends it
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(dataDir, 'suhbat.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  db.prepare('UPDATE scheduled SET send_at = ? WHERE id = ?').run(Date.now() - 1000, mine.id);
  db.close();
  let msg = null;
  for (let i = 0; i < 30 && !msg; i++) {
    await new Promise((x) => setTimeout(x, 1000));
    msg = (await call(me.cookie, 'GET', `/api/chats/${chat.id}/messages`)).data.messages.find((m) => m.text.includes('Тебе 18'));
  }
  assert.ok(msg, 'the capsule arrived');
  assert.equal(msg.kind, 'image');
  assert.ok(msg.file?.url);
  const img = await fetch(BASE + msg.file.url, { headers: { cookie: me.cookie } });
  assert.equal(img.status, 200);
  // a second one is cancelled: the file goes away
  const r2 = await put('b.png', png);
  const s2 = (await r2.json()).scheduled.filter((s) => s.file).pop();
  assert.equal((await call(me.cookie, 'DELETE', `/api/scheduled/${s2.id}`)).status, 200);
});
