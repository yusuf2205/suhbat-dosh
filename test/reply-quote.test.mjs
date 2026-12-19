// An answer to a part of a message: the fragment is kept only if it really is a part of the text; the page lets the person choose it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22008;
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

let server; let browser; let a; let b; let chat; let source;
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
  source = (await call(a.cookie, 'POST', `/api/chats/${chat.id}/messages`, { text: 'Встретимся в пятницу в 15:00 у входа, возьми документы и ключи' })).data.message;
  if (canRun) browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
});
after(async () => { await browser?.close(); server?.kill(); });

test('the quoted part is kept only when it really is a part of the text that is answered', async () => {
  const ok = await call(b.cookie, 'POST', `/api/chats/${chat.id}/messages`, { text: 'Хорошо', reply_to: source.id, reply_quote: 'в пятницу в 15:00' });
  assert.equal(ok.data.message.reply_to.id, source.id);
  assert.equal(ok.data.message.reply_to.quote, 'в пятницу в 15:00');
  const spaced = await call(b.cookie, 'POST', `/api/chats/${chat.id}/messages`, { text: 'ок', reply_to: source.id, reply_quote: '  возьми   документы ' });
  assert.equal(spaced.data.message.reply_to.quote, 'возьми документы', 'spaces are tidied');
  const fake = await call(b.cookie, 'POST', `/api/chats/${chat.id}/messages`, { text: 'нет', reply_to: source.id, reply_quote: 'я согласен заплатить тысячу' });
  assert.equal(fake.data.message.reply_to.id, source.id, 'it is still an answer');
  assert.equal(fake.data.message.reply_to.quote, undefined, 'but words that were not there are not kept');
  const noReply = await call(b.cookie, 'POST', `/api/chats/${chat.id}/messages`, { text: 'без ответа', reply_quote: 'пятницу' });
  assert.equal(noReply.data.message.reply_to, null);
  // the other side sees the same
  const seen = (await call(a.cookie, 'GET', `/api/chats/${chat.id}/messages`)).data.messages.find((m) => m.id === ok.data.message.id);
  assert.equal(seen.reply_to.quote, 'в пятницу в 15:00');
});

test('the page: choose a part of a message and answer it', { skip: !canRun, timeout: 90_000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 } });
  await ctx.addCookies(cookiesOf(b.cookie));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  try {
    await page.goto(BASE + '/');
    await page.waitForSelector('.chatlist .ci');
    await page.click('.chatlist .ci:has-text("Автор")');
    await page.waitForSelector('.msg.in');
    await page.locator('.msg.in').filter({ hasText: 'Встретимся' }).first().click({ button: 'right' });
    await page.click('text=Ответить на часть…');
    await page.waitForSelector('.quote-pick');
    await page.evaluate(() => {
      const node = document.querySelector('.quote-pick').firstChild;
      const text = node.textContent;
      const from = text.indexOf('у входа');
      const r = document.createRange(); r.setStart(node, from); r.setEnd(node, from + 'у входа'.length);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      [...document.querySelectorAll('.modal .btn')].find((x) => /Ответить на выделенное/.test(x.textContent)).click();   // in one step: nothing can move the selection in between
    });
    await page.waitForFunction(() => /у входа/.test(document.querySelector('.ctx')?.textContent || ''));
    await page.fill('textarea', 'Буду');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => [...document.querySelectorAll('.quote .quote-part')].some((e) => e.textContent === 'у входа'));
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
