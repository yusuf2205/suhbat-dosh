// On a phone in a browser the administrator sees Word and Excel files right in the page (an iPhone offers no Google Docs or Sheets in its share sheet). Skipped when there is no browser.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21988;
const BASE = `http://127.0.0.1:${PORT}`;

function findBrowser() {
  const home = os.homedir();
  const cands = [
    process.env.UI_TEST_BROWSER, process.env.PLAYWRIGHT_CHROMIUM,
    ...['chromium-1243', 'chromium-1200', 'chromium-1181'].map((d) => path.join(home, 'AppData/Local/ms-playwright', d, 'chrome-win64/chrome.exe')),
    'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  return cands.find((p) => p && fs.existsSync(p)) || null;
}
const browserPath = findBrowser();
let chromium = null;
try { ({ chromium } = await import('playwright-core')); } catch { /* not installed: skipped */ }
const canRun = !!(browserPath && chromium);

/** A zip with stored (not compressed) entries: enough for a small Word or Excel file. */
function zip(files) {
  const parts = []; const central = []; let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nm = Buffer.from(name); const data = Buffer.from(text); const crc = zlib.crc32(data);
    const head = Buffer.alloc(30); head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt32LE(crc, 14); head.writeUInt32LE(data.length, 18); head.writeUInt32LE(data.length, 22); head.writeUInt16LE(nm.length, 26);
    parts.push(head, nm, data);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(nm.length, 28); c.writeUInt32LE(offset, 42);
    central.push(c, nm);
    offset += head.length + nm.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}
const REL = '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">';
const docx = () => zip({
  '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  '_rels/.rels': `${REL}<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
  'word/document.xml': '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Текст договора для проверки</w:t></w:r></w:p></w:body></w:document>',
});

async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
}
const logins = new Map();   // the code for one phone may be asked only a few times: one sign-in per person for the whole file
const login = async (phone, name) => {
  if (!logins.has(phone)) { const a = await call('', 'POST', '/api/auth/request', { phone }); logins.set(phone, await call('', 'POST', '/api/auth/verify', { phone, code: a.data.dev_code, name })); }
  return logins.get(phone);
};

let server; let browser;
before(async () => {
  if (!canRun) return;
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-adocs-')), SUPERADMIN_PHONES: '+998900000001', OTP_REQUESTS_PER_IP: '500' };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
});
after(async () => { try { await browser?.close(); } catch { /* ignore */ } server?.kill(); });

test('a Word file in the administrator view opens in the page on a phone', { skip: !canRun, timeout: 60_000 }, async () => {
  const admin = await login('+998900000001', 'Админ');
  const a = await login('+998901110001', 'Мадина');
  const b = await login('+998901110002', 'Азиз');
  const chat = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.data.user.id })).data.chat;
  const bytes = docx();
  const init = await call(a.cookie, 'POST', `/api/chats/${chat.id}/uploads`, { name: 'договор март.docx', size: bytes.length, client_id: 'client-doc-0001' });
  await fetch(`${BASE}/api/uploads/${init.data.upload_id}?offset=0`, { method: 'PUT', headers: { cookie: a.cookie, 'content-type': 'application/octet-stream' }, body: bytes });
  assert.equal((await call(a.cookie, 'POST', `/api/uploads/${init.data.upload_id}/complete`)).status, 201);

  const ctx = await browser.newContext({ viewport: { width: 400, height: 800 }, hasTouch: true, isMobile: true });
  await ctx.addCookies([{ name: admin.cookie.split('=')[0], value: admin.cookie.split('=').slice(1).join('='), domain: '127.0.0.1', path: '/' }]);
  const page = await ctx.newPage();
  await page.goto(`${BASE}/admin.html#/chat/${chat.id}`);
  await page.locator('a', { hasText: 'договор март.docx' }).first().click();
  await page.waitForFunction(() => /Текст договора для проверки/.test(document.body.innerText), null, { timeout: 15_000 });
  await ctx.close();
});

test('a file of a message is saved as it is, and a link to exactly this message is made in one window', { skip: !canRun, timeout: 60_000 }, async () => {
  const admin = await login('+998900000001', 'Админ');
  const a = await login('+998901110011', 'Лола');
  const b = await login('+998901110012', 'Фарход');
  const chat = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.data.user.id })).data.chat;
  const bytes = docx();
  const init = await call(a.cookie, 'POST', `/api/chats/${chat.id}/uploads`, { name: 'смета.docx', size: bytes.length, client_id: 'client-share-0001' });
  await fetch(`${BASE}/api/uploads/${init.data.upload_id}?offset=0`, { method: 'PUT', headers: { cookie: a.cookie, 'content-type': 'application/octet-stream' }, body: bytes });
  assert.equal((await call(a.cookie, 'POST', `/api/uploads/${init.data.upload_id}/complete`)).status, 201);

  const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 }, acceptDownloads: true });
  await ctx.addCookies([{ name: admin.cookie.split('=')[0], value: admin.cookie.split('=').slice(1).join('='), domain: '127.0.0.1', path: '/' }]);
  const page = await ctx.newPage();
  await page.goto(`${BASE}/admin.html#/chat/${chat.id}`);
  await page.waitForSelector('.abub-more');
  // the file as it is: the same name, the same bytes
  await page.locator('.abub-more').first().click();
  const [dl] = await Promise.all([page.waitForEvent('download'), page.locator('.abub-menu button', { hasText: 'Скачать как есть' }).click()]);
  assert.equal(dl.suggestedFilename(), 'смета.docx');
  const saved = fs.readFileSync(await dl.path());
  assert.ok(saved.equals(bytes), 'the downloaded file is the original');
  // a link to this message
  await page.locator('.abub-more').first().click();
  await page.locator('.abub-menu button', { hasText: 'Поделиться ссылкой' }).click();
  await page.waitForSelector('.ash-card');
  await page.locator('.ash-seg button', { hasText: '30 дней' }).click();
  await page.locator('.ash-go', { hasText: 'Создать ссылку' }).click();
  await page.waitForSelector('.ash-url');
  const url = await page.$eval('.ash-url', (e) => e.value);
  assert.match(url, /\/x\/[\w-]+$/);
  const shared = await fetch(url.replace(/^https?:\/\/[^/]+/, BASE));
  assert.equal(shared.status, 200);
  assert.match(await shared.text(), /смета\.docx/);
  await ctx.close();
});

test('on a wide screen a person opens at the side of the list (quota, block); on a phone it is the full page', { skip: !canRun, timeout: 60_000 }, async () => {
  const admin = await login('+998900000001', 'Админ');
  const a = await login('+998901110021', 'Зарина');
  const b = await login('+998901110022', 'Бекзод');
  const chat = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.data.user.id })).data.chat;
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 } });
  await ctx.addCookies([{ name: admin.cookie.split('=')[0], value: admin.cookie.split('=').slice(1).join('='), domain: '127.0.0.1', path: '/' }]);
  const page = await ctx.newPage();
  await page.goto(`${BASE}/admin.html#/users`);
  await page.locator('tr.click', { hasText: 'Зарина' }).click();
  await page.waitForSelector('.pp-side .pp-head');
  assert.match(page.url(), /#\/users$/, 'the list stays: no new page');
  await page.locator('.pp-side input[type=number]').fill('50');
  await page.locator('.pp-side button', { hasText: 'Сохранить' }).click();
  await page.waitForFunction(() => document.querySelector('.pp-side')?.innerText.includes('50'));
  await page.locator('.pp-side button', { hasText: 'Заблокировать' }).click();
  await page.locator('.adlg button', { hasText: 'Заблокировать' }).last().click();
  await page.waitForFunction(() => /заблокирован/.test(document.querySelector('.pp-side')?.innerText || ''));
  // a conversation: the people of the chat stay open at the side
  await page.goto(`${BASE}/admin.html#/chat/${chat.id}`);
  await page.waitForSelector('.cv-grid .cv-side');
  assert.equal(await page.$eval('.cv-side', (e) => e.open), true);
  // the left column: the other chats; a click moves to that chat
  const c3 = await login('+998901110023', 'Дилора');
  const other = (await call(b.cookie, 'POST', '/api/chats/direct', { user_id: c3.data.user.id })).data.chat;
  await page.goto(`${BASE}/admin.html#/chat/${chat.id}`);
  await page.reload();
  await page.waitForSelector('.cv-rail .cv-rc.on');
  await page.locator('.cv-rail .cv-rc:not(.on)').first().click();
  await page.waitForFunction((n) => location.hash === `#/chat/${n}`, other.id);
  await page.waitForSelector('.cv-rail .cv-rc.on');
  await ctx.close();
  const ph = await browser.newContext({ viewport: { width: 400, height: 800 }, hasTouch: true, isMobile: true });
  await ph.addCookies([{ name: admin.cookie.split('=')[0], value: admin.cookie.split('=').slice(1).join('='), domain: '127.0.0.1', path: '/' }]);
  const p2 = await ph.newPage();
  await p2.goto(`${BASE}/admin.html#/users`);
  await p2.locator('tr.click', { hasText: 'Бекзод' }).click();
  await p2.waitForFunction(() => /#\/user\/\d+/.test(location.hash));
  await ph.close();
});

test('the trash page: a deleted message is there and comes back with one button', { skip: !canRun, timeout: 60_000 }, async () => {
  const admin = await login('+998900000001', 'Админ');
  const a = await login('+998901110031', 'Сарвар');
  const b = await login('+998901110032', 'Умида');
  const chat = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.data.user.id })).data.chat;
  const m = (await call(a.cookie, 'POST', `/api/chats/${chat.id}/messages`, { text: 'Встреча перенесена на пятницу', client_id: 'trash-ui-000001' })).data.message;
  await call(a.cookie, 'DELETE', `/api/messages/${m.id}`);
  const ctx = await browser.newContext({ viewport: { width: 1300, height: 900 } });
  await ctx.addCookies([{ name: admin.cookie.split('=')[0], value: admin.cookie.split('=').slice(1).join('='), domain: '127.0.0.1', path: '/' }]);
  const page = await ctx.newPage();
  await page.goto(`${BASE}/admin.html#/trash`);
  await page.waitForSelector('.trc');
  assert.match(await page.locator('.trc', { hasText: 'Встреча перенесена' }).innerText(), /Сарвар/);
  await page.locator('.trc', { hasText: 'Встреча перенесена' }).locator('button', { hasText: 'Вернуть' }).click();
  await page.locator('.adlg button', { hasText: 'Вернуть' }).last().click();
  let back = [];
  for (let i = 0; i < 40 && !back.includes('Встреча перенесена на пятницу'); i++) { await new Promise((r) => setTimeout(r, 250)); back = (await call(b.cookie, 'GET', `/api/chats/${chat.id}/messages`)).data.messages.map((x) => x.text); }
  assert.ok(back.includes('Встреча перенесена на пятницу'), 'the message is back in the chat');
  assert.equal(await page.locator('.trc', { hasText: 'Встреча перенесена' }).count(), 0, 'and it left the trash page');
  await ctx.close();
});
