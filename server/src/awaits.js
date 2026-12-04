// "Жду ответа": a private mark on one's own message. If nobody answers by the chosen time, a reminder comes, and the
// message is listed in "Сводка дня" and in Tasks. An answer closes the mark by itself: in a one-to-one chat (also a
// mirrored Telegram one) any later message from the other side, in a group a reply to this very message.
import express from 'express';
import { q } from './db.js';
import { HttpError, int, now, rateLimit } from './util.js';
import { chatOut, isEncrypted, requireMember } from './service.js';

export const awaits = express.Router();

const DAY = 86400_000;
const clip = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

/** One-to-one: a direct chat, or a mirrored Telegram chat with one person. */
function oneToOne(chatId) {
  const c = q.get('SELECT type, imported_from FROM chats WHERE id = ?', chatId);
  if (!c) return false;
  if (c.type === 'direct') return true;
  return c.imported_from === 'tgbridge' && !!q.get("SELECT 1 AS x FROM tg_chats WHERE chat_id = ? AND kind = 'user'", chatId);
}

/** The first answer to this mark, or null. */
function answerOf(a) {
  const others = '(sender_id IS NULL OR sender_id != ?) AND tg_deleted = 0 AND thread_of IS NULL';
  const row = oneToOne(a.chat_id)
    ? q.get(`SELECT created_at FROM messages WHERE chat_id = ? AND id != ? AND created_at >= ? AND ${others} ORDER BY created_at LIMIT 1`, a.chat_id, a.message_id, a.since, a.user_id)
    : q.get(`SELECT created_at FROM messages WHERE chat_id = ? AND reply_to = ? AND created_at >= ? AND ${others} ORDER BY created_at LIMIT 1`, a.chat_id, a.message_id, a.since, a.user_id);
  return row ? row.created_at : null;
}

/** Brings the answered mark up to date; true when it has an answer now. */
export function settleAwait(a) {
  if (a.answered_at) return true;
  const at = answerOf(a);
  if (!at) return false;
  q.run('UPDATE awaits SET answered_at = ? WHERE id = ?', at, a.id);
  q.run('DELETE FROM scheduled WHERE ref = ?', `await:${a.id}`);
  a.answered_at = at;
  return true;
}

function syncReminder(a) {
  const ref = `await:${a.id}`;
  q.run('DELETE FROM scheduled WHERE ref = ?', ref);
  if (a.answered_at || a.due_at <= now()) return;
  const chat = chatOut(a.chat_id, a.user_id);
  const name = chat?.peer?.name || chat?.title || '';
  const text = clip(q.get('SELECT text FROM messages WHERE id = ?', a.message_id)?.text, 80);
  q.run("INSERT INTO scheduled (user_id, chat_id, kind, text, send_at, created_at, ref) VALUES (?,?,'reminder',?,?,?,?)",
    a.user_id, a.chat_id, `нет ответа${name ? ` в «${name}»` : ''}${text ? `: «${text}»` : ''}`, a.due_at, now(), ref);
}

/** Before a reminder is sent: false when the person has answered in the meantime (the reminder is then dropped). */
export function awaitStillOpen(ref) {
  const id = Number(String(ref).slice('await:'.length));
  const a = q.get('SELECT * FROM awaits WHERE id = ?', id);
  return !!a && !settleAwait(a);
}

export function awaitOut(a) {
  const chat = chatOut(a.chat_id, a.user_id);
  return {
    id: a.id, chat_id: a.chat_id, message_id: a.message_id, due_at: a.due_at, answered_at: a.answered_at || null, created_at: a.created_at,
    chat_title: chat?.peer?.name || chat?.title || '', text: clip(q.get('SELECT text, kind FROM messages WHERE id = ?', a.message_id)?.text, 120),
  };
}

/** My marks: open ones, and those answered in the last week (so the chip can say "answered"). */
export function myAwaits(uid) {
  q.run('DELETE FROM awaits WHERE user_id = ? AND answered_at IS NOT NULL AND answered_at < ?', uid, now() - 7 * DAY);
  const rows = q.all(
    `SELECT a.* FROM awaits a JOIN members mb ON mb.chat_id = a.chat_id AND mb.user_id = a.user_id AND mb.banned = 0
     WHERE a.user_id = ? ORDER BY a.due_at LIMIT 300`, uid);
  for (const a of rows) settleAwait(a);
  return rows;
}

awaits.post('/messages/:id/await', (req, res) => {
  const mid = int(req.params.id, 'id');
  const m = q.get('SELECT * FROM messages WHERE id = ?', mid);
  if (!m) throw new HttpError(404, 'not_found');
  requireMember(m.chat_id, req.user.id);
  if (m.sender_id !== req.user.id) throw new HttpError(403, 'forbidden');
  if (isEncrypted(m.chat_id)) throw new HttpError(403, 'secret_no_tasks');
  if (!rateLimit(`await:${req.user.id}`, 60, 60_000)) throw new HttpError(429, 'slow_down');
  const due = Number(req.body?.due_at);
  if (!Number.isFinite(due) || due < now() - 60_000 || due > now() + 365 * DAY) throw new HttpError(400, 'invalid_time');
  q.run(
    `INSERT INTO awaits (user_id, chat_id, message_id, due_at, since, created_at) VALUES (?,?,?,?,?,?)
     ON CONFLICT (user_id, message_id) DO UPDATE SET due_at = excluded.due_at,
       since = CASE WHEN answered_at IS NULL THEN since ELSE excluded.created_at END, answered_at = NULL`,
    req.user.id, m.chat_id, m.id, Math.round(due), m.created_at, now());
  const a = q.get('SELECT * FROM awaits WHERE user_id = ? AND message_id = ?', req.user.id, m.id);
  syncReminder(a);
  res.status(201).json({ await: awaitOut(a) });
});

awaits.delete('/messages/:id/await', (req, res) => {
  const mid = int(req.params.id, 'id');
  const a = q.get('SELECT * FROM awaits WHERE user_id = ? AND message_id = ?', req.user.id, mid);
  if (a) {
    q.run('DELETE FROM scheduled WHERE ref = ?', `await:${a.id}`);
    q.run('DELETE FROM awaits WHERE id = ?', a.id);
  }
  res.json({ ok: true });
});

awaits.get('/awaits', (req, res) => res.json({ awaits: myAwaits(req.user.id).map(awaitOut) }));
