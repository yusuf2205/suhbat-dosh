// The calendar of a chat search: a chosen day opens the conversation at its first message; the repeat of a scheduled message is chosen in the time dialog.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22030;
const BASE = `http://127.0.0.1:${PORT}`;
let server; let a; let b; let chat;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ') };
}
const login = async (phone, name) => { const r = await call('', 'POST', '/api/auth/request', { phone }); return call('', 'POST', '/api/auth/verify', { phone, code: r.data.dev_code, name }); };
const say = (who, id, text) => call(who.cookie, 'POST', `/api/chats/${id}/messages`, { text, client_id: crypto.randomUUID() });

const home = os.homedir();
const browserPath = [process.env.UI_TEST_BROWSER, process.env.PLAYWRIGHT_CHROMIUM,
  ...['chromium-1255', 'chromium-1243', 'chromium-1200', 'chromium-1181'].map((d) => path.join(home, 'AppData/Local/ms-playwright', d, 'chrome-win64/chrome.exe')),
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find((p) => p && fs.existsSync(p)) || null;
let chromium = null;
try { ({ chromium } = await import('playwright-core')); } catch { /* not installed */ }
const cookiesOf = (str) => str.split('; ').filter(Boolean).map((p) => { const i = p.indexOf('='); return { name: p.slice(0, i), value: p.slice(i + 1), domain: '127.0.0.1', path: '/' }; });

before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-ob-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await sleep(100); }
  a = await login('+998900330001', 'Anvar'); b = await login('+998900330002', 'Bobur');
  chat = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.data.user.id })).data.chat;
  for (let i = 0; i < 140; i++) await say(a, chat.id, i % 7 === 0 ? `Сообщение ${i}\nвторая строка\nтретья строка, подлиннее, чтобы пузырь был выше ${'слово '.repeat(i % 5 * 6)}` : `Сообщение ${i}`);
});
after(() => server?.kill());

test('calendar in the search of a chat, and the choice of how often in the time dialog', { skip: !(browserPath && chromium), timeout: 120_000 }, async () => {
  const browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await ctx.addCookies(cookiesOf(b.cookie));
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(BASE + '/');
    await page.waitForSelector('.chatlist .ci');
    await page.click('.chatlist .ci:has-text(\"Anvar\")');
    await page.waitForSelector('.messages .msg', { state: 'attached' });
    await page.click('.chat-head button[aria-label="Поиск в чате"]');
    const day = page.locator('.modal input[type=date]');
    await day.waitFor();
    const today = new Date();
    await day.fill(today.toISOString().slice(0, 10));
    await page.waitForSelector('.modal', { state: 'detached', timeout: 8000 });
    assert.deepEqual(errors, []);
    // the dialog of the time: a choice of how often
    await page.fill('textarea', 'позже');
    await page.click('button[aria-label="Отправить позже"]');
    await page.click('text=Выбрать время…');
    const every = page.locator('.modal select');
    await every.waitFor();
    assert.deepEqual(await every.locator('option').allTextContents(), ['Не повторять', 'Каждый день', 'По будням', 'Каждую неделю', 'Каждый месяц']);
  } finally { await browser.close(); }
});
