// The viewer of the console on a phone: a swipe sideways turns to the next picture or video, a swipe down closes, a double tap zooms a picture and a third one puts it back, in a video a double tap at the side winds 10 s (every next tap 10 s more). Skipped when there is no browser.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21998;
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

const ADMIN_PHONE = '+998900031001';
async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const cookies = (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: cookies };
}
const login = async (phone, name) => { const a = await call('', 'POST', '/api/auth/request', { phone }); return call('', 'POST', '/api/auth/verify', { phone, code: a.data.dev_code, name }); };
const cookiesOf = (str) => str.split('; ').filter(Boolean).map((p) => { const i = p.indexOf('='); return { name: p.slice(0, i), value: p.slice(i + 1), domain: '127.0.0.1', path: '/' }; });
function png(w, h, rgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = rgb[0]; raw[o + 1] = rgb[1]; raw[o + 2] = rgb[2]; }
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const x of buf) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
function makeVideo(dir) {   // a 40 s test clip, when ffmpeg is on the machine
  const out = path.join(dir, 'clip.mp4');
  try { execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=40:size=160x120:rate=5', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-g', '5', out], { stdio: 'ignore' }); return fs.readFileSync(out); } catch { return null; }
}

let server; let browser; let admin; let chatId; let hasVideo = false;
before(async () => {
  if (!canRun) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-aviewer-'));
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: dir, SUPERADMIN_PHONES: ADMIN_PHONE };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  const root0 = await login(ADMIN_PHONE, 'Админ');
  await call(root0.cookie, 'PUT', '/api/admin/credentials', { login: 'avtester', password: 'a-long-ui-test-password' });
  admin = (await call('', 'POST', '/api/auth/admin-login', { login: 'avtester', password: 'a-long-ui-test-password' })).cookie;
  const a = await login('+998900031011', 'Мадина');
  const b = await login('+998900031012', 'Азиз');
  chatId = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.data.user.id })).data.chat.id;
  for (const [i, rgb] of [[0, [200, 60, 60]], [1, [60, 160, 80]], [2, [60, 90, 200]]]) {
    const r = await fetch(`${BASE}/api/chats/${chatId}/files?name=p${i}.png`, { method: 'POST', headers: { cookie: a.cookie, 'content-type': 'image/png' }, body: png(300, 200, rgb) });
    assert.equal(r.status, 201);
    const fid = (await r.json()).message.file.id;   // the size of the picture is known from its preview, as it is for pictures sent from the app
    await fetch(`${BASE}/api/files/${fid}/thumb?w=300&h=200`, { method: 'POST', headers: { cookie: a.cookie, 'content-type': 'image/png' }, body: png(30, 20, rgb) });
  }
  const mp4 = makeVideo(dir);
  if (mp4) {
    const r = await fetch(`${BASE}/api/chats/${chatId}/files?name=clip.mp4&kind=video&duration=40`, { method: 'POST', headers: { cookie: a.cookie, 'content-type': 'video/mp4' }, body: mp4 });
    hasVideo = r.status === 201;
  }
  browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
});
after(async () => { try { await browser?.close(); } catch { /* ignore */ } server?.kill(); });

// a touch made of events on the open viewer (the page listens to touchstart / touchend)
const touch = (page, type, x, y) => page.evaluate(([ty, px, py]) => {
  const el = document.elementFromPoint(px, py) || document.querySelector('.alb');
  const t = new Touch({ identifier: 1, target: el, clientX: px, clientY: py });
  el.dispatchEvent(new TouchEvent(ty, { bubbles: true, cancelable: true, touches: ty === 'touchend' ? [] : [t], targetTouches: ty === 'touchend' ? [] : [t], changedTouches: [t] }));
}, [type, x, y]);
const tap = async (page, x, y) => { await touch(page, 'touchstart', x, y); await touch(page, 'touchend', x, y); };
const swipe = async (page, x0, y0, x1, y1) => { await touch(page, 'touchstart', x0, y0); await touch(page, 'touchmove', (x0 + x1) / 2, (y0 + y1) / 2); await touch(page, 'touchend', x1, y1); };
const counter = (page) => page.$eval('.alb-cap', (e) => e.textContent);

test('admin viewer on a phone: swipes turn the page, a swipe down closes, a double tap zooms and a third one resets', { skip: !canRun, timeout: 120_000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true, deviceScaleFactor: 1 });
  await ctx.addCookies(cookiesOf(admin));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  try {
    await page.goto(`${BASE}/admin.html#/chat/${chatId}`);
    await page.waitForSelector('img.abub-img', { timeout: 20000 });
    await page.evaluate(() => document.querySelector('img.abub-img').click());
    await page.waitForSelector('.alb-img:not([hidden])');
    const total = Number((await counter(page)).split('/')[1]);
    assert.ok(total >= 3, 'all the pictures are in the viewer');
    assert.match(await counter(page), /^1 \//);
    await swipe(page, 300, 400, 100, 410);
    assert.match(await counter(page), /^2 \//, 'a swipe to the left: the next one');
    await swipe(page, 100, 400, 300, 395);
    assert.match(await counter(page), /^1 \//, 'a swipe to the right: the previous one');
    // double tap: zoom; the third tap: back
    await tap(page, 195, 400); await page.waitForTimeout(80); await tap(page, 195, 400);
    assert.match(await page.$eval('.alb-img', (e) => e.style.transform), /scale\(2\.5\)/, 'a double tap zooms');
    await page.waitForTimeout(80); await tap(page, 195, 400);
    assert.equal(await page.$eval('.alb-img', (e) => e.style.transform), '', 'a third tap puts it back');
    await page.waitForTimeout(500);
    // a swipe down closes
    await swipe(page, 195, 300, 195, 520);
    await page.waitForFunction(() => !document.querySelector('.alb'), null, { timeout: 3000 });
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('admin viewer on a phone: in a video a double tap at the side winds 10 s, every next tap 10 s more, in the middle it pauses', { skip: !canRun, timeout: 120_000 }, async (t) => {
  if (!hasVideo) return t.skip('no ffmpeg to make a test video');
  const ctx = await browser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true, deviceScaleFactor: 1 });
  await ctx.addCookies(cookiesOf(admin));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  try {
    await page.goto(`${BASE}/admin.html#/chat/${chatId}`);
    await page.waitForSelector('.abub-expand', { timeout: 20000 });
    await page.evaluate(() => document.querySelector('.abub-expand').click());
    await page.waitForSelector('.alb-vid:not([hidden])');
    // a browser without the codec cannot play it: there is nothing to wind then
    const ok = await page.waitForFunction(() => { const v = document.querySelector('.alb-vid'); return v && v.readyState >= 1 && v.duration > 30; }, null, { timeout: 8000 }).then(() => true).catch(() => false);
    if (!ok) return;
    const at = () => page.$eval('.alb-vid', (v) => v.currentTime);
    await page.evaluate(() => { const v = document.querySelector('.alb-vid'); v.pause(); v.currentTime = 5; });
    await page.waitForTimeout(200);
    await tap(page, 330, 300); await page.waitForTimeout(80); await tap(page, 330, 300);
    assert.ok(Math.abs((await at()) - 15) < 1.5, `a double tap on the right: +10 s (${await at()})`);
    assert.match(await page.$eval('.alb-seek', (e) => e.textContent), /\+10/);
    await page.waitForTimeout(80); await tap(page, 330, 300);
    assert.ok(Math.abs((await at()) - 25) < 1.5, `a third tap: +10 s more (${await at()})`);
    assert.match(await page.$eval('.alb-seek', (e) => e.textContent), /\+20/);
    await page.waitForTimeout(500);
    await tap(page, 50, 300); await page.waitForTimeout(80); await tap(page, 50, 300);
    assert.ok(Math.abs((await at()) - 15) < 1.5, `a double tap on the left: -10 s (${await at()})`);
    await page.waitForTimeout(500);
    const paused0 = await page.$eval('.alb-vid', (v) => v.paused);
    await tap(page, 195, 300); await page.waitForTimeout(80); await tap(page, 195, 300);
    assert.notEqual(await page.$eval('.alb-vid', (v) => v.paused), paused0, 'a double tap in the middle pauses or plays');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('admin chat: a picture keeps its place before it arrives, so opening a conversation does not jump', { skip: !canRun, timeout: 120_000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true, deviceScaleFactor: 1 });
  await ctx.addCookies(cookiesOf(admin));
  const page = await ctx.newPage();
  try {
    await page.goto(`${BASE}/admin.html#/chat/${chatId}`);
    await page.waitForSelector('img.abub-img', { timeout: 20000 });
    const st = await page.$eval('img.abub-img', (i) => ({ ar: i.style.aspectRatio, w: i.style.width }));
    assert.equal(st.ar.replace(/\s/g, ''), '300/200', 'the place of the picture is reserved from its size');
    assert.ok(parseInt(st.w, 10) > 0, 'with a width');
    // on a phone the bar of a personal chat shows the phone number of each side (it was hidden while reading)
    const phones = await page.$$eval('.achat-who .acw-contact', (l) => l.filter((e) => getComputedStyle(e).display !== 'none').map((e) => e.textContent));
    assert.deepEqual(phones.sort(), ['+998900031011', '+998900031012'], 'both numbers are on the screen');
    if (hasVideo) {
      await page.waitForSelector('video.abub-vid');
      const v = await page.$eval('video.abub-vid', (e) => ({ ar: e.style.aspectRatio, w: e.style.width, h: Math.round(e.getBoundingClientRect().height) }));
      assert.ok(Math.abs(parseFloat(v.ar) - 16 / 9) < 0.01 && v.w === '320px', `a video keeps a 16:9 box before its size is known: ${JSON.stringify(v)}`);
      assert.ok(v.h >= 170 && v.h <= 185, `and it has the height already: ${v.h}`);
    }
  } finally { await ctx.close(); }
});
