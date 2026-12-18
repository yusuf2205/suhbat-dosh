// Better translation and speech-to-text over time: people correct a result, administrators keep a glossary that is applied after the model,
// and the corrections of those who agreed to it are collected as training material (exported by an administrator).
import express from 'express';
import { q } from './db.js';
import { HttpError, int, now, rateLimit } from './util.js';
import { emit } from './realtime.js';
import { EVENTS } from '../../shared/contracts.js';
import { getMessage, isEncrypted, memberIds, messageOut, requireMember } from './service.js';
import { isOwner } from './adminperms.js';

export const aifix = express.Router();

// ------------------------------------------------------------------ the glossary, applied after the model
let cache = { at: 0, rows: [] };
const rows = () => {
  if (Date.now() - cache.at > 20_000) cache = { at: Date.now(), rows: q.all('SELECT kind, lang, term_from, term_to FROM ai_glossary ORDER BY length(term_from) DESC') };
  return cache.rows;
};
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The text with the glossary fixes of this kind ('translate' / 'transcribe') and language applied: whole words only, ignoring case, keeping a capital letter. */
export function applyGlossary(kind, lang, text) {
  let out = String(text ?? '');
  for (const r of rows()) {
    if (r.kind !== kind || (r.lang && r.lang !== lang)) continue;
    const re = new RegExp(`(?<![\\p{L}\\p{N}_])${esc(r.term_from)}(?![\\p{L}\\p{N}_])`, 'giu');
    out = out.replace(re, (m) => (m[0] !== m[0].toLowerCase() && r.term_to[0] === r.term_to[0].toLowerCase() ? r.term_to[0].toUpperCase() + r.term_to.slice(1) : r.term_to));
  }
  return out;
}

// ------------------------------------------------------------------ the person's choice and corrections
aifix.get('/ai/consent', (req, res) => {
  res.json({ on: !!q.get('SELECT ai_help FROM users WHERE id = ?', req.user.id)?.ai_help });
});
aifix.post('/ai/consent', (req, res) => {
  const on = req.body?.on === true;
  q.run('UPDATE users SET ai_help = ? WHERE id = ?', on ? 1 : 0, req.user.id);
  if (!on) q.run('DELETE FROM ai_corrections WHERE user_id = ?', req.user.id);   // taking it back removes what was kept
  res.json({ on });
});

const clip = (v, n) => String(v ?? '').slice(0, n);
const LANGS = ['ru', 'uz', 'en'];

/**
 * { kind: 'translate', source, model_text, text, lang } - a better translation (kept as material when the person agreed);
 * { kind: 'transcribe', message_id, text } - a better text of a voice message (shown to everybody in the chat).
 */
aifix.post('/ai/correct', (req, res) => {
  if (!rateLimit(`aifix:${req.user.id}`, 120, 3_600_000)) throw new HttpError(429, 'slow_down');
  const b = req.body || {};
  const fixed = clip(b.text, 20000).trim();
  if (!fixed) throw new HttpError(400, 'invalid_input');
  const agreed = !!q.get('SELECT ai_help FROM users WHERE id = ?', req.user.id)?.ai_help;
  if (b.kind === 'translate') {
    const lang = LANGS.includes(b.lang) ? b.lang : '';
    const model = clip(b.model_text, 2000);
    if (agreed && model && fixed !== model) {
      q.run('INSERT INTO ai_corrections (user_id, kind, lang, source, model_text, fixed_text, created_at) VALUES (?, \'translate\', ?, ?, ?, ?, ?)',
        req.user.id, lang, clip(b.source, 2000), model, fixed, now());
    }
    return res.json({ ok: true, kept: agreed });
  }
  if (b.kind === 'transcribe') {
    const m = getMessage(int(b.message_id, 'message_id'));
    if (!m) throw new HttpError(404, 'not_found');
    const me = requireMember(m.chat_id, req.user.id);
    // the corrected text is shown to the whole chat: not by a channel reader or a restricted member, nor in a chat where a block stands
    const chat = q.get('SELECT * FROM chats WHERE id = ?', m.chat_id);
    if (chat.type === 'channel' && me.role === 'member') throw new HttpError(403, 'channel_readonly');
    if (me.role === 'member' && !me.can_send) throw new HttpError(403, 'restricted');
    if (isEncrypted(m.chat_id)) throw new HttpError(403, 'secret_no_transcribe');
    const tr = q.get('SELECT * FROM transcripts WHERE message_id = ? AND status = \'done\'', m.id);
    if (!tr) throw new HttpError(404, 'not_found');
    if (agreed && tr.text && fixed !== tr.text) {
      q.run('INSERT INTO ai_corrections (user_id, kind, lang, source, model_text, fixed_text, message_id, created_at) VALUES (?, \'transcribe\', ?, \'\', ?, ?, ?, ?)',
        req.user.id, clip(tr.lang, 8), clip(tr.text, 20000), fixed, m.id, now());
    }
    // the corrected text replaces the draft; the "unsure words" marks no longer apply
    q.run('UPDATE transcripts SET text = ?, words = ?, updated_at = ? WHERE message_id = ?', fixed, '[]', now(), m.id);
    emit(memberIds(m.chat_id), { type: EVENTS.MESSAGE_UPDATE, message: messageOut(getMessage(m.id)) });
    return res.json({ ok: true, kept: agreed });
  }
  throw new HttpError(400, 'invalid_input');
});

// ------------------------------------------------------------------ administrators: glossary, frequent corrections, export
// the glossary and the exported corrections (people's own words) belong to the main administrator, like any console route nobody has handed out
const needAdmin = (req, _res, next) => (isOwner(req.user) ? next() : next(new HttpError(403, 'forbidden')));

aifix.get('/ai/admin/glossary', needAdmin, (_req, res) => {
  res.json({ items: q.all('SELECT id, kind, lang, term_from, term_to FROM ai_glossary ORDER BY kind, lang, term_from') });
});
aifix.post('/ai/admin/glossary', needAdmin, (req, res) => {
  const kind = ['translate', 'transcribe'].includes(req.body?.kind) ? req.body.kind : null;
  const lang = LANGS.includes(req.body?.lang) ? req.body.lang : '';
  const from = clip(req.body?.from, 80).trim();
  const to = clip(req.body?.to, 80).trim();
  if (!kind || !from || !to || from.toLowerCase() === to.toLowerCase()) throw new HttpError(400, 'invalid_input');
  q.run('INSERT INTO ai_glossary (kind, lang, term_from, term_to, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(kind, lang, term_from) DO UPDATE SET term_to = excluded.term_to',
    kind, lang, from, to, req.user.id, now());
  cache.at = 0;
  res.status(201).json({ ok: true });
});
aifix.delete('/ai/admin/glossary/:id', needAdmin, (req, res) => {
  q.run('DELETE FROM ai_glossary WHERE id = ?', int(req.params.id, 'id'));
  cache.at = 0;
  res.json({ ok: true });
});

/** The words people change most often: what the model wrote -> what people write instead, found by comparing a correction word by word. */
function wordPairs(a, b) {
  const x = a.split(/\s+/).filter(Boolean); const y = b.split(/\s+/).filter(Boolean);
  if (x.length !== y.length) return [];
  const out = [];
  for (let i = 0; i < x.length; i++) {
    const p = x[i].replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''); const r = y[i].replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    if (p && r && p.toLowerCase() !== r.toLowerCase()) out.push([p.toLowerCase(), r.toLowerCase()]);
  }
  return out;
}
aifix.get('/ai/admin/suggest', needAdmin, (req, res) => {
  const kind = req.query.kind === 'transcribe' ? 'transcribe' : 'translate';
  const count = new Map();
  for (const r of q.all('SELECT lang, model_text, fixed_text FROM ai_corrections WHERE kind = ? ORDER BY id DESC LIMIT 3000', kind)) {
    for (const [p, w] of wordPairs(r.model_text, r.fixed_text)) { const k = `${r.lang}\u0000${p}\u0000${w}`; count.set(k, (count.get(k) || 0) + 1); }
  }
  const items = [...count].map(([k, n]) => { const [lang, from, to] = k.split('\u0000'); return { lang, from, to, n }; }).sort((a, b) => b.n - a.n).slice(0, 50);
  res.json({ kind, items, total: q.get('SELECT COUNT(*) AS n FROM ai_corrections WHERE kind = ?', kind).n });
});

/** Training material as JSON lines: one correction per line. */
aifix.get('/ai/admin/export.jsonl', needAdmin, (req, res) => {
  const kind = req.query.kind === 'transcribe' ? 'transcribe' : 'translate';
  res.setHeader('content-type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('content-disposition', `attachment; filename="ai-${kind}.jsonl"`);
  for (const r of q.all('SELECT kind, lang, source, model_text, fixed_text, message_id, created_at FROM ai_corrections WHERE kind = ? ORDER BY id', kind)) res.write(`${JSON.stringify(r)}\n`);
  res.end();
});
