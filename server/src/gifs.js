// GIFs: a personal collection (saved from messages) and a search through an outside GIF library (Giphy or Tenor, needs the key of the site's owner:
// GIPHY_API_KEY or TENOR_API_KEY in the environment). People never talk to the library themselves: previews and the chosen GIF go through this
// server, so the library sees only the server and the words searched for, and the GIF stays in our own files afterwards.
import fs from 'node:fs';
import express from 'express';
import { q } from './db.js';
import { filePath, sniff } from './files.js';
import { HttpError, int, now, rateLimit, rid, str } from './util.js';
import { getMessage, requireMember } from './service.js';

const MAX_GIF = 8 * 1024 * 1024;
const SAVED_MAX = 200;
const env = () => ({
  giphy: process.env.GIPHY_API_KEY || '', tenor: process.env.TENOR_API_KEY || '',
  base: process.env.GIF_API_BASE || '',   // a test double
});
const provider = () => { const e = env(); return e.giphy ? 'giphy' : e.tenor ? 'tenor' : ''; };

// what the last searches returned: id -> where the preview and the full GIF are (ids are random, the addresses never go to the client)
const seen = new Map();
function remember(items) {
  for (const [k, v] of seen) if (v.exp < now()) seen.delete(k);
  while (seen.size > 2000) seen.delete(seen.keys().next().value);
  return items.map((it) => { const id = rid(9); seen.set(id, { ...it, exp: now() + 3_600_000 }); return { id, w: it.w, h: it.h, title: it.title }; });
}

async function lookup(query) {
  const e = env();
  const lim = 24;
  if (provider() === 'giphy') {
    const base = e.base || 'https://api.giphy.com';
    const url = query
      ? `${base}/v1/gifs/search?api_key=${encodeURIComponent(e.giphy)}&q=${encodeURIComponent(query)}&limit=${lim}&rating=pg-13`
      : `${base}/v1/gifs/trending?api_key=${encodeURIComponent(e.giphy)}&limit=${lim}&rating=pg-13`;
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new HttpError(502, 'gif_search_failed');
    const j = await r.json();
    return (j.data || []).map((d) => ({
      preview: d.images?.fixed_height_small?.url || d.images?.fixed_width_small?.url, full: d.images?.downsized?.url || d.images?.original?.url,
      w: Number(d.images?.fixed_height_small?.width) || 0, h: Number(d.images?.fixed_height_small?.height) || 0, title: String(d.title || '').slice(0, 80),
    })).filter((x) => x.preview && x.full);
  }
  const base = e.base || 'https://tenor.googleapis.com';
  const url = `${base}/v2/${query ? 'search' : 'featured'}?key=${encodeURIComponent(e.tenor)}&q=${encodeURIComponent(query)}&limit=${lim}&media_filter=gif,tinygif&contentfilter=medium`;
  const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new HttpError(502, 'gif_search_failed');
  const j = await r.json();
  return (j.results || []).map((d) => ({
    preview: d.media_formats?.tinygif?.url, full: d.media_formats?.gif?.url || d.media_formats?.tinygif?.url,
    w: d.media_formats?.tinygif?.dims?.[0] || 0, h: d.media_formats?.tinygif?.dims?.[1] || 0, title: String(d.content_description || '').slice(0, 80),
  })).filter((x) => x.preview && x.full);
}

const allowedHost = (u) => {
  let url;
  try { url = new URL(u); } catch { return false; }
  const b = env().base;
  if (b && url.origin === new URL(b).origin) return true;
  return url.protocol === 'https:' && /(^|\.)(giphy\.com|tenor\.com|tenor\.googleapis\.com)$/.test(url.hostname);
};

/** Fetches one picture of the library (with a size cap) and returns the bytes. */
async function fetchGif(u) {
  if (!allowedHost(u)) throw new HttpError(400, 'invalid_input');
  const r = await fetch(u, { signal: AbortSignal.timeout(15000), redirect: 'error' });
  if (!r.ok) throw new HttpError(502, 'gif_search_failed');
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX_GIF) throw new HttpError(413, 'file_too_large');
  const type = sniff(buf);
  if (!type || !['image/gif', 'image/webp'].includes(type.mime)) throw new HttpError(415, 'gif_invalid');
  return { buf, type };
}

const fileOut = (f) => ({ id: f.id, name: f.name, mime: f.mime, size: f.size, url: `/files/${f.id}` });
const savedOut = (r) => { const f = q.get('SELECT * FROM files WHERE id = ?', r.file_id); return f ? { id: r.id, file: fileOut(f) } : null; };

/** host: { postMessage, assertCanPost } */
export function makeGifs(host) {
  const router = express.Router();

  router.get('/gifs', (req, res) => {
    const rows = q.all('SELECT * FROM saved_gifs WHERE user_id = ? ORDER BY id DESC LIMIT ?', req.user.id, SAVED_MAX);
    res.json({ saved: rows.map(savedOut).filter(Boolean), search: !!provider() });
  });

  /** Keeps the GIF of a message ("Save GIF"). */
  router.post('/gifs', (req, res) => {
    const m = getMessage(int(req.body?.message_id, 'message_id'));
    if (!m) throw new HttpError(404, 'not_found');
    requireMember(m.chat_id, req.user.id);
    // a one-time video, or a file opened for a limited time, must not be kept and sent on from "saved GIFs"
    if (m.once || (m.access_until && m.sender_id !== req.user.id)) throw new HttpError(403, 'gif_not_savable');
    const f = m.file_id ? q.get('SELECT * FROM files WHERE id = ?', m.file_id) : null;
    if (!f || !(f.mime === 'image/gif' || f.mime === 'image/webp' || /^video\//.test(f.mime))) throw new HttpError(415, 'gif_invalid');
    return keep(req, res, f.id);
  });
  function keep(req, res, fileId) {
    if (q.get('SELECT COUNT(*) AS n FROM saved_gifs WHERE user_id = ?', req.user.id).n >= SAVED_MAX) throw new HttpError(400, 'too_many_gifs');
    q.run('INSERT OR IGNORE INTO saved_gifs (user_id, file_id, created_at) VALUES (?, ?, ?)', req.user.id, fileId, now());
    res.status(201).json({ saved: savedOut(q.get('SELECT * FROM saved_gifs WHERE user_id = ? AND file_id = ?', req.user.id, fileId)) });
  }

  router.delete('/gifs/:id', (req, res) => {
    q.run('DELETE FROM saved_gifs WHERE id = ? AND user_id = ?', int(req.params.id, 'id'), req.user.id);
    res.json({ ok: true });
  });

  router.get('/gifs/search', async (req, res) => {
    if (!provider()) return res.json({ configured: false, items: [] });
    if (!rateLimit(`gifq:${req.user.id}`, 60, 60_000)) throw new HttpError(429, 'slow_down');
    const query = String(req.query.q ?? '').trim().slice(0, 60);
    res.json({ configured: true, items: remember(await lookup(query)) });
  });

  /** The preview picture, through this server. */
  router.get('/gifs/preview/:id', async (req, res) => {
    const it = seen.get(String(req.params.id));
    if (!it) throw new HttpError(404, 'not_found');
    const { buf, type } = await fetchGif(it.preview);
    res.setHeader('content-type', type.mime);
    res.setHeader('cache-control', 'private, max-age=3600');
    res.end(buf);
  });

  /** Sends a GIF found in the library: it is copied to our own files first. Or a saved one: { saved_id }. */
  router.post('/chats/:id/gifs', async (req, res) => {
    const id = int(req.params.id, 'id');
    const me = requireMember(id, req.user.id);
    const chat = q.get('SELECT * FROM chats WHERE id = ?', id);
    host.assertCanPost(chat, me, req.user.id);
    if (!rateLimit(`gifmsg:${req.user.id}`, 40, 60_000)) throw new HttpError(429, 'slow_down');
    const clientId = req.body?.client_id ? str(String(req.body.client_id), 'client_id', { min: 8, max: 64 }) : null;
    let fileId; let kind = 'image';
    if (req.body?.saved_id !== undefined) {
      const s = q.get('SELECT * FROM saved_gifs WHERE id = ? AND user_id = ?', int(req.body.saved_id, 'saved_id'), req.user.id);
      const f = s && q.get('SELECT * FROM files WHERE id = ?', s.file_id);
      if (!f) throw new HttpError(404, 'not_found');
      fileId = f.id;
      if (/^video\//.test(f.mime)) kind = 'video';
    } else {
      const it = seen.get(String(req.body?.remote_id ?? ''));
      if (!it) throw new HttpError(404, 'not_found');
      const { buf, type } = await fetchGif(it.full);
      fileId = rid(16);
      fs.writeFileSync(filePath(fileId), buf);
      q.run('INSERT INTO files (id, owner_id, chat_id, name, mime, size, created_at) VALUES (?,?,?,?,?,?,?)', fileId, req.user.id, null, `gif.${type.mime === 'image/webp' ? 'webp' : 'gif'}`, type.mime, buf.length, now());
    }
    const out = host.postMessage({ chat, user: req.user, text: '', kind, fileId, clientId });
    res.status(out.duplicate ? 200 : 201).json(out);
  });

  /** Keep a found GIF too. */
  router.post('/gifs/from-search', async (req, res) => {
    const it = seen.get(String(req.body?.remote_id ?? ''));
    if (!it) throw new HttpError(404, 'not_found');
    const { buf, type } = await fetchGif(it.full);
    const fileId = rid(16);
    fs.writeFileSync(filePath(fileId), buf);
    q.run('INSERT INTO files (id, owner_id, chat_id, name, mime, size, created_at) VALUES (?,?,?,?,?,?,?)', fileId, req.user.id, null, `gif.${type.mime === 'image/webp' ? 'webp' : 'gif'}`, type.mime, buf.length, now());
    keep(req, res, fileId);
  });

  return router;
}
