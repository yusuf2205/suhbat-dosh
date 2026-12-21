// Search over the messages a person can see: text, the speech-to-text of voice messages and the names of files.
// Words of three letters or more go through the FTS5 trigram index (any part of a word, any letter case, Cyrillic too);
// shorter words are matched with LIKE on the rows the index already narrowed down.
import { q, place } from './db.js';
import { escapeLike } from './util.js';
import { queryVariants } from '../../shared/search-norm.js';
import { notCopied } from './searchnorm.js';

const phrase = (w) => `"${w.replace(/"/g, '""')}"`;

/**
 * The condition "the text has these words" in one alphabet (Sharif = Шариф = Ifhba, the layout of the keys is tried too). The new index answers for
 * the messages it already holds, the old one (the words as typed) for the rest until the copy is complete. alias: the table of the messages.
 * @returns {{sql: string, args: any[]}|null} null when the query holds nothing to look for
 */
export function textCondition(term, alias = 'm') {
  const norm = queryVariants(term);
  if (!norm.length) return null;
  const parts = [];
  const args = [];
  for (const v of norm) {
    const words = v.split(' ').slice(0, 8);
    const sql = [];
    const a = [];
    const long = words.filter((w) => [...w].length >= 3);
    if (long.length) { sql.push(`${alias}.id IN (SELECT rowid FROM msg_nfts WHERE msg_nfts MATCH ?)`); a.push(long.map(phrase).join(' AND ')); }
    for (const w of words.filter((x) => [...x].length < 3)) { sql.push(`nrm(${alias}.text) LIKE ? ESCAPE '\\'`); a.push(`%${escapeLike(w)}%`); }
    if (sql.length) { parts.push(`(${sql.join(' AND ')})`); args.push(...a); }
  }
  if (!parts.length) return null;
  let sql = `(${parts.join(' OR ')})`;
  const gap = notCopied();
  if (gap) {
    // the messages the copy has not reached yet: the old index and the words as they were typed
    const words = String(term || '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
    const long = words.filter((w) => [...w].length >= 3);
    const sq = [];
    const a = [];
    if (long.length) { sq.push(`${alias}.id IN (SELECT rowid FROM msg_fts WHERE msg_fts MATCH ?)`); a.push(long.map(phrase).join(' AND ')); }
    for (const w of words.filter((x) => [...x].length < 3)) { sq.push(`lc(${alias}.text) LIKE ? ESCAPE '\\'`); a.push(`%${escapeLike(w)}%`); }
    const inGap = `(${alias}.id > ${Math.floor(gap.from)} AND ${alias}.id <= ${Math.floor(gap.to)})`;
    if (sq.length) { sql = `((${inGap} AND ${sq.join(' AND ')}) OR (NOT ${inGap} AND ${sql}))`; args.unshift(...a); }   // the old words come first in the text
    else sql = `(NOT ${inGap} AND ${sql})`;
  }
  return { sql, args };
}

/**
 * @param {number} userId
 * @param {{term?: string, chatId?: number, from?: number, type?: string, since?: number, until?: number, chatType?: string, before?: number, limit?: number}} o
 * @returns {object[]} message rows (newest first), each with chat_type and chat_title
 */
/** The kinds of documents a person asks for by name ("all the PDFs"): the endings of the file names. */
export const FILE_GROUPS = {
  pdf: ['pdf'],
  doc: ['doc', 'docx', 'odt', 'rtf', 'txt'],
  sheet: ['xls', 'xlsx', 'ods', 'csv'],
  slides: ['ppt', 'pptx', 'odp', 'key'],
  archive: ['zip', 'rar', '7z', 'tar', 'gz'],
};
/** A word with a wrong or another ending ("документами" for "документы"): the long words are cut by two letters, so the stem is what is looked for. */
const stemmed = (term, cut) => String(term || '').split(/\s+/).filter(Boolean).map((w) => ([...w].length >= 7 ? [...w].slice(0, Math.max(5, [...w].length - cut)).join('') : w)).join(' ');

export function searchMessages(userId, o = {}) {
  const rows = searchOnce(userId, o);
  // nothing by the words as typed: the same with the endings cut (only on the first page, only when it changes something)
  if (!rows.length && o.stem && !o.before && String(o.term || '').trim()) {
    const tried = new Set([o.term.trim()]);
    for (const cut of [2, 3, 4]) {   // the ending is one to four letters ("документами" - "документы")
      const stem = stemmed(o.term, cut);
      if (tried.has(stem)) continue;
      tried.add(stem);
      const found = searchOnce(userId, { ...o, term: stem });
      if (found.length) return found;
    }
  }
  return rows;
}

function searchOnce(userId, o = {}) {
  const where = ['m.id > MAX(mb.cleared_before, 0)', 'c.e2e = 0'];
  const params = [userId];
  const tc = textCondition(o.term);
  if (tc) { where.push(tc.sql); params.push(...tc.args); } else if (String(o.term || '').trim()) return [];   // nothing in the query to look for
  if (o.chatId !== undefined) { where.push('m.chat_id = ?'); params.push(o.chatId); }
  if (o.from) { where.push('m.sender_id = ?'); params.push(o.from); }
  if (o.since !== undefined) { where.push('m.created_at >= ?'); params.push(o.since); }
  if (o.until !== undefined) { where.push('m.created_at <= ?'); params.push(o.until); }
  if (o.chatType) { where.push('c.type = ?'); params.push(o.chatType); }
  if (o.ext && FILE_GROUPS[o.ext]) {
    where.push(`m.file_id IN (SELECT id FROM files WHERE ${FILE_GROUPS[o.ext].map(() => "lower(name) LIKE ? ESCAPE '\\'").join(' OR ')})`);
    params.push(...FILE_GROUPS[o.ext].map((e) => `%.${e}`));
  }
  if (o.before) { const at = place(o.before, '<', 'm'); where.push(at.sql); params.push(...at.args); }   // by the time written, like the chats show them
  if (o.type === 'link') where.push("m.kind = 'text' AND (m.text LIKE '%http://%' OR m.text LIKE '%https://%')");
  else if (o.type === 'text') where.push("m.kind = 'text'");
  else if (o.type) { where.push('m.kind = ?'); params.push(o.type); }
  params.push(Math.min(o.limit || 40, 100));
  return q.all(
    `SELECT m.*, c.type AS chat_type, c.title AS chat_title FROM messages m
     JOIN members mb ON mb.chat_id = m.chat_id AND mb.user_id = ? AND mb.banned = 0
     JOIN chats c ON c.id = m.chat_id
     WHERE ${where.join(' AND ')} ORDER BY m.created_at DESC, m.id DESC LIMIT ?`,
    ...params,
  );
}
