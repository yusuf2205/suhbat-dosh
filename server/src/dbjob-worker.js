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
  } else if (op === 'embcopy') {
    // main -> embeddings.db, in small steps so that the messenger's own writes are not held up
    const w = new DatabaseSync(args.live);
    try {
      w.exec('PRAGMA busy_timeout = 30000');
      w.exec(`ATTACH DATABASE '${args.emb.replace(/'/g, "''")}' AS emb`);
      w.exec('PRAGMA emb.journal_mode = WAL');
      w.exec('CREATE TABLE IF NOT EXISTS emb.embeddings (message_id INTEGER PRIMARY KEY, vec BLOB NOT NULL)');
      if (args.catchup) {
        w.exec('INSERT OR IGNORE INTO emb.embeddings SELECT message_id, vec FROM main.embeddings m WHERE NOT EXISTS (SELECT 1 FROM emb.embeddings e WHERE e.message_id = m.message_id)');
      } else {
        const sel = w.prepare('SELECT message_id, vec FROM main.embeddings WHERE message_id > ? ORDER BY message_id LIMIT 1500');
        const ins = w.prepare('INSERT OR IGNORE INTO emb.embeddings (message_id, vec) VALUES (?, ?)');
        let last = args.last || 0;
        let moved = 0;
        for (;;) {
          const rows = sel.all(last);
          if (!rows.length) break;
          w.exec('BEGIN IMMEDIATE');
          for (const r of rows) ins.run(r.message_id, r.vec);
          w.exec('COMMIT');
          last = rows[rows.length - 1].message_id;
          moved += rows.length;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);   // a short breath between the steps
        }
        out = { moved };
      }
      out = out || {};
      out.count = w.prepare('SELECT COUNT(*) AS n FROM emb.embeddings').get().n;
    } finally { w.close(); }
  } else if (op === 'embdrop') {
    const w = new DatabaseSync(args.live);
    try { w.exec('PRAGMA busy_timeout = 60000'); w.exec('DROP TABLE IF EXISTS main.embeddings'); } finally { w.close(); }
    out = {};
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
