import { q } from './db.js';
import { now } from './util.js';

/**
 * Like rateLimit() (util.js) but the attempts live in the database, so they survive a restart.
 * Only for the sign-in doors: one small write per attempt is nothing there, and too much for every message.
 */
export function authLimit(key, limit, windowMs) {
  const since = now() - windowMs;
  const n = q.get('SELECT COUNT(*) AS n FROM auth_attempts WHERE key = ? AND at > ?', key, since)?.n || 0;
  if (n >= limit) return false;
  q.run('INSERT INTO auth_attempts (key, at) VALUES (?, ?)', key, now());
  return true;
}

// old attempts are of no use: an hour is longer than any window used
function sweep() {
  try { q.run('DELETE FROM auth_attempts WHERE at < ?', now() - 3600_000); } catch { /* the next sweep */ }
}
sweep();
setInterval(sweep, 10 * 60_000).unref();
