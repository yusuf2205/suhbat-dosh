// Settings that follow the person from device to device. Each setting is kept with the time it was changed; two devices that change different
// settings both win, and for the same setting the later change wins. Other devices hear about a change at once.
import express from 'express';
import { q } from './db.js';
import { EVENTS } from '../../shared/contracts.js';
import { HttpError, now, rateLimit } from './util.js';
import { emit } from './realtime.js';

export const prefsRouter = express.Router();

const KEY_RE = /^[A-Za-z][A-Za-z0-9]{0,31}$/;
const VALUE_MAX = 4096;
const TOTAL_MAX = 96 * 1024;
const readData = (id) => { try { return JSON.parse(q.get('SELECT data FROM user_prefs WHERE user_id = ?', id)?.data || '{}'); } catch { return {}; } };

prefsRouter.get('/prefs', (req, res) => res.json({ prefs: readData(req.user.id) }));

/** { changes: { key: { v, at } } }: what this device changed. Answers with what the server now holds for those keys. */
prefsRouter.put('/prefs', (req, res) => {
  if (!rateLimit(`prefs:${req.user.id}`, 120, 60_000)) throw new HttpError(429, 'slow_down');
  const changes = req.body?.changes;
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new HttpError(400, 'invalid_input');
  const keys = Object.keys(changes);
  if (keys.length > 80) throw new HttpError(400, 'invalid_input');
  const data = readData(req.user.id);
  const applied = {};
  const limit = now() + 86_400_000;   // a clock that runs far ahead cannot hold a setting forever
  for (const k of keys) {
    const c = changes[k];
    if (!KEY_RE.test(k) || !c || typeof c !== 'object') continue;
    const at = Math.min(Number(c.at) || 0, limit);
    const text = JSON.stringify(c.v ?? null);
    if (text.length > VALUE_MAX) continue;
    if (data[k] && data[k].at >= at) continue;   // the server already has a later change
    data[k] = { v: c.v ?? null, at };
    applied[k] = data[k];
  }
  if (JSON.stringify(data).length > TOTAL_MAX) throw new HttpError(413, 'file_too_large');
  if (Object.keys(applied).length) {
    q.run('INSERT INTO user_prefs (user_id, data) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET data = excluded.data', req.user.id, JSON.stringify(data));
    emit([req.user.id], { type: EVENTS.PREFS_UPDATE, prefs: applied });
  }
  const out = {};
  for (const k of keys) if (data[k]) out[k] = data[k];
  res.json({ prefs: out });
});
