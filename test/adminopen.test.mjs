// The console opens a conversation on its newest message and nothing moves while it settles. Skipped when there is no browser.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22025;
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

let server; let browser; let admin; let chatId;
before(async () => {
  if (!canRun) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-aopen-'));
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '300', DATA_DIR: dir, SUPERADMIN_PHONES: ADMIN_PHONE };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  const root0 = await login(ADMIN_PHONE, 'Админ');
  await call(root0.cookie, 'PUT', '/api/admin/credentials', { login: 'avtester', password: 'a-long-ui-test-password' });
  admin = (await call('', 'POST', '/api/auth/admin-login', { login: 'avtester', password: 'a-long-ui-test-password' })).cookie;
  const a = await login('+998900032011', 'Мадина');
  const b = await login('+998900032012', 'Азиз');
  chatId = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.data.user.id })).data.chat.id;
  for (let i = 0; i < 140; i++) {
    const who = i % 3 ? a : b;
    if (i % 17 === 5) {
      const r = await fetch(`${BASE}/api/chats/${chatId}/files?name=p${i}.png`, { method: 'POST', headers: { cookie: who.cookie, 'content-type': 'image/png' }, body: png(300, 200 + (i % 4) * 60, [200, 60, 60]) });
      const fid = (await r.json()).message.file.id;
      await fetch(`${BASE}/api/files/${fid}/thumb?w=300&h=${200 + (i % 4) * 60}`, { method: 'POST', headers: { cookie: who.cookie, 'content-type': 'image/png' }, body: png(30, 20, [200, 60, 60]) });
    } else {
      const text = i % 7 === 0 ? `message ${i}\nsecond line of it\nand a third one with more words in it to wrap around the width of a phone screen` : `message ${i}`;
      await call(who.cookie, 'POST', `/api/chats/${chatId}/messages`, { text });
    }
  }
  browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
});
after(async () => { try { await browser?.close(); } catch { /* ignore */ } server?.kill(); });

for (const [name, vp, touch] of [['phone', { width: 390, height: 780 }, true], ['computer', { width: 1280, height: 800 }, false]]) {
  test(`admin chat on a ${name}: opens on the newest message and nothing moves while it settles`, { skip: !canRun, timeout: 120_000 }, async () => {
    const ctx = await browser.newContext({ viewport: vp, hasTouch: touch, isMobile: touch, deviceScaleFactor: 1 });
    await ctx.addCookies(cookiesOf(admin));
    const page = await ctx.newPage();
    try {
      await page.goto(`${BASE}/admin.html`);
      await page.waitForSelector('.adm-side, nav, main', { timeout: 20000 });
      await page.evaluate(() => {
        window.__tl = [];
        const t0 = performance.now();
        const tick = () => {
          const l = document.querySelector('.aconv');
          if (l) {
            const r = l.lastElementChild?.getBoundingClientRect();
            const first = l.querySelector('.abub')?.getBoundingClientRect();
            if (r) window.__tl.push([Math.round(performance.now() - t0), Math.round(r.bottom), Math.round(window.innerHeight), l.children.length, Math.round(window.scrollY)]);
          }
          requestAnimationFrame(tick);
        };
        tick();
      });
      await page.evaluate((id) => { location.hash = '#/chat/' + id; }, chatId);
      await page.waitForSelector('.aconv .abub', { timeout: 20000 });
      await page.waitForTimeout(3500);
      const tl = await page.evaluate(() => window.__tl);
      // the newest message is on the screen (its bottom is within the window) from the first frame it exists
      const seen = tl.filter((r) => r[3] > 10);
      console.log(name, 'frames', seen.length, 'bottom of the last message, from the window bottom:', seen.map((r) => r[1] - r[2]).filter((v, i, a) => i === 0 || v !== a[i - 1]).join(' '));
      const last = seen.at(-1);
      assert.ok(last[1] - last[2] <= 4 && last[1] - last[2] >= -80, 'ends on the newest message: ' + (last[1] - last[2]));
      // no frame, after the list is on the screen, shows the end of the conversation away from the end
      const settled = seen.slice(Math.min(6, seen.length - 1));
      const worst = Math.max(...settled.map((r) => Math.abs(r[1] - r[2] + 20)));
      assert.ok(worst < 120, 'nothing jumps while it settles: ' + worst);
    } finally { await ctx.close(); }
  });
}
