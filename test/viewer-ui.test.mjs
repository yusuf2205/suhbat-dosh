// The photo viewer, as in Telegram, in a real browser at the size of a phone with real touches: it opens out of the picture, a pinch and a double tap
// zoom, a sideways drag turns the page, a drag down closes it, a tap hides the buttons. Skipped when there is no browser on the machine.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import zlib from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21981;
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

function png(w, h, rgb = [40, 90, 200]) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = rgb[0]; raw[o + 1] = rgb[1]; raw[o + 2] = rgb[2]; } }
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const x of buf) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const cookies = (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: cookies };
}
async function login(phone, name) {
  const a = await call('', 'POST', '/api/auth/request', { phone });
  return call('', 'POST', '/api/auth/verify', { phone, code: a.data.dev_code, name });
}
const cookiesOf = (str) => str.split('; ').filter(Boolean).map((p) => { const i = p.indexOf('='); return { name: p.slice(0, i), value: p.slice(i + 1), domain: '127.0.0.1', path: '/' }; });

let server; let browser; let me;
before(async () => {
  if (!canRun) return;
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-vw-')) };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  me = await login('+998900081001', 'Фотограф');
  const mate = await login('+998900081002', 'Зритель');
  const chat = (await call(me.cookie, 'POST', '/api/chats/direct', { user_id: mate.data.user.id })).data.chat;
  me.chat = chat.id;
  const pics = [[600, 400, [200, 60, 60]], [300, 700, [60, 160, 80]], [500, 500, [60, 90, 200]]];
  for (let i = 0; i < pics.length; i++) {
    const r = await fetch(`${BASE}/api/chats/${chat.id}/files?name=p${i}.png`, { method: 'POST', headers: { cookie: me.cookie, 'content-type': 'image/png' }, body: png(...pics[i]) });
    assert.equal(r.status, 201);
    await call(me.cookie, 'POST', `/api/chats/${chat.id}/messages`, { text: `между ${i}` });
  }
  browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
});
after(async () => { await browser?.close(); server?.kill(); });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('the photo viewer: opens out of the picture, zooms, turns pages, closes with a drag, hides the buttons on a tap', { skip: !canRun }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true, deviceScaleFactor: 1 });
  await ctx.addCookies(cookiesOf(me.cookie));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const cdp = await ctx.newCDPSession(page);
  const touch = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y], id) => ({ x, y, id })) });
  async function drag(from, to, steps = 8, ms = 12) {
    await touch('touchStart', [from]);
    for (let i = 1; i <= steps; i++) { await touch('touchMove', [[from[0] + ((to[0] - from[0]) * i) / steps, from[1] + ((to[1] - from[1]) * i) / steps]]); await wait(ms); }
    await touch('touchEnd', []);
  }
  const tap = async (x, y) => { await touch('touchStart', [[x, y]]); await touch('touchEnd', []); };
  try {
    await page.goto(BASE + '/');
    await page.waitForSelector('.chatlist .ci');
    await page.click('.chatlist .ci:has-text("Зритель")');
    await page.waitForSelector('.media-btn img');
    const imgs = await page.$$('.media-btn');
    assert.equal(imgs.length, 3);

    // opens out of the picture of the chat: the chat picture is hidden while the viewer shows it, the viewer shows the first one
    await imgs[0].tap();
    await page.waitForSelector('.viewer .viewer-img');
    await wait(500);
    assert.equal(await page.$eval('.viewer-img', (e) => getComputedStyle(e).clipPath), 'none', 'the opening flight is over');
    assert.equal(await page.$eval('.media-btn', (e) => getComputedStyle(e.querySelector('img')).visibility), 'hidden', 'the chat picture waits under it');
    await page.waitForFunction(() => /1 \/ 3|^$/.test(document.querySelector('.viewer-count')?.textContent || ''));

    // double tap zooms into the point, again returns
    const c = { x: 195, y: 400 };
    await tap(c.x, c.y); await wait(60); await tap(c.x, c.y); await wait(450);
    assert.ok(await page.$eval('.viewer', (e) => e.classList.contains('zoomed')), 'a double tap zoomed in');
    await tap(c.x, c.y); await wait(60); await tap(c.x, c.y); await wait(450);
    assert.ok(!(await page.$eval('.viewer', (e) => e.classList.contains('zoomed'))), 'and out again');

    // a single tap hides the buttons, the next one brings them back
    await tap(c.x, c.y); await wait(500);
    assert.ok(await page.$eval('.viewer', (e) => e.classList.contains('chrome-off')), 'a tap hid the buttons');
    await tap(c.x, c.y); await wait(500);
    assert.ok(!(await page.$eval('.viewer', (e) => e.classList.contains('chrome-off'))), 'and showed them');

    // a pinch zooms
    await touch('touchStart', [[150, 400], [240, 400]]);
    for (let i = 1; i <= 8; i++) { await touch('touchMove', [[150 - i * 8, 400], [240 + i * 8, 400]]); await wait(12); }
    await touch('touchEnd', []);
    await wait(350);
    assert.ok(await page.$eval('.viewer', (e) => e.classList.contains('zoomed')), 'a pinch zoomed in');
    await tap(c.x, c.y); await wait(60); await tap(c.x, c.y); await wait(450);   // back to the whole picture

    // a sideways drag turns the page: 1 -> 2 -> 3, then back
    await drag([320, 400], [40, 400]);
    await page.waitForFunction(() => document.querySelector('.viewer-count')?.textContent === '2 / 3', null, { timeout: 5000 });
    await wait(300);
    await drag([320, 400], [40, 400]);
    await page.waitForFunction(() => document.querySelector('.viewer-count')?.textContent === '3 / 3', null, { timeout: 5000 });
    await wait(300);
    await drag([40, 400], [320, 400]);
    await page.waitForFunction(() => document.querySelector('.viewer-count')?.textContent === '2 / 3', null, { timeout: 5000 });
    await wait(300);
    // a short drag does not turn the page
    await drag([200, 400], [170, 400], 4);
    await wait(500);
    assert.equal(await page.$eval('.viewer-count', (e) => e.textContent), '2 / 3');

    // a drag down closes the viewer, the chat picture is back
    await drag([195, 300], [195, 620], 10);
    await page.waitForFunction(() => !document.querySelector('.viewer'), null, { timeout: 5000 });
    assert.equal(await page.$eval('body', (b) => b.classList.contains('viewer-open')), false);
    assert.deepEqual(await page.$$eval('.media-btn img', (l) => l.map((i) => getComputedStyle(i).visibility)), ['visible', 'visible', 'visible']);

    // the cross closes with a flight back, too
    await wait(700);   // a touch right after a fling only stops the scroll (as on a phone) and makes no tap
    await (await page.$$('.media-btn'))[2].tap();
    await page.waitForSelector('.viewer .viewer-img');
    await wait(450);
    await page.click('.viewer-bar .icon-btn[aria-label]');
    await page.waitForFunction(() => !document.querySelector('.viewer'), null, { timeout: 5000 });
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
