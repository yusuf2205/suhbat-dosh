// "Ознакомлен": the author of an announcement (or a chat admin) asks the readers to confirm it. Each reader gets a button;
// the author sees who has confirmed, who has not, and can remind those who have not.
import express from 'express';
import { q } from './db.js';
import { EVENTS } from '../../shared/contracts.js';
import { HttpError, int, now, rateLimit } from './util.js';
import { emit } from './realtime.js';
import { ackAskedIds as askedIds, chatOut, getMessage, isAdmin, isEncrypted, memberIds, messageOut, requireMember } from './service.js';
import { serviceMessage } from './notify.js';

export const acks = express.Router();

const clip = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

const push = (id) => {
  const m = getMessage(id);
  const out = messageOut(m);
  emit(memberIds(m.chat_id), { type: EVENTS.MESSAGE_UPDATE, message: out });
  return out;
};

function load(req) {
  const m = q.get('SELECT * FROM messages WHERE id = ?', int(req.params.id, 'id'));
  if (!m) throw new HttpError(404, 'not_found');
  const me = requireMember(m.chat_id, req.user.id);
  return { m, me, manager: m.sender_id === req.user.id || isAdmin(me) };
}

/** Turn the request on or off: the author or a chat admin; not in secret chats, nor in chats mirrored from Telegram. */
acks.post('/messages/:id/ack-request', (req, res) => {
  const { m, manager } = load(req);
  if (!manager) throw new HttpError(403, 'forbidden');
  const chat = q.get('SELECT * FROM chats WHERE id = ?', m.chat_id);
  if (isEncrypted(m.chat_id) || chat.imported_from === 'tgbridge' || m.thread_of) throw new HttpError(400, 'ack_unavailable');
  if (!['text', 'image', 'video', 'file', 'voice', 'audio'].includes(m.kind)) throw new HttpError(400, 'ack_unavailable');
  const on = req.body?.on !== false;
  q.run('UPDATE messages SET need_ack = ? WHERE id = ?', on ? 1 : 0, m.id);
  res.json({ message: push(m.id) });
});

acks.post('/messages/:id/ack', (req, res) => {
  const { m } = load(req);
  if (!m.need_ack) throw new HttpError(400, 'ack_unavailable');
  if (m.sender_id === req.user.id) throw new HttpError(400, 'ack_own');
  q.run('INSERT OR IGNORE INTO message_acks (message_id, user_id, at) VALUES (?,?,?)', m.id, req.user.id, now());
  res.json({ message: push(m.id) });
});

/** Who has confirmed and who has not: for the author and chat admins. */
acks.get('/messages/:id/acks', (req, res) => {
  const { m, manager } = load(req);
  if (!manager) throw new HttpError(403, 'forbidden');
  const asked = askedIds(m);
  const at = new Map(q.all('SELECT user_id, at FROM message_acks WHERE message_id = ?', m.id).map((r) => [r.user_id, r.at]));
  const name = (id) => q.get('SELECT name FROM users WHERE id = ?', id)?.name || '';
  res.json({
    acked: asked.filter((id) => at.has(id)).map((id) => ({ user_id: id, name: name(id), at: at.get(id) })).sort((a, b) => a.at - b.at),
    pending: asked.filter((id) => !at.has(id)).map((id) => ({ user_id: id, name: name(id) })),
  });
});

/** A personal reminder to everyone who has not confirmed yet (at most once in 30 minutes for one message). */
acks.post('/messages/:id/ack-nudge', (req, res) => {
  const { m, manager } = load(req);
  if (!manager) throw new HttpError(403, 'forbidden');
  if (!m.need_ack) throw new HttpError(400, 'ack_unavailable');
  if (!rateLimit(`acknudge:${m.id}`, 1, 30 * 60_000)) throw new HttpError(429, 'slow_down');
  const done = new Set(q.all('SELECT user_id FROM message_acks WHERE message_id = ?', m.id).map((r) => r.user_id));
  const chat = chatOut(m.chat_id, req.user.id);
  const text = `подтвердите, что ознакомились${chat?.title ? ` (${chat.title})` : ''}: «${clip(m.text, 120) || '…'}»`;
  let sent = 0;
  for (const id of askedIds(m)) {
    if (done.has(id)) continue;
    serviceMessage(id, `⏰ Напоминание: ${text}`);
    sent++;
  }
  res.json({ sent });
});
