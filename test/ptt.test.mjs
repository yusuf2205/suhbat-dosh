// Walkie-talkie: the floor (one speaker), the distance (1 / 3 / 10 km / everybody), only members, the finished transmission is kept in the group.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { distanceKm } from '../server/src/ptt.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22019;
const BASE = `http://127.0.0.1:${PORT}`;
let server; let users = {}; let chat; const socks = {};
async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ') };
}
const login = async (phone, name) => { const r = await call('', 'POST', '/api/auth/request', { phone }); return call('', 'POST', '/api/auth/verify', { phone, code: r.data.dev_code, name }); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { cookie: users[name].cookie, origin: BASE } });
    const got = [];
    ws.on('message', (raw) => got.push(JSON.parse(raw.toString())));
    ws.on('open', () => resolve({ ws, got, send: (o) => ws.send(JSON.stringify(o)), of: (type) => got.filter((e) => e.type === type) }));
    ws.on('error', reject);
  });
}
const piece = (n) => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(n, 7)]).toString('base64');

before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-ptt-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await sleep(100); }
  for (const [k, p] of [['a', '01'], ['b', '02'], ['c', '03'], ['d', '04']]) users[k] = await login(`+9989001100${p}`, k.toUpperCase());
  chat = (await call(users.a.cookie, 'POST', '/api/chats', { type: 'group', title: 'Дорога', member_ids: [users.b.data.user.id, users.c.data.user.id] })).data.chat;
  for (const k of ['a', 'b', 'c', 'd']) socks[k] = await connect(k);
});
after(() => { for (const s of Object.values(socks)) s.ws.close(); server?.kill(); });

test('the distance between two points', () => {
  const d = distanceKm({ lat: 41.30, lon: 69.24 }, { lat: 41.309, lon: 69.24 });
  assert.ok(d > 0.99 && d < 1.01, String(d));
});

test('only a member of the group can get into the air', async () => {
  assert.ok(chat?.id, 'the group was made');
  socks.d.send({ type: 'ptt.join', chat_id: chat.id });
  await sleep(300);
  assert.equal(socks.d.of('ptt.error')[0]?.code, 'forbidden');
  for (const k of ['a', 'b', 'c']) socks[k].send({ type: 'ptt.join', chat_id: chat.id });
  await sleep(300);
  assert.equal(socks.a.of('ptt.state').at(-1).listeners, 3);
});

test('without a position a distance cannot be used, "everybody" can', async () => {
  socks.a.send({ type: 'ptt.talk', chat_id: chat.id, range: 3 });
  await sleep(200);
  assert.equal(socks.a.of('ptt.error').at(-1)?.code, 'no_position');
  assert.equal(socks.a.of('ptt.active').length, 0);
});

test('the voice reaches only those within the distance; one speaks at a time; the transmission is kept in the group', async () => {
  const at = (k, lat) => socks[k].send({ type: 'ptt.pos', chat_id: chat.id, lat, lon: 69.24 });
  at('a', 41.300); at('b', 41.3045); /* ~0.5 km */ at('c', 41.345); /* ~5 km */
  await sleep(200);
  socks.a.send({ type: 'ptt.talk', chat_id: chat.id, range: 1 });
  await sleep(250);
  assert.equal(socks.b.of('ptt.active').length, 1);
  assert.equal(socks.c.of('ptt.active').length, 1, 'everybody in the air sees who speaks');
  assert.equal(socks.a.of('ptt.reach').at(-1).hear, 1, 'the speaker is told how many hear, not who');
  socks.b.send({ type: 'ptt.talk', chat_id: chat.id, range: 0 });
  await sleep(200);
  assert.equal(socks.b.of('ptt.busy').length, 1, 'the second one is told the channel is busy');
  socks.a.send({ type: 'ptt.audio', chat_id: chat.id, seq: 0, d: piece(1200) });
  socks.a.send({ type: 'ptt.audio', chat_id: chat.id, seq: 1, d: piece(1200) });
  socks.b.send({ type: 'ptt.audio', chat_id: chat.id, seq: 0, d: piece(100) });   // not the speaker: ignored
  await sleep(900);
  assert.equal(socks.b.of('ptt.audio').length, 2, 'the near one hears');
  assert.equal(socks.c.of('ptt.audio').length, 0, 'the far one does not');
  assert.equal(socks.a.of('ptt.audio').length, 0, 'not the speaker itself');
  socks.a.send({ type: 'ptt.end', chat_id: chat.id });
  await sleep(500);
  assert.equal(socks.c.of('ptt.free').length, 1);
  const msgs = (await call(users.b.cookie, 'GET', `/api/chats/${chat.id}/messages`)).data.messages;
  const voice = msgs.filter((m) => m.kind === 'voice');
  assert.equal(voice.length, 1, 'kept as a voice message');
  assert.equal(voice[0].sender_id, users.a.data.user.id);
  assert.equal(socks.b.of('message.new').find((e) => e.message.kind === 'voice')?.message.silent, true, 'no sound or push for it');
});

test('everybody: the far one hears too; leaving the air lets the floor go', async () => {
  socks.c.send({ type: 'ptt.talk', chat_id: chat.id, range: 0 });
  await sleep(200);
  assert.equal(socks.a.of('ptt.active').at(-1).speaker, users.c.data.user.id);
  socks.c.send({ type: 'ptt.audio', chat_id: chat.id, seq: 0, d: piece(1200) });
  await sleep(200);
  assert.equal(socks.a.of('ptt.audio').length, 1);
  const before = socks.a.of('ptt.free').length;
  socks.c.send({ type: 'ptt.leave', chat_id: chat.id });
  await sleep(300);
  assert.equal(socks.a.of('ptt.free').length, before + 1);
  assert.equal(socks.a.of('ptt.state').at(-1).listeners, 2);
});

// ---- the window in two browsers (a fake microphone and a fixed position)
import { createRequire } from 'node:module';
const home = os.homedir();
const browserPath = [process.env.UI_TEST_BROWSER, process.env.PLAYWRIGHT_CHROMIUM,
  ...['chromium-1243', 'chromium-1200', 'chromium-1181'].map((d) => path.join(home, 'AppData/Local/ms-playwright', d, 'chrome-win64/chrome.exe')),
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find((p) => p && fs.existsSync(p)) || null;
let chromium = null;
try { ({ chromium } = await import('playwright-core')); } catch { /* not installed */ }
void createRequire;
const cookiesOf = (str) => str.split('; ').filter(Boolean).map((p) => { const i = p.indexOf('='); return { name: p.slice(0, i), value: p.slice(i + 1), domain: '127.0.0.1', path: '/' }; });

test('the window: one holds the button, the other sees who speaks and hears the end', { skip: !(browserPath && chromium), timeout: 90_000 }, async () => {
  const browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  const open = async (who, lat) => {
    const ctx = await browser.newContext({ viewport: { width: 700, height: 800 }, permissions: ['microphone', 'geolocation'], geolocation: { latitude: lat, longitude: 69.24 } });
    await ctx.addCookies(cookiesOf(users[who].cookie));
    const page = await ctx.newPage();
    page.on('pageerror', (e) => { throw e; });
    await page.goto(BASE + '/');
    await page.waitForSelector('.chatlist .ci');
    // the button on the main screen opens the window without choosing a chat first
    await page.click('.side-head2 .ptt-head');
    await page.waitForSelector('.modal.ptt .ptt-btn', { timeout: 8000 });
    await page.keyboard.press('Escape');
    await page.waitForSelector('.modal.ptt', { state: 'detached', timeout: 5000 });
    await page.click('.chatlist .ci:has-text("Дорога")');
    await page.waitForSelector('button[aria-label="Ещё"]');
    // a button in the chat header itself (on a phone the menu is long and the item is far down)
    await page.waitForSelector('.chat-head .ptt-start:not([hidden])', { timeout: 8000 });
    await page.click('.chat-head .ptt-start');
    await page.waitForSelector('.modal.ptt', { timeout: 8000 });
    await page.waitForSelector('.modal.ptt .ptt-btn');
    return page;
  };
  try {
    const a = await open('a', 41.300);
    const b = await open('b', 41.3045);
    await a.selectOption('.modal.ptt .ptt-range select', '3');
    await a.waitForTimeout(1500);   // the positions reach the server
    const box = await a.locator('.ptt-btn').boundingBox();
    await a.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await a.mouse.down();
    await b.waitForFunction(() => /ПРИЁМ|QABUL/.test(document.querySelector('.modal.ptt .ptt-pill')?.textContent || ''), null, { timeout: 8000 });
    assert.match(await b.locator('.modal.ptt .ptt-pill').innerText(), /A/);
    assert.match(await a.locator('.modal.ptt .ptt-pill').innerText(), /ЭФИРЕ|EFIRDASIZ/);
    // the equalizer moves with the voice: some bar is taller than the resting dash
    let tall = 0;
    for (let i = 0; i < 24 && !tall; i++) {
      tall = await a.evaluate(() => { const c = document.querySelector('.modal.ptt canvas'); const g = c.getContext('2d'); const w = c.width; const h = c.height; let n = 0; const top = g.getImageData(0, 0, w, Math.floor(h / 2) - 4).data; for (let k = 3; k < top.length; k += 4) if (top[k] > 0) n++; return n; });
      if (!tall) await a.waitForTimeout(100);
    }
    assert.ok(tall > 0, 'the equalizer shows the voice');
    await a.waitForTimeout(1000);
    if (process.env.PTT_SHOT) { await a.setViewportSize({ width: 1300, height: 800 }); await a.waitForTimeout(300); await a.screenshot({ path: process.env.PTT_SHOT + '-a.png' }); await b.screenshot({ path: process.env.PTT_SHOT + '-b.png' }); await b.setViewportSize({ width: 340, height: 720 }); await b.waitForTimeout(300); await b.screenshot({ path: process.env.PTT_SHOT + '-b-narrow.png' }); }
    await a.mouse.up();
    await b.waitForFunction(() => /СВОБОДЕН|BO‘SH/.test(document.querySelector('.modal.ptt .ptt-pill')?.textContent || ''), null, { timeout: 8000 });
    await sleep(800);
    const msgs = (await call(users.b.cookie, 'GET', `/api/chats/${chat.id}/messages`)).data.messages;
    assert.ok(msgs.filter((m) => m.kind === 'voice').length >= 2, 'the transmission was kept');
  } finally { await browser.close(); }
});

test('a chat of two works too: one speaks, the other hears; a stranger cannot join it', async () => {
  const direct = (await call(users.a.cookie, 'POST', '/api/chats/direct', { user_id: users.d.data.user.id })).data.chat;
  for (const k of ['a', 'd']) socks[k].send({ type: 'ptt.join', chat_id: direct.id });
  socks.b.send({ type: 'ptt.join', chat_id: direct.id });
  await sleep(300);
  assert.equal(socks.b.of('ptt.error').at(-1)?.code, 'forbidden', 'a third person is refused');
  socks.d.send({ type: 'ptt.talk', chat_id: direct.id, range: 0 });
  await sleep(200);
  socks.d.send({ type: 'ptt.audio', chat_id: direct.id, seq: 0, d: piece(1200) });
  await sleep(300);
  assert.equal(socks.a.of('ptt.audio').filter((e) => e.chat_id === direct.id).length, 1);
  socks.d.send({ type: 'ptt.end', chat_id: direct.id });
  // the chat with oneself has no one to talk to
  const mine = (await call(users.a.cookie, 'GET', '/api/chats')).data.chats.find((c) => c.saved);
  if (mine) { socks.a.send({ type: 'ptt.join', chat_id: mine.id }); await sleep(200); assert.equal(socks.a.of('ptt.error').at(-1)?.chat_id, mine.id); }
});

test('background mode: closing the window keeps the person in the air, a notification is asked for, "switch off" lets everything go', { skip: !(browserPath && chromium), timeout: 90_000 }, async () => {
  const browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  try {
    const ctx = await browser.newContext({ viewport: { width: 700, height: 800 }, permissions: ['microphone', 'geolocation'], geolocation: { latitude: 41.3, longitude: 69.24 } });
    await ctx.addCookies(cookiesOf(users.c.cookie));
    // what the Android shell gives to the page: the switch for the background service
    await ctx.addInitScript(() => { window.__nat = []; window.SuhbatNative = { pttBackground: (on, title) => window.__nat.push([on, title]) }; });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => { throw e; });
    await page.goto(BASE + '/');
    await page.waitForSelector('.chatlist .ci');
    await page.click('.side-head2 .ptt-head');
    await page.waitForSelector('.modal.ptt .ptt-btn', { timeout: 8000 });
    await page.keyboard.press('Escape');
    await page.waitForSelector('.modal.ptt', { state: 'detached', timeout: 5000 });
    const nat = await page.evaluate(() => window.__nat);
    assert.deepEqual(nat.at(-1)?.[0], true, 'the background service was asked for');
    assert.equal(await page.evaluate(() => document.body.dataset.pttBg), '1');
    // still in the air for the others
    await sleep(500);
    const cid = users.c.data.user.id;
    const lastAir = () => socks.a.of('ptt.state').filter((e) => e.chat_id === chat.id).at(-1)?.air || [];
    assert.ok(lastAir().includes(cid), 'with the window put away the person is still in the air');
    // a click of the headset button with the window put away: the transmission starts, the next click ends it
    const act0 = socks.a.of('ptt.active').length;
    await page.evaluate(() => window.__pttHeadset());
    await page.waitForFunction(() => true);
    for (let i = 0; i < 40 && socks.a.of('ptt.active').length === act0; i++) await sleep(100);
    assert.ok(socks.a.of('ptt.active').length > act0, 'the headset click started the transmission');
    assert.equal(socks.a.of('ptt.active').at(-1).speaker, cid);
    await sleep(600);
    const free0 = socks.a.of('ptt.free').length;
    await page.evaluate(() => window.__pttHeadset());
    for (let i = 0; i < 40 && socks.a.of('ptt.free').length === free0; i++) await sleep(100);
    assert.ok(socks.a.of('ptt.free').length > free0, 'the second click ended it');
    await page.click('.side-head2 .ptt-head');                 // the same session comes back
    await page.waitForSelector('.modal.ptt .ptt-btn', { timeout: 8000 });
    await page.evaluate(() => window.__pttStop());             // "Switch off" in the notification
    await page.waitForSelector('.modal.ptt', { state: 'detached', timeout: 5000 });
    assert.equal(await page.evaluate(() => document.body.dataset.pttBg), undefined);
    assert.equal((await page.evaluate(() => window.__nat)).at(-1)[0], false, 'the service was let go');
    await sleep(500);
    assert.ok(!lastAir().includes(cid), 'after "switch off" the person left the air');
  } finally { await browser.close(); }
});

test('background mode in the desktop app: the tray line "switch off" lets everything go', { skip: !(browserPath && chromium), timeout: 90_000 }, async () => {
  const browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  try {
    const ctx = await browser.newContext({ viewport: { width: 900, height: 800 }, permissions: ['microphone', 'geolocation'], geolocation: { latitude: 41.3, longitude: 69.24 } });
    await ctx.addCookies(cookiesOf(users.b.cookie));
    await ctx.addInitScript(() => { window.__nat = []; window.suhbatShell = { pttBackground: async (on, title) => { window.__nat.push([on, title]); return on; }, onPttStop: (cb) => { window.__trayStop = cb; } }; });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => { throw e; });
    await page.goto(BASE + '/');
    await page.waitForSelector('.chatlist .ci');
    await page.click('.side-head2 .ptt-head');
    await page.waitForSelector('.modal.ptt .ptt-togs', { timeout: 8000 });
    assert.equal(await page.locator('.modal.ptt .ptt-togs label').count(), 4, 'the background switch is offered');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.modal.ptt', { state: 'detached', timeout: 5000 });
    assert.equal((await page.evaluate(() => window.__nat)).at(-1)[0], true, 'the shell was told to stay awake');
    await page.evaluate(() => window.__trayStop());           // the tray menu line
    await page.waitForFunction(() => window.__nat.at(-1)[0] === false, null, { timeout: 5000 });
    assert.equal(await page.evaluate(() => document.body.dataset.pttBg), undefined);
  } finally { await browser.close(); }
});

test('a transmission of the feed plays inside the window (no bar of the app over it); a new version shows the "Update" button in the side panel', { skip: !(browserPath && chromium), timeout: 90_000 }, async () => {
  const browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1300, height: 800 }, permissions: ['microphone', 'geolocation'], geolocation: { latitude: 41.3, longitude: 69.24 } });
    await ctx.addCookies(cookiesOf(users.a.cookie));
    const page = await ctx.newPage();
    page.on('pageerror', (e) => { throw e; });
    await page.goto(BASE + '/');
    await page.waitForSelector('.chatlist .ci');
    assert.equal(await page.locator('.rail-update').count(), 0, 'no update, no button');
    // the server now reports another build of the interface
    await page.route('**/api/version', async (route) => { const r = await route.fetch(); const j = await r.json(); await route.fulfill({ response: r, json: { ...j, build: 'deadbeef0001' } }); });
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForSelector('.rail-update', { timeout: 8000 });
    // the feed
    await page.click('.side-head2 .ptt-head');
    await page.click('.modal.ptt .ptt-chan:has-text("Дорога")');
    await page.waitForSelector('.modal.ptt .ptt-clip button', { timeout: 8000 });
    await page.click('.modal.ptt .ptt-clip button');
    await page.waitForTimeout(500);
    assert.equal(await page.locator('.gplayer').count(), 0, 'the top bar of the app does not cover the window');
    assert.equal(await page.locator('.modal.ptt .ptt-prog').count() > 0, true, 'the clip has its own progress line');
  } finally { await browser.close(); }
});
