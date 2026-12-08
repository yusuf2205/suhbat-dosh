// Runs inside a worker thread: the heavy database jobs (a snapshot of several GB, an integrity check of it) live here,
// so the messenger's own event loop never stands still while they run.
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';

const { op, args } = workerData;
const TYPE_OF_CHAT = "CASE WHEN c.imported_from = 'tgbridge' AND tgk.kind = 'user' THEN 'direct' WHEN c.imported_from = 'tgbridge' AND tgk.kind IN ('group', 'channel') THEN tgk.kind ELSE c.type END";
const EXCLUDED = `SELECT f.id FROM files f
     WHERE EXISTS (SELECT 1 FROM messages m WHERE m.file_id = f.id)
       AND NOT EXISTS (SELECT 1 FROM messages m JOIN chats c ON c.id = m.chat_id LEFT JOIN tg_chats tgk ON tgk.chat_id = c.id
                       WHERE m.file_id = f.id AND ${TYPE_OF_CHAT} IN ('direct', 'group') AND NOT (COALESCE(c.imported_from, '') = 'tgbridge' AND m.kind = 'video'))`;
const integrity = (t) => Object.values(t.prepare('PRAGMA integrity_check').get())[0];

try {
  let out;
  if (op === 'snapshot') {
    // the live file is opened read-only: a consistent copy is made while the server keeps writing (WAL)
    const live = new DatabaseSync(args.live, { readOnly: true });
    try { live.exec(`VACUUM INTO '${args.dest.replace(/'/g, "''")}'`); } finally { live.close(); }
    const t = new DatabaseSync(args.dest, { readOnly: true });
    try { out = { integrity: integrity(t) }; } finally { t.close(); }
  } else if (op === 'excluded') {
    const live = new DatabaseSync(args.live, { readOnly: true });
    try { out = live.prepare(EXCLUDED).all().map((r) => r.id); } finally { live.close(); }
  } else if (op === 'inspect') {
    const t = new DatabaseSync(args.file, { readOnly: true });
    try {
      out = { integrity: integrity(t), counts: {}, missing: [], newest: null, fileIds: null };
      for (const tb of args.tables) {
        try { out.counts[tb] = t.prepare(`SELECT COUNT(*) AS n FROM ${tb}`).get().n; } catch { out.missing.push(tb); }
      }
      try { out.newest = t.prepare('SELECT MAX(created_at) AS t FROM messages').get().t || null; } catch { /* no table */ }
      if (args.fileIds) { try { out.fileIds = t.prepare('SELECT id FROM files').all().map((r) => r.id); } catch { out.fileIds = null; } }
    } finally { t.close(); }
  } else throw new Error(`unknown job ${op}`);
  parentPort.postMessage({ ok: true, out });
} catch (e) {
  parentPort.postMessage({ ok: false, error: String(e.message || e) });
}
