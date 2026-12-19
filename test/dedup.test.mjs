// The same file kept once: twins become hard links to the oldest copy, every file stays readable, deleting one leaves the others.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = `
import fs from 'node:fs';
import { q, migrate } from './server/src/db.js';
import { filePath } from './server/src/files.js';
import { dedupSize, dedupTotals, relink } from './server/src/dedup.js';
migrate();
fs.mkdirSync(filePath(''), { recursive: true });
q.run("INSERT INTO users (id, phone, name, last_seen, created_at) VALUES (1, '+998900000001', 'A', 1, 1)");
const add = (id, body, at) => { fs.writeFileSync(filePath(id), body); q.run("INSERT INTO files (id, owner_id, name, mime, size, created_at) VALUES (?, 1, 'x.bin', 'application/octet-stream', ?, ?)", id, Buffer.byteLength(body), at); };
add('a1', 'same bytes here!', 1000);
add('a2', 'same bytes here!', 2000);
add('a3', 'same bytes here!', 3000);
add('b1', 'other bytes here', 1500);      // the same size, other content
add('young', 'same bytes here!', Date.now());   // just sent: left alone
const out = {};
out.read = await dedupSize(16);
const ino = (id) => fs.statSync(filePath(id)).ino;
out.linked = ino('a1') === ino('a2') && ino('a1') === ino('a3');
out.otherAlone = ino('b1') !== ino('a1');
out.youngAlone = ino('young') !== ino('a1');
out.nlink = fs.statSync(filePath('a1')).nlink;
out.content = ['a1', 'a2', 'a3', 'b1'].map((id) => fs.readFileSync(filePath(id), 'utf8'));
out.totals = dedupTotals();
out.again = await dedupSize(16);           // nothing new to read
fs.rmSync(filePath('a1'));                 // one file goes: the others stay
out.afterDelete = fs.readFileSync(filePath('a2'), 'utf8');
out.relinkSame = relink(filePath('a2'), filePath('a3'));
console.log(JSON.stringify(out));
process.exitCode = 0;
`;

test('twins become one file on the disk, nothing else changes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-dd-'));
  const env = { ...process.env, NODE_ENV: 'development', DATA_DIR: dir, LOG_LEVEL: 'error' };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(o.read, 64, 'the four old files are read, the one just sent is not');
  assert.equal(o.linked, true, 'the three twins are one file');
  assert.equal(o.otherAlone, true, 'same size, other content: not touched');
  assert.equal(o.youngAlone, true, 'a file just sent is left alone');
  assert.equal(o.nlink, 3);
  assert.deepEqual(o.content, ['same bytes here!', 'same bytes here!', 'same bytes here!', 'other bytes here']);
  assert.deepEqual(o.totals, { files: 2, bytes: 32 });
  assert.equal(o.again, 0, 'nothing is read twice');
  assert.equal(o.afterDelete, 'same bytes here!', 'deleting one keeps the others');
  assert.equal(o.relinkSame, 0);
});
