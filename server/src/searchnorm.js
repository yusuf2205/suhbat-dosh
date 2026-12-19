// The second search index (msg_nfts, one alphabet: see shared/search-norm.js and migration 069). New and changed messages reach it through
// triggers; the old ones are copied here in small pieces in the background, so the server never stops for it. Until a piece is copied the
// old index (msg_fts) answers for it: notCopied() says which messages those are.
import { q, tx } from './db.js';
import { log } from './util.js';

const KEY = 'nfts_cursor';
const DONE = 'nfts_done';
const PIECE = 2000;
let cursor = 0;
let done = false;
let timer = null;

const getSetting = (k) => { try { return q.get('SELECT value FROM settings WHERE key = ?', k)?.value; } catch { return undefined; } };
const setSetting = (k, v) => q.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, String(v));

/** The messages with a number in (from, to] are not in the new index yet: the old one answers for them. null when there are none. */
export function notCopied() {
  if (done) return null;
  const base = Number(getSetting('nfts_base')) || 0;
  return cursor >= base ? null : { from: cursor, to: base };
}

function load() {
  done = getSetting(DONE) === '1';
  cursor = Number(getSetting(KEY)) || 0;
}

/** One piece: the messages after the cursor, the number of them copied (0 when there is nothing left). */
export function copyPiece(size = PIECE) {
  const rows = q.all("SELECT id FROM messages WHERE id > ? AND kind NOT IN ('secret', 'call') ORDER BY id LIMIT ?", cursor, size);
  const last = q.get('SELECT MAX(id) AS n FROM messages')?.n || 0;
  if (!rows.length) { cursor = last; return 0; }
  const from = rows[0].id;
  const to = rows[rows.length - 1].id;
  tx(() => {
    // the triggers may already have put a newer message there: it is taken out and written again, so none is doubled
    q.run('DELETE FROM msg_nfts WHERE rowid BETWEEN ? AND ?', from, to);
    q.run(
      `INSERT INTO msg_nfts (rowid, body)
       SELECT m.id, nrm(TRIM(COALESCE(m.text, '') || ' ' || COALESCE(t.text, '') || ' ' || COALESCE(f.name, '')))
       FROM messages m
       LEFT JOIN transcripts t ON t.message_id = m.id AND t.status = 'done'
       LEFT JOIN files f ON f.id = m.file_id
       WHERE m.id BETWEEN ? AND ? AND m.kind NOT IN ('secret', 'call')`,
      from, to,
    );
    setSetting(KEY, to);
  });
  cursor = to;
  return rows.length;
}

/** Called once after the start: copies piece by piece with a pause between them, so the chats do not feel it. */
export function startSearchNorm() {
  load();
  if (done) return;
  const step = () => {
    timer = null;
    try {
      if (copyPiece() === 0) { done = true; setSetting(DONE, 1); log('info', 'search index in one alphabet is complete'); return; }
    } catch (e) { log('warn', 'search index copy failed, will try again', { err: e.message }); timer = setTimeout(step, 60_000); timer.unref?.(); return; }
    timer = setTimeout(step, 80);
    timer.unref?.();
  };
  timer = setTimeout(step, 8000);
  timer.unref?.();
}

/** For the tests: the copy of everything that is there, at once. */
export function copyAllNow() {
  load();
  while (copyPiece(5000) > 0);
  done = true;
  setSetting(DONE, 1);
}
