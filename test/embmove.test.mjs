// The vectors of the search by meaning are moved to their own file in the background, nothing is lost, and the copies of the main database no longer carry them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const script = `
import { q, migrate, embInit, emb, embMoved } from './server/src/db.js';
import { moveEmbeddings } from './server/src/embmove.js';
import { runDbJob } from './server/src/dbjob.js';
import { config } from './server/src/config.js';
import { getSetting } from './server/src/access.js';
import fs from 'node:fs';
migrate();
embInit();
const before = embMoved();
q.run('PRAGMA foreign_keys = OFF');
const blob = Buffer.alloc(3072, 7);
for (let i = 1; i <= 4000; i += 1) q.run('INSERT INTO main.embeddings (message_id, vec) VALUES (?, ?)', i, blob);
await moveEmbeddings();
const inEmb = q.get('SELECT COUNT(*) AS n FROM emb.embeddings').n;
const mainTable = q.get("SELECT COUNT(*) AS n FROM main.sqlite_master WHERE type = 'table' AND name = 'embeddings'").n;
q.run(\`INSERT OR REPLACE INTO \${emb.table} (message_id, vec) VALUES (?, ?)\`, 9001, blob);
const after = q.get('SELECT COUNT(*) AS n FROM emb.embeddings').n;
const dest = config.dbFile + '.copy';
await runDbJob('snapshot', { live: config.dbFile, dest });
console.log(JSON.stringify({ before, after: embMoved(), inEmb, mainTable, flag: getSetting('emb_moved'), added: after, live: fs.statSync(config.dbFile).size, copy: fs.statSync(dest).size }));
process.exit(0);
`;

test('vectors move to their own file without loss; the main database copy stays small', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-emb-'));
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root, encoding: 'utf8',
    env: { ...process.env, DATA_DIR: dir, NODE_ENV: 'development', LOG_LEVEL: 'error', PORT: '21391', NODE_OPTIONS: '', NODE_TEST_CONTEXT: '' },
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(out.before, false);
  assert.equal(out.after, true);
  assert.equal(out.inEmb, 4000, 'every vector arrived');
  assert.equal(out.mainTable, 0, 'the old table is gone');
  assert.equal(out.flag, '1');
  assert.equal(out.added, 4001, 'new vectors go to the new file');
  assert.ok(out.copy < out.live / 3, 'the copy of the main database does not carry the vectors');
});
