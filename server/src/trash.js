// The trash of deleted messages: what a person deletes is kept for TRASH_DAYS in a place only an administrator sees, and can be put back.
// Not kept: secret chats and view-once messages (the person asked for them to be gone), and timers that delete by themselves.
import { q } from './db.js';
import { EVENTS } from '../../shared/contracts.js';
import { emit } from './realtime.js';
import { HttpError, log, now } from './util.js';
import { chatOut, getMessage, memberIds, messageOut, refreshLastMessage, audit, isEncrypted } from './service.js';
import { removeFile } from './files.js';

export const TRASH_DAYS = Number(process.env.TRASH_DAYS || 30);
const stillUsed = (fileId) => !!(q.get('SELECT 1 AS x FROM messages WHERE file_id = ?', fileId) || q.get('SELECT 1 AS x FROM stickers WHERE file_id = ?', fileId)
  || q.get('SELECT 1 AS x FROM sticker_set_items WHERE file_id = ?', fileId) || q.get('SELECT 1 AS x FROM anim_files WHERE file_id = ?', fileId));

/** Keep the message (and its file) instead of throwing it away. Call it before the row is deleted. Returns true when kept. */
export function trashMessage(m, byUserId) {
  if (!m || m.once || TRASH_DAYS <= 0 || isEncrypted(m.chat_id)) return false;
  let fileId = null; let fileChat = null;
  if (m.file_id && !stillUsedElsewhere(m)) {
    const f = q.get('SELECT chat_id FROM files WHERE id = ?', m.file_id);
    if (f) { fileId = m.file_id; fileChat = f.chat_id; }
  }
  q.run('INSERT OR REPLACE INTO trash (id, chat_id, sender_id, deleted_at, deleted_by, row_json, file_id, file_chat, purge_at) VALUES (?,?,?,?,?,?,?,?,?)',
    m.id, m.chat_id, m.sender_id ?? null, now(), byUserId ?? null, JSON.stringify(m), fileId, fileChat, now() + TRASH_DAYS * 86400_000);
  // a file with no chat is not counted in the quota of its owner: deleting still frees the quota at once
  if (fileId) q.run('UPDATE files SET chat_id = NULL WHERE id = ?', fileId);
  return true;
}
// the file is used by another message too (a forward): it stays where it is and is not touched
const stillUsedElsewhere = (m) => !!(q.get('SELECT 1 AS x FROM messages WHERE file_id = ? AND id != ?', m.file_id, m.id) || q.get('SELECT 1 AS x FROM stickers WHERE file_id = ?', m.file_id)
  || q.get('SELECT 1 AS x FROM sticker_set_items WHERE file_id = ?', m.file_id) || q.get('SELECT 1 AS x FROM anim_files WHERE file_id = ?', m.file_id));
/** Did trashMessage keep the file? Then the caller must not remove it. */
export const keepsFile = (messageId) => !!q.get('SELECT 1 AS x FROM trash WHERE id = ? AND file_id IS NOT NULL', messageId);

/** The kept messages, newest deleted first. Filters: a chat, words in the text, only before a time (the next page). */
export function listTrash({ chatId = null, term = '', before = null, limit = 50 } = {}) {
  const where = []; const args = [];
  if (chatId) { where.push('chat_id = ?'); args.push(chatId); }
  if (before) { where.push('deleted_at < ?'); args.push(before); }
  if (term) { where.push("lc(json_extract(row_json, '$.text')) LIKE ? ESCAPE '\\'"); args.push(`%${term.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`); }
  const rows = q.all(`SELECT id, chat_id, sender_id, deleted_at, deleted_by, row_json, file_id, purge_at FROM trash ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY deleted_at DESC LIMIT ?`, ...args, limit + 1);
  const items = rows.slice(0, limit).map((r) => {
    const m = JSON.parse(r.row_json);
    const f = r.file_id ? q.get('SELECT id, name, size, mime FROM files WHERE id = ?', r.file_id) : null;
    return { id: r.id, chat_id: r.chat_id, sender_id: r.sender_id, import_author: m.import_author || null, deleted_at: r.deleted_at, deleted_by: r.deleted_by, purge_at: r.purge_at, kind: m.kind, text: m.text, sent_at: m.created_at, file: f };
  });
  return { items, more: rows.length > limit };
}
export function trashTotals() {
  const t = q.get('SELECT COUNT(*) AS n, MIN(purge_at) AS next FROM trash');
  const bytes = q.get('SELECT COALESCE(SUM(f.size), 0) AS n FROM trash t JOIN files f ON f.id = t.file_id').n;
  return { count: t.n, bytes, next_purge: t.next };
}

/** Throw one kept message away for good now (and its file, if nothing else uses it). */
export function purgeOne(id, adminId, ip) {
  const t = q.get('SELECT * FROM trash WHERE id = ?', id);
  if (!t) throw new HttpError(404, 'not_found');
  q.run('DELETE FROM trash WHERE id = ?', id);
  if (t.file_id && !stillUsed(t.file_id)) { q.run('DELETE FROM files WHERE id = ?', t.file_id); removeFile(t.file_id); }
  audit(adminId, 'admin.trash_purge', { chat_id: t.chat_id, target_type: 'message', target_id: id, ip, details: { author: t.sender_id } });
}

/** Put a message back where it was, with the same number, and tell the people of the chat. */
export function restoreTrash(id, adminId, ip) {
  const t = q.get('SELECT * FROM trash WHERE id = ?', id);
  if (!t) throw new HttpError(404, 'not_found');
  if (!q.get('SELECT 1 AS x FROM chats WHERE id = ?', t.chat_id)) throw new HttpError(409, 'chat_gone');
  if (getMessage(id)) throw new HttpError(409, 'already_there');
  const row = JSON.parse(t.row_json);
  const cols = new Set(q.all('PRAGMA table_info(messages)').map((c) => c.name));
  const keys = Object.keys(row).filter((k) => cols.has(k));
  if (row.reply_to && !getMessage(row.reply_to)) row.reply_to = null;
  if (t.file_id) q.run('UPDATE files SET chat_id = ? WHERE id = ?', t.file_chat, t.file_id);
  q.run(`INSERT INTO messages (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, ...keys.map((k) => row[k]));
  q.run('DELETE FROM trash WHERE id = ?', id);
  refreshLastMessage(t.chat_id);
  audit(adminId, 'admin.message_restore', { chat_id: t.chat_id, target_type: 'message', target_id: id, ip, details: { author: t.sender_id, kind: row.kind } });
  const message = messageOut(getMessage(id));
  const ids = memberIds(t.chat_id);
  emit(ids, { type: EVENTS.MESSAGE_NEW, message: { ...message, silent: true } });
  for (const uid of ids) emit([uid], { type: EVENTS.CHAT_UPDATE, chat: chatOut(t.chat_id, uid) });
  return message;
}

/** Throw away what has been kept long enough (and the files nothing else uses). */
export function purgeTrash() {
  const due = q.all('SELECT id, file_id FROM trash WHERE purge_at <= ? LIMIT 500', now());
  for (const r of due) {
    q.run('DELETE FROM trash WHERE id = ?', r.id);
    if (r.file_id && !stillUsed(r.file_id)) { q.run('DELETE FROM files WHERE id = ?', r.file_id); removeFile(r.file_id); }
  }
  if (due.length) log('info', 'trash emptied', { messages: due.length });
  return due.length;
}
