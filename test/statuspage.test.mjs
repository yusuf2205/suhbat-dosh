import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('public status: days, minutes and uptime from the journal of breaks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-'));
  process.env.NETCTL_DIR = dir;
  const now = Date.parse('2026-12-07T12:00:00Z');
  const t = (iso) => Date.parse(iso);
  fs.writeFileSync(path.join(dir, 'outages.log'), [
    `${t('2026-12-05T10:00:00Z')}|${t('2026-12-05T10:30:00Z')}|eth0|1`,
    `${t('2026-12-06T18:50:00Z')}|${t('2026-12-06T19:20:00Z')}|eth0|1`,   // across the Tashkent midnight (19:00 UTC)
    `${t('2026-01-01T10:00:00Z')}|${t('2026-01-01T11:00:00Z')}|eth0|1`,   // too old
  ].join('\n') + '\n');
  const { publicStatus } = await import('../server/src/statuspage.js');
  const s = publicStatus(now);
  assert.equal(s.days.length, 30);
  assert.equal(s.breaks, 2);
  assert.equal(s.minutes, 60);
  assert.equal(s.days.find((d) => d.date === '2026-12-05').minutes, 30);
  assert.equal(s.days.find((d) => d.date === '2026-12-06').minutes, 10);
  assert.equal(s.days.find((d) => d.date === '2026-12-07').minutes, 20);
  assert.ok(s.uptime > 99.8 && s.uptime < 99.9);
  assert.ok(!JSON.stringify(s).includes('eth0'));
});

test('public status: no folder is a clean month', async () => {
  process.env.NETCTL_DIR = path.join(os.tmpdir(), 'nope-' + Date.now());
  const { publicStatus } = await import('../server/src/statuspage.js?x=1');
  const s = publicStatus();
  assert.equal(s.uptime, 100);
  assert.equal(s.breaks, 0);
});

test('the page and its data are open without an account', async () => {
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const PORT = 21974, BASE = `http://127.0.0.1:${PORT}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st2-'));
  fs.writeFileSync(path.join(dir, 'outages.log'), `${Date.now() - 3600000}|${Date.now() - 3000000}|eth0|1\n`);
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'st2d-')), NETCTL_DIR: dir };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  const server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  try {
    for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
    const page = await fetch(`${BASE}/status`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /status\.js/);
    const css = await fetch(`${BASE}/status.css`); assert.equal(css.status, 200);
    const js = await fetch(`${BASE}/js/status.js`); assert.equal(js.status, 200);
    const d = await fetch(`${BASE}/api/public-status`).then((r) => r.json());
    assert.equal(d.days.length, 30);
    assert.equal(d.breaks, 1);
    assert.equal(d.minutes, 10);
  } finally { server.kill(); }
});
