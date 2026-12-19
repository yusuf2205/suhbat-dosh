// The same file in many chats (a video forwarded to five chats, the history of a mirrored Telegram chat) takes the room of one copy.
// Nothing in the code that stores or serves files changes: a twin is replaced by a hard link to the first copy, so every file keeps its own name
// and its own place, deleting one of them frees nothing until the last one goes, and the disk keeps the bytes once.
// Only the files that share their size with another file are read (a file with a size of its own has no twin), a little at a time.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { q } from './db.js';
import { filePath } from './files.js';
import { log } from './util.js';

const YOUNG_MS = 15 * 60_000;      // a file that is still being written or has just been sent is left alone
const RATE = 40 * 1024 * 1024;     // about this many bytes a second are read: the disk has other work
export const dedupState = { running: false, files: 0, bytes: 0, last: 0 };

const getSetting = (k) => { try { return q.get('SELECT value FROM settings WHERE key = ?', k)?.value; } catch { return undefined; } };
const setSetting = (k, v) => q.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, String(v));
const pause = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });

/** The totals kept over restarts: files replaced by links and the room they gave back. */
export function dedupTotals() {
  return { files: Number(getSetting('dedup_files')) || 0, bytes: Number(getSetting('dedup_bytes')) || 0 };
}

function hashFile(p) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(p).on('data', (c) => h.update(c)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

/** Puts a link to `master` in the place of `dest` (the swap is one rename: a reader sees the old file or the new one, never none). */
export function relink(master, dest) {
  const a = fs.statSync(master);
  const b = fs.statSync(dest);
  if (a.ino && a.ino === b.ino && a.dev === b.dev) return 0;    // already one file
  if (a.size !== b.size) return 0;
  const tmp = `${dest}.dd${process.pid}`;
  try {
    fs.linkSync(master, tmp);
    fs.renameSync(tmp, dest);
  } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* nothing */ } throw e; }
  return b.nlink === 1 ? b.size : 0;
}

/** One size: hashes what is not hashed yet and links the twins to the oldest copy. Returns the bytes read (0: nothing was left to do). */
export async function dedupSize(size) {
  const rows = q.all('SELECT id, sha256, created_at FROM files WHERE size = ? ORDER BY created_at, id', size);
  let read = 0;
  for (const r of rows) {
    if (r.sha256 !== null) continue;
    let sum = '';
    try {
      if (Date.now() - r.created_at < YOUNG_MS) continue;
      sum = await hashFile(filePath(r.id));
      read += size;
    } catch { sum = ''; }    // the file is not on the disk: the check of the files reports it; here it only does not count
    q.run('UPDATE files SET sha256 = ? WHERE id = ?', sum, r.id);
    r.sha256 = sum;
  }
  const master = new Map();    // hash -> the first file that has it
  for (const r of rows) {
    if (!r.sha256) continue;
    const m = master.get(r.sha256);
    if (!m) { master.set(r.sha256, r.id); continue; }
    try {
      const saved = relink(filePath(m), filePath(r.id));
      if (saved) {
        dedupState.files += 1; dedupState.bytes += saved;
        setSetting('dedup_files', dedupTotals().files + 1);
        setSetting('dedup_bytes', dedupTotals().bytes + saved);
      }
    } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'EMLINK') log('warn', 'dedup link failed', { err: e.message }); }
  }
  return read;
}

/** The next size that has twins and a file not yet looked at (null: nothing to do now). The biggest first: that is where the room comes back. */
function nextSize() {
  return q.get(
    `SELECT f.size FROM files f
     WHERE f.sha256 IS NULL AND f.size > 0 AND f.created_at < ?
       AND EXISTS (SELECT 1 FROM files g WHERE g.size = f.size AND g.id != f.id)
     ORDER BY f.size DESC LIMIT 1`, Date.now() - YOUNG_MS)?.size ?? null;
}

export function startDedup() {
  if (process.env.DEDUP === 'off') return;
  const step = async () => {
    let wait = 5 * 60_000;     // nothing to do: look again in five minutes
    try {
      const size = nextSize();
      if (size !== null) {
        dedupState.running = true;
        const read = await dedupSize(size);
        wait = Math.max(150, Math.round((read / RATE) * 1000));
      } else dedupState.running = false;
      dedupState.last = Date.now();
    } catch (e) { log('warn', 'dedup step failed', { err: e.message }); wait = 60_000; }
    await pause(wait);
    step();
  };
  setTimeout(step, 30_000).unref?.();
}
