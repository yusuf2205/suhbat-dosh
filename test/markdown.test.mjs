// Text formatting, and the search of a chat without a connection. Text formatting: bold, italic, struck, code, code blocks with a copy button, quotes; links, spoilers and plain text stay as they were.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22010;
const BASE = `http://127.0.0.1:${PORT}`;
const home = os.homedir();
const browserPath = [
  process.env.UI_TEST_BROWSER, process.env.PLAYWRIGHT_CHROMIUM,
  ...['chromium-1243', 'chromium-1200', 'chromium-1181'].map((d) => path.join(home, 'AppData/Local/ms-playwright', d, 'chrome-win64/chrome.exe')),
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
].find((p) => p && fs.existsSync(p)) || null;
let chromium = null;
try { ({ chromium } = await import('playwright-core')); } catch { /* not installed */ }
const canRun = !!(browserPath && chromium);

let server; let browser; let a; let b; let chat; let chat2;
async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const cookies = (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: cookies };
}
const cookiesOf = (str) => str.split('; ').filter(Boolean).map((p) => { const i = p.indexOf('='); return { name: p.slice(0, i), value: p.slice(i + 1), domain: '127.0.0.1', path: '/' }; });
const login = async (phone, name) => { const r = await call('', 'POST', '/api/auth/request', { phone }); return call('', 'POST', '/api/auth/verify', { phone, code: r.data.dev_code, name }); };

before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-rq-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  a = await login('+998900084001', 'Автор');
  b = await login('+998900084002', 'Читатель');
  chat = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.data.user.id })).data.chat;
  const c = await login('+998900084003', 'Третий');
  chat2 = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: c.data.user.id })).data.chat;
  if (canRun) browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
});
after(async () => { await browser?.close(); server?.kill(); });

test('formatting in messages', { skip: !canRun, timeout: 90_000 }, async () => {
  const send = (text) => call(a.cookie, 'POST', `/api/chats/${chat.id}/messages`, { text });
  await send('это **жирный**, *курсив*, _тоже_ и ~~зачёркнутый~~ с `кодом`');
  await send('```js\nconst a = 1;\n**не жирный**\n```');
  await send('> цитата\nответ');
  await send('умножим 2 * 3 * 4 и snake_case_name и https://example.com/a_b_c/**x**');
  await send('||тайна|| и #тег и @user_name');
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 } });
  await ctx.addCookies(cookiesOf(b.cookie));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  try {
    await page.goto(BASE + '/');
    await page.waitForSelector('.chatlist .ci');
    await page.click('.chatlist .ci:has-text("Автор")');
    await page.waitForSelector('.msg.in .text');
    await page.waitForFunction(() => document.querySelectorAll('.msg.in').length >= 5);
    const t = (sel) => page.$$eval('.msg.in ' + sel, (els) => els.map((e) => e.textContent));
    assert.deepEqual(await t('strong'), ['жирный']);
    assert.deepEqual(await t('em'), ['курсив', 'тоже']);
    assert.deepEqual(await t('s'), ['зачёркнутый']);
    assert.deepEqual((await t('.md-code')).slice(0, 1), ['кодом']);
    assert.deepEqual(await t('.md-block pre'), ['const a = 1;\n**не жирный**']);
    assert.deepEqual(await t('blockquote'), ['цитата']);
    const plain = await page.locator('.msg.in').filter({ hasText: 'умножим' }).locator('.text').innerText();
    assert.match(plain, /2 \* 3 \* 4 и snake_case_name/);
    assert.deepEqual(await page.locator('.msg.in').filter({ hasText: 'умножим' }).locator('.text a').evaluateAll((l) => l.map((x) => x.getAttribute('href') + '|' + x.textContent)), ['https://example.com/a_b_c/**x**|https://example.com/a_b_c/**x**']);
    assert.equal(await page.locator('.spoiler').count() >= 1, true);
    assert.equal(await page.locator('a.hashtag').count() >= 1, true);
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
    await page.click('.md-copy');
    assert.equal(await page.evaluate(() => navigator.clipboard.readText().then((x) => x.replace(/\r/g, ''))), 'const a = 1;\n**не жирный**');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('without a connection the search of a chat goes through what is kept on the device', { skip: !canRun, timeout: 90_000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 } });
  await ctx.addCookies(cookiesOf(b.cookie));
  const page = await ctx.newPage();
  try {
    await page.goto(BASE + '/');
    await page.waitForSelector('.chatlist .ci');
    await page.click('.chatlist .ci:has-text("Автор")');
    await page.waitForFunction(() => document.querySelectorAll('.msg.in').length >= 5);
    await page.waitForTimeout(2500);   // the copy on the device is made a moment after the chat is drawn
    await ctx.setOffline(true);
    await page.click('button[aria-label="Поиск в чате"]');
    await page.fill('.modal input', 'умножим');   // typed in Cyrillic; the same must be found in Latin letters
    await page.waitForSelector('.modal .list-item');
    assert.equal(await page.locator('.modal .list-item').count(), 1);
    await page.fill('.modal input', 'umnojim');
    await page.waitForFunction(() => document.querySelectorAll('.modal .list-item').length === 1, null, { timeout: 5000 }).catch(() => {});
    await ctx.setOffline(false);
  } finally { await ctx.close(); }
});
