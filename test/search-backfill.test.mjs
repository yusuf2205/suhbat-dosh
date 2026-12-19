// The old messages are copied into the new (one alphabet) index in pieces; until then the old index answers for them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = `
import { q, migrate } from './server/src/db.js';
import { copyPiece, notCopied, copyAllNow } from './server/src/searchnorm.js';
import { textCondition } from './server/src/search.js';
migrate();
q.run("INSERT INTO users (id, phone, name, last_seen, created_at) VALUES (1, '+998900000001', 'A', 1, 1)");
q.run("INSERT INTO chats (id, type, last_message_at, created_at) VALUES (1, 'direct', 1, 1)");
for (let i = 1; i <= 7; i++) q.run("INSERT INTO messages (id, chat_id, sender_id, kind, text, created_at) VALUES (?, 1, 1, 'text', ?, ?)", i, i % 2 ? 'Шариф ' + i : 'privet ' + i, i);
// pretend they are old ones: not in the new index, and the base says they were there before
q.run('DELETE FROM msg_nfts');
q.run("UPDATE settings SET value = '7' WHERE key = 'nfts_base'");
const find = (term) => { const c = textCondition(term); return q.all('SELECT m.id FROM messages m WHERE ' + c.sql + ' ORDER BY m.id', ...c.args).map((r) => r.id); };
const out = {};
out.before = notCopied();
out.oldWords = find('Шариф');           // the old index answers (the words as typed)
out.oldOtherAlphabet = find('Sharif');  // not yet: the old index knows only the words as typed
copyPiece(3);
out.afterPiece = notCopied();
copyPiece(3);
copyAllNow();
out.after = notCopied();
out.newOther = find('Sharif');
out.layout = find('Ifhba');
out.count = q.get('SELECT COUNT(*) AS n FROM msg_nfts').n;
console.log(JSON.stringify(out));
process.exitCode = 0;
`;

test('the copy goes by pieces and the search answers all the time', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-bf-'));
  const env = { ...process.env, NODE_ENV: 'development', DATA_DIR: dir, LOG_LEVEL: 'error' };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.deepEqual(o.before, { from: 0, to: 7 });
  assert.deepEqual(o.oldWords, [1, 3, 5, 7]);
  assert.deepEqual(o.oldOtherAlphabet, [], 'before the copy the other alphabet is not found');
  assert.deepEqual(o.afterPiece, { from: 3, to: 7 });
  assert.equal(o.after, null);
  assert.deepEqual(o.newOther, [1, 3, 5, 7]);
  assert.deepEqual(o.layout, [1, 3, 5, 7]);
  assert.equal(o.count, 7);
});
