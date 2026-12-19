import os from 'node:os';
// Search by meaning. A small multilingual model (the `embed` container, EMBED_URL) turns every readable message into a vector;
// a question is turned into a vector too and the closest messages are returned, even when they share no words with it.
// Written text, the transcripts of voice messages and the text read from documents and pictures (once it is ready) are indexed.
// Only text the server can read is indexed: secret and encrypted chats, one-time and private things never are.
import express from 'express';
import { emb, q } from './db.js';
import { HttpError, int, log, now, rateLimit, str } from './util.js';
import { messageOut } from './service.js';

export const semantic = express.Router();
const BASE = () => (process.env.EMBED_URL || 'http://embed:9100').replace(/\/+$/, '');

let health = { at: 0, ok: false };
export async function embedderAvailable() {
  if (!BASE()) return false;
  if (Date.now() - health.at < 20_000) return health.ok;
  let ok = false;
  try { ok = (await fetch(`${BASE()}/health`, { signal: AbortSignal.timeout(2000) })).ok; } catch { ok = false; }
  health = { at: Date.now(), ok };
  return ok;
}
export const embedderReady = () => { embedderAvailable(); return health.ok; };

async function embed(texts, kind) {
  const r = await fetch(`${BASE()}/embed`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ texts, kind }), signal: AbortSignal.timeout(60_000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !Array.isArray(j.vectors)) throw Object.assign(new Error(j.error || `http_${r.status}`), { answered: true });   // the service answered, it just would not take this text
  return j.vectors.map((v) => Float32Array.from(v));
}

const toBlob = (v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
const fromBlob = (b) => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));

/** Embed the next batch of messages that have no vector yet (newest first). Returns how many were done. */
export async function indexBatch(limit = 24) {
  if (emb.frozen) return 0;   // the vectors are being moved: the last catch-up must see a still table
  const rows = q.all(
    `SELECT m.id, CASE WHEN m.kind = 'text' THEN m.text WHEN m.kind IN ('file', 'image') THEN o.text ELSE tr.text END AS text FROM messages m JOIN chats c ON c.id = m.chat_id
     LEFT JOIN transcripts tr ON tr.message_id = m.id AND tr.status = 'done'
     LEFT JOIN ocr_texts o ON o.file_id = m.file_id
     WHERE ((m.kind = 'text' AND length(m.text) >= 12) OR (m.kind IN ('voice', 'audio', 'video') AND length(tr.text) >= 12) OR (m.kind IN ('file', 'image') AND length(o.text) >= 12)) AND m.once = 0 AND c.e2e = 0
       AND NOT EXISTS (SELECT 1 FROM ${emb.table} e WHERE e.message_id = m.id)
       AND NOT EXISTS (SELECT 1 FROM secret_chats s WHERE s.chat_id = m.chat_id)
     ORDER BY m.id DESC LIMIT ?`, limit,
  );
  if (!rows.length) return 0;
  // cut by letters, not by halves of a pair: a smiley cut in two is a broken character the model cannot read
  const texts = rows.map((r) => [...r.text].slice(0, 600).join('').toWellFormed());
  let vecs;
  try {
    vecs = await embed(texts, 'passage');
  } catch (e) {
    if (!e.answered || rows.length === 1) {
      if (e.answered) { q.run(`INSERT OR REPLACE INTO ${emb.table} (message_id, vec) VALUES (?,?)`, rows[0].id, Buffer.alloc(0)); log('warn', 'embedding skipped for a message', { id: rows[0].id }); return 1; }
      throw e;   // the service is away: try again later
    }
    // one text it will not take must not hold the whole queue back: one by one, a bad one gets an empty mark and is not tried again
    let done = 0;
    for (let i = 0; i < rows.length; i += 1) {
      try {
        const [v] = await embed([texts[i]], 'passage');
        q.run(`INSERT OR REPLACE INTO ${emb.table} (message_id, vec) VALUES (?,?)`, rows[i].id, toBlob(v));
      } catch (e2) {
        if (!e2.answered) throw e2;
        q.run(`INSERT OR REPLACE INTO ${emb.table} (message_id, vec) VALUES (?,?)`, rows[i].id, Buffer.alloc(0));
        log('warn', 'embedding skipped for a message', { id: rows[i].id });
      }
      done += 1;
    }
    return done;
  }
  for (let i = 0; i < rows.length; i += 1) q.run(`INSERT OR REPLACE INTO ${emb.table} (message_id, vec) VALUES (?,?)`, rows[i].id, toBlob(vecs[i]));
  return rows.length;
}

const REST = Number(process.env.EMBED_REST) || 1.5;          // pause = REST x the time of the last batch
const MAX_LOAD = Number(process.env.EMBED_MAX_LOAD) || 0.75; // 1-minute load per core above which indexing waits
const overloaded = () => os.loadavg()[0] / (os.cpus().length || 1) > MAX_LOAD;
let busy = false;
export function startIndexer() {
  const tick = async () => {
    if (busy || !BASE()) return;
    if (overloaded()) return;   // the machine is busy with people: the old messages can wait
    busy = true;
    let more = false;
    const t0 = Date.now();
    try {
      if (await embedderAvailable()) more = (await indexBatch()) > 0;
    } catch (e) { log('warn', 'embedding failed', { err: String(e.message).slice(0, 100) }); health = { at: Date.now(), ok: false }; }
    busy = false;
    // rest as long as the work took (about half of the processor time at most), so the indexer never keeps the machine at full load
    if (more) setTimeout(tick, Math.max(300, (Date.now() - t0) * REST)).unref();
  };
  const every = Number(process.env.EMBED_TICK_MS) || 20_000;
  setInterval(tick, every).unref();
  setTimeout(tick, 1500).unref();
}

/**
 * The messages closest in meaning to a question: [{ score, id }], best first. `userId` limits it to what that person may read;
 * without it everything is searched (the administrator's console, which writes its own journal entry).
 */
export async function rankByMeaning(term, { chatId, userId, limit = 20 } = {}) {
  if (!(await embedderAvailable())) throw new HttpError(503, 'semantic_unavailable');
  let qv;
  try { [qv] = await embed([term], 'query'); } catch { throw new HttpError(502, 'semantic_failed'); }
  const rows = userId !== undefined
    ? q.all(
      `SELECT e.message_id AS id, e.vec FROM ${emb.table} e JOIN messages m ON m.id = e.message_id
       JOIN members mb ON mb.chat_id = m.chat_id AND mb.user_id = ? AND mb.banned = 0
       WHERE m.id > mb.cleared_before ${chatId !== undefined ? 'AND m.chat_id = ?' : ''}`,
      ...(chatId !== undefined ? [userId, chatId] : [userId]),
    )
    : q.all(
      `SELECT e.message_id AS id, e.vec FROM ${emb.table} e JOIN messages m ON m.id = e.message_id ${chatId !== undefined ? 'WHERE m.chat_id = ?' : ''}`,
      ...(chatId !== undefined ? [chatId] : []),
    );
  const scored = [];
  for (const r of rows) {
    const v = fromBlob(r.vec);
    if (v.length !== qv.length) continue;
    let dot = 0;
    for (let i = 0; i < v.length; i += 1) dot += v[i] * qv[i];
    scored.push([dot, r.id]);
  }
  scored.sort((a, b) => b[0] - a[0]);
  return { ranked: scored.slice(0, limit).map(([score, id]) => ({ score: Math.round(score * 1000) / 1000, id })), indexed: rows.length };
}

semantic.get('/search/semantic', async (req, res) => {
  if (!rateLimit(`sem:${req.user.id}`, 30, 60_000)) throw new HttpError(429, 'slow_down');
  const term = str(String(req.query.q ?? ''), 'q', { min: 3, max: 200 });
  const chatId = int(req.query.chat_id, 'chat_id', { optional: true });
  const { ranked, indexed } = await rankByMeaning(term, { chatId, userId: req.user.id });
  const out = [];
  for (const { score, id } of ranked) {
    const m = q.get('SELECT * FROM messages WHERE id = ?', id);
    if (m) out.push({ score, message: messageOut(m) });
  }
  res.json({ results: out, indexed, at: now() });
});

semantic.get('/search/semantic/status', async (req, res) => {
  const ready = await embedderAvailable();
  const total = q.get("SELECT COUNT(*) AS n FROM messages m JOIN members mb ON mb.chat_id = m.chat_id AND mb.user_id = ? AND mb.banned = 0 WHERE (m.kind = 'text' AND length(m.text) >= 12) OR (m.kind IN ('voice', 'audio', 'video') AND EXISTS (SELECT 1 FROM transcripts tr WHERE tr.message_id = m.id AND tr.status = 'done' AND length(tr.text) >= 12))", req.user.id).n;
  const done = q.get(`SELECT COUNT(*) AS n FROM ${emb.table} e JOIN messages m ON m.id = e.message_id JOIN members mb ON mb.chat_id = m.chat_id AND mb.user_id = ? AND mb.banned = 0`, req.user.id).n;
  res.json({ ready, total, done });
});
