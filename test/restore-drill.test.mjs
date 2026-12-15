import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-drill-'));
process.env.DATA_DIR = dir;
process.env.BACKUP_DIR = path.join(dir, 'backups');
process.env.LOG_LEVEL = 'error';
fs.mkdirSync(process.env.BACKUP_DIR, { recursive: true });
const { drillDue, drillMessage, runDrill } = await import('../server/src/ops.js');

test('the weekly drill is due after a week, once, and not while the machine is busy', () => {
  const W = 168 * 3600_000;
  assert.equal(drillDue({ last: 0, at: W, load: 0.1 }), true);
  assert.equal(drillDue({ last: W, at: W + 3600_000, load: 0.1 }), false);
  assert.equal(drillDue({ last: 0, at: W, load: 0.1, running: true }), false);
  assert.equal(drillDue({ last: 0, at: W, load: 0.9 }), false);
});

test('the message tells good and bad plainly', () => {
  assert.match(drillMessage({ ok: true, snapshot: 'db-1.db', users: 3, messages: 9, total_seconds: 120 }), /✅.*db-1\.db.*3 польз/);
  assert.match(drillMessage({ ok: false, snapshot: 'db-1.db', problems: ['integrity_check: bad'] }), /⚠️.*НЕ прошла.*integrity_check/);
});

test('a good snapshot passes the drill and a broken one fails it, with nothing left behind', { timeout: 60_000 }, async () => {
  const good = path.join(process.env.BACKUP_DIR, 'db-2026-12-15T10-00-00-auto.db');
  const db = new DatabaseSync(good);
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY); CREATE TABLE messages (id INTEGER PRIMARY KEY, created_at INTEGER);
    CREATE TABLE files (id TEXT PRIMARY KEY, size INTEGER); CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER);
    INSERT INTO users VALUES (1); INSERT INTO messages VALUES (1, ${Date.now()});`);
  db.close();
  const ok = await runDrill();
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.users, 1);
  assert.equal(ok.snapshot, 'db-2026-12-15T10-00-00-auto.db');
  // a newer snapshot that is garbage
  fs.writeFileSync(path.join(process.env.BACKUP_DIR, 'db-2026-12-16T10-00-00-auto.db'), Buffer.alloc(8192, 7));
  const bad = await runDrill();
  assert.equal(bad.ok, false);
  assert.ok(bad.problems.length);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('restore-drill-')), []);
});
