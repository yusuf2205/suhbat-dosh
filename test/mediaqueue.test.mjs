// Downloads of media go in order: what the person opens goes first, the pictures fetched ahead wait (three at a time) and step aside. Skipped when there is no browser.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22026;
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

let server; let browser;
before(async () => {
  if (!canRun) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-mqueue-'));
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', DATA_DIR: dir };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  browser = await chromium.launch({ executablePath: browserPath, args: ['--no-sandbox'] });
});
after(async () => { try { await browser?.close(); } catch { /* ignore */ } server?.kill(); });

test('media queue: three at a time, the one that is opened goes first and the others wait for it', { skip: !canRun, timeout: 60_000 }, async () => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const log = [];   // [time, 'start'|'end', name]
  let live = 0; let peak = 0;
  await page.route('**/x/*', async (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop();
    log.push(['start', name]);
    live += 1; peak = Math.max(peak, live);
    await new Promise((r) => setTimeout(r, 300));
    live -= 1;
    log.push(['end', name]);
    try { await route.fulfill({ status: 200, contentType: 'image/jpeg', body: Buffer.alloc(2000, 1) }); } catch { /* the request was cancelled */ }
  });
  try {
    await page.goto(BASE + '/healthz');
    const out = await page.evaluate(async () => {
      const m = await import('/js/mediacache.js');
      const low = [];
      for (let i = 1; i <= 8; i++) low.push(m.prefetch('/x/low' + i, 'direct'));
      await new Promise((r) => setTimeout(r, 120));
      const url = await m.cachedBlobUrl('/x/open', { kind: 'direct' });
      await Promise.all(low);
      return !!url;
    });
    assert.ok(out, 'the opened one arrived');
    const names = log.filter((e) => e[0] === 'start').map((e) => e[1]);
    assert.ok(peak <= 4, 'three ahead and the opened one at most: ' + peak);
    const openStart = log.findIndex((e) => e[0] === 'start' && e[1] === 'open');
    const openEnd = log.findIndex((e) => e[0] === 'end' && e[1] === 'open');
    const lowStartedWhile = log.slice(openStart, openEnd).filter((e) => e[0] === 'start' && e[1] !== 'open');
    assert.deepEqual(lowStartedWhile, [], 'nothing new starts ahead while the opened one is on its way');
    assert.ok(names.filter((n) => n.startsWith('low')).length >= 8, 'the ones fetched ahead all arrive afterwards: ' + names.join(','));
  } finally { await ctx.close(); }
});
