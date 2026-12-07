// "People from your phone book": the phone sends the numbers of its contacts, the server answers with the ones who have an account here.
// The numbers are only compared, never stored or written to the log.
import express from 'express';
import { q } from './db.js';
import { HttpError, rateLimit } from './util.js';
import { publicUser } from './service.js';

export const phonebook = express.Router();

const E164 = /^\+[1-9]\d{7,14}$/;

phonebook.post('/contacts/match', (req, res) => {
  if (!rateLimit(`pbook:${req.user.id}`, 6, 3_600_000)) throw new HttpError(429, 'too_many_requests');
  const list = Array.isArray(req.body?.phones) ? req.body.phones : null;
  if (!list || list.length > 5000) throw new HttpError(400, 'invalid_input');
  const phones = [...new Set(list.map((p) => String(p ?? '')).filter((p) => E164.test(p)))];
  const found = [];
  for (let i = 0; i < phones.length; i += 400) {
    const part = phones.slice(i, i + 400);
    const rows = q.all(
      `SELECT * FROM users u WHERE u.phone IN (${part.map(() => '?').join(',')}) AND u.id != ? AND u.banned_at IS NULL AND u.is_bot = 0
         AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.user_id = u.id AND b.blocked_id = ?)`,
      ...part, req.user.id, req.user.id,
    );
    for (const u of rows) found.push({ phone: u.phone, user: publicUser(u, req.user.id) });
  }
  res.json({ matches: found });
});
