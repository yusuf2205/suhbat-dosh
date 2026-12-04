// After a reboot the network may not be up: one saved session that cannot connect must not stop the others, and is tried again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = { ...process.env, ...(process.env.TGBRIDGE_PYPATH ? { PYTHONPATH: process.env.TGBRIDGE_PYPATH } : {}) };
const havePy = spawnSync('python', ['-c', 'import aiohttp, cryptography'], { env }).status === 0;

test('bridge: saved sessions connect each on its own and are tried again', { skip: !havePy && 'python with aiohttp is not here' }, () => {
  const r = spawnSync('python', ['test/bridge_start.py'], { cwd: root, env, encoding: 'utf8', timeout: 90_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /PASS: bridge start test/);
});
