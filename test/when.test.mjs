// "завтра в 18:00", "в пятницу", "15 марта", "ertaga soat 15:30", "tomorrow at 6pm": the time a message talks about.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findWhen } from '../shared/when.js';

const base = new Date(2026, 11, 20, 12, 0);   // Sunday, 20 Dec 2026, 12:00
const at = (text) => { const r = findWhen(text, base); return r && [r.start.getFullYear(), r.start.getMonth() + 1, r.start.getDate(), r.start.getHours(), r.start.getMinutes()].join('-'); };

test('days named in words', () => {
  assert.equal(at('Встречаемся завтра в 18:00'), '2026-12-21-18-0');
  assert.equal(at('послезавтра в 9 утра'), '2026-12-22-9-0');
  assert.equal(at('сегодня в 20:30'), '2026-12-20-20-30');
  assert.equal(at('ertaga soat 15:30'), '2026-12-21-15-30');
  assert.equal(at('see you tomorrow at 6pm'), '2026-12-21-18-0');
});

test('a weekday is the next one; on the same weekday a time that has passed means next week', () => {
  assert.equal(at('в пятницу в 18:00'), '2026-12-25-18-0');
  assert.equal(at('в воскресенье в 10:00'), '2026-12-27-10-0');
  assert.equal(at('в воскресенье в 20:00'), '2026-12-20-20-0');
  assert.equal(at('juma kuni 19:00'), '2026-12-25-19-0');
});

test('dates in numbers and with a month name', () => {
  assert.equal(at('25.12 в 19:00'), '2026-12-25-19-0');
  assert.equal(at('1.03.2027'), '2027-3-1-9-0');
  assert.equal(at('день рождения 15 марта в 18:00'), '2027-3-15-18-0');
  assert.equal(at('30 декабря'), '2026-12-30-9-0');
});

test('a time alone and "in N hours"', () => {
  assert.equal(at('созвон в 11:30'), '2026-12-21-11-30');
  assert.equal(at('созвон в 15:00'), '2026-12-20-15-0');
  assert.equal(at('сдать отчёт до 5.01'), '2027-1-5-9-0');
  assert.equal(at('через 2 часа'), '2026-12-20-14-0');
  assert.equal(at('через 3 дня в 10:00'), '2026-12-23-10-0');
});

test('ordinary text and numbers that are not a time are left alone', () => {
  assert.equal(at('Привет, как дела?'), null);
  assert.equal(at('Купил 3 килограмма яблок за 15000 сум'), null);
  assert.equal(at('версия 2.5 вышла'), null);
  assert.equal(at('вчера было в 18:00'), null);
});

// ---- the menu of a message that names a time: one tap fills in the event form
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { before, after } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22015;
const BASE = `http://127.0.0.1:${PORT}`;
const home = os.homedir();
const browserPath = [process.env.UI_TEST_BROWSER, process.env.PLAYWRIGHT_CHROMIUM,
  ...['chromium-1243', 'chromium-1200', 'chromium-1181'].map((d) => path.join(home, 'AppData/Local/ms-playwright', d, 'chrome-win64/chrome.exe')),
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find((p) => p && fs.existsSync(p)) || null;
let chromium = null;
try { ({ chromium } = await import('playwright-core')); } catch { /* not installed */ }
const canRun = !!(browserPath && chromium);
let server; let browser; let me; let chat;
async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ') };
}
const cookiesOf = (str) => str.split('; ').filter(Boolean).map((p) => { const i = p.indexOf('='); return { name: p.slice(0, i), value: p.slice(i + 1), domain: '127.0.0.1', path: '/' }; });
const login = async (phone, name) => { const r = await call('', 'POST', '/api/auth/request', { phone }); return call('', 'POST', '/api/auth/verify', { phone, code: r.data.dev_code, name }); };
before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-wh-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  me = await login('+998900088001', 'Я');
  const other = await login('+998900088002', 'Друг');
  chat = (await call(me.cookie, 'POST', '/api/chats/direct', { user_id: other.data.user.id })).data.chat;
  await call(other.cookie, 'POST', `/api/chats/${chat.id}/messages`, { text: 'Встречаемся завтра в 18:30 у кафе' });
  await call(other.cookie, 'POST', `/api/chats/${chat.id}/messages`, { text: 'Привет, как дела' });
  if (canRun) browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
});
after(async () => { await browser?.close(); server?.kill(); });

test('"Create event" in the menu of a message that names a time fills in the form', { skip: !canRun, timeout: 60_000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 } });
  await ctx.addCookies(cookiesOf(me.cookie));
  const page = await ctx.newPage();
  try {
    await page.goto(BASE + '/');
    await page.waitForSelector('.chatlist .ci');
    await page.click('.chatlist .ci:has-text("Друг")');
    await page.waitForSelector('.msg .text');
    await page.locator('.msg:has-text("Привет, как дела") .more').first().click({ force: true });
    await page.waitForSelector('.menu');
    assert.equal(await page.locator('.menu >> text=Создать событие').count(), 0, 'no time in the text, no item');
    await page.mouse.click(5, 5);
    // under a heavy load the first tap can come before the bubble is ready: try again
    for (let i = 0; i < 6 && !(await page.locator('.menu >> text=Создать событие').count()); i++) {
      try {
        await page.mouse.click(5, 5);
        await page.locator('.msg:has-text("завтра в 18:30") .more').first().click({ force: true, timeout: 4000 });
        await page.waitForSelector('.menu', { timeout: 4000 });
        await page.waitForSelector('.menu >> text=Создать событие', { timeout: 1500 });
      } catch { /* once more */ }
    }
    await page.click('.menu >> text=Создать событие');
    await page.waitForSelector('input[type=datetime-local]');
    assert.match(await page.inputValue('input[type=datetime-local]'), /T18:30$/);
    assert.match(await page.inputValue('input[placeholder]:not([type])'), /Встречаемся завтра/);
  } finally { await ctx.close(); }
});
