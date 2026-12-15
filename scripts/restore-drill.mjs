// A real restore drill: take the newest snapshot (db-*.db), copy it into a scratch folder the way a restore would,
// open the copy and check that it is whole and recent, and that the files it points at are on the disk.
// Nothing live is touched: the copy is read only and deleted at the end.
// Usage: node scripts/restore-drill.mjs [snapshot.db]    (default: the newest in BACKUP_DIR)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const root = path.resolve(process.env.BACKUP_DIR || (fs.existsSync('/backups') ? '/backups' : './backups'));
const dataDir = path.resolve(process.env.DATA_DIR || './data');
const here = path.dirname(fileURLToPath(import.meta.url));
let snap = process.argv[2];
if (!snap) {
  const all = fs.existsSync(root) ? fs.readdirSync(root).filter((n) => /^db-\d{4}-\d\d-\d\dT[\d-]+-\w+\.db$/.test(n)).sort() : [];
  if (!all.length) { console.error('no snapshots in', root); process.exit(1); }
  snap = path.join(root, all.at(-1));
}
const problems = [];
const t0 = Date.now();
const work = fs.mkdtempSync(path.join(process.env.DRILL_TMP || os.tmpdir(), 'restore-drill-'));
try {
  const copy = path.join(work, 'suhbat.db');
  fs.copyFileSync(snap, copy);
  const copyMs = Date.now() - t0;
  let db = null;
  let users = null; let messages = null; let ageH = null; let checked = 0; let since = 0; let notes = [];
  try {
  db = new DatabaseSync(copy, { readOnly: true });
  const one = (sql) => Object.values(db.prepare(sql).get() || {})[0];
  const ic = one('PRAGMA integrity_check');
  if (ic !== 'ok') problems.push(`integrity_check: ${ic}`);
  const fk = db.prepare('PRAGMA foreign_key_check').all().length;
  if (fk) problems.push(`${fk} foreign key violations`);
  users = one('SELECT COUNT(*) FROM users');
  messages = one('SELECT COUNT(*) FROM messages');
  const lastMsg = one('SELECT MAX(created_at) FROM messages');
  ageH = lastMsg ? (Date.now() - lastMsg) / 3_600_000 : null;
  // every migration the program knows must be in the copy, or the copy is from an older program
  const have = new Set(db.prepare('SELECT name FROM schema_migrations').all().map((r) => r.name));
  const mig = path.resolve(here, '../server/migrations');
  const known = fs.existsSync(mig) ? fs.readdirSync(mig).filter((f) => f.endsWith('.sql')) : [];
  const missing = known.filter((f) => !have.has(f));
  notes = missing.length ? [`newer than the snapshot, run on start by themselves: ${missing.join(', ')}`] : [];
  // the files: a sample of the newest, they must be on the disk with the same size
  const filesDir = path.join(dataDir, 'files');
  // a file the live database no longer has was replaced or deleted after the snapshot was taken: that is not a loss
  let live = null;
  try { const lf = path.join(path.resolve(process.env.DB_DIR || dataDir), 'suhbat.db'); if (fs.existsSync(lf)) live = new DatabaseSync(lf, { readOnly: true }); } catch { /* no live database to compare with */ }
  let bad = 0;
  if (fs.existsSync(filesDir)) {
    for (const f of db.prepare('SELECT id, size FROM files ORDER BY rowid DESC LIMIT 300').all()) {
      checked += 1;
      const p = path.join(filesDir, f.id);
      if (!fs.existsSync(p) || fs.statSync(p).size !== f.size) {
        if (live && !live.prepare('SELECT 1 FROM files WHERE id = ? AND size = ?').get(f.id, f.size)) since += 1; else bad += 1;
      }
    }
  }
  live?.close();
  if (bad) problems.push(`${bad} of the ${checked} newest files are missing or of another size`);
  } catch (e) { problems.push(`the copy cannot be read: ${String(e.message).slice(0, 160)}`); } finally { try { db?.close(); } catch { /* closed */ } }
  const out = { snapshot: path.basename(snap), size_mb: Math.round(fs.statSync(snap).size / 1048576), users, messages, last_message_hours_ago: ageH === null ? null : Math.round(ageH * 10) / 10, files_checked: checked, replaced_since_snapshot: since, copy_seconds: Math.round(copyMs / 100) / 10, total_seconds: Math.round((Date.now() - t0) / 100) / 10 };
  if (problems.length) { console.error('NOT clean:', JSON.stringify(out), '\n - ' + problems.join('\n - ')); process.exitCode = 1; }
  else console.log('restore drill passed:', JSON.stringify(out), notes.length ? `\n note: ${notes.join('; ')}` : '');
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
