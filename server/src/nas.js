// "Choose from the NAS": an administrator sends a film, an archive or a document straight from a disk of the NAS, without taking it to the phone first.
// Only the folders that the owner mounted read-only into the container (NAS_ROOT, /nas by default) can be seen; nothing outside them can be reached,
// not by "..", not by a link. The file is copied into the messenger's own files and goes out as an ordinary message.
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { q } from './db.js';
import { checkName, filePath, readHead, sniff } from './files.js';
import {
  HttpError, int, now, rateLimit, rid, str,
} from './util.js';
import { audit, requireMember } from './service.js';

const ROOT = () => process.env.NAS_ROOT || '/nas';
const MAX_BYTES = 20 * 1024 ** 3;
const LIST_MAX = 600;
let busy = false;

function root() {
  try { return fs.realpathSync(ROOT()); } catch { return null; }
}

/** The real path of something inside the root, or an error: ".." and links that lead out are refused. */
function inside(base, rel) {
  const want = path.resolve(base, String(rel || '').replace(/^[\\/]+/, ''));
  let real;
  try { real = fs.realpathSync(want); } catch { throw new HttpError(404, 'not_found'); }
  if (real !== base && !real.startsWith(base + path.sep)) throw new HttpError(403, 'forbidden');
  return real;
}

export function makeNas({ postMessage, assertCanPost, isSecretChat }) {
  const r = express.Router();
  const adminOnly = (req) => { if (!req.user.is_admin) throw new HttpError(403, 'forbidden'); };

  r.get('/nas/list', (req, res) => {
    adminOnly(req);
    const base = root();
    if (!base) return res.json({ configured: false, path: '', entries: [] });
    const dir = inside(base, req.query.path);
    if (!fs.statSync(dir).isDirectory()) throw new HttpError(400, 'invalid_input');
    const entries = [];
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (d.name.startsWith('.') || d.name === '@eaDir' || d.name === '#recycle') continue;
      let st;
      try { st = fs.statSync(path.join(dir, d.name)); } catch { continue; }   // a broken link
      if (!st.isDirectory() && !st.isFile()) continue;
      entries.push({ name: d.name, dir: st.isDirectory(), size: st.isFile() ? st.size : 0, mtime: Math.floor(st.mtimeMs) });
    }
    entries.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name, 'ru'));
    const rel = path.relative(base, dir).split(path.sep).join('/');
    res.json({ configured: true, path: rel, entries: entries.slice(0, LIST_MAX), more: entries.length > LIST_MAX });
  });

  r.post('/nas/send', async (req, res) => {
    adminOnly(req);
    const base = root();
    if (!base) throw new HttpError(404, 'not_found');
    const chatId = int(req.body?.chat_id, 'chat_id');
    const me = requireMember(chatId, req.user.id);
    const chat = q.get('SELECT * FROM chats WHERE id = ?', chatId);
    assertCanPost(chat, me, req.user.id);
    if (isSecretChat(chatId)) throw new HttpError(403, 'secret_no_nas');   // a secret chat takes only what the phone has encrypted
    if (!rateLimit(`nas:${req.user.id}`, 10, 60_000)) throw new HttpError(429, 'slow_down');
    const src = inside(base, req.body?.path);
    const st = fs.statSync(src);
    if (!st.isFile() || st.size <= 0) throw new HttpError(400, 'invalid_input');
    if (st.size > MAX_BYTES) throw new HttpError(413, 'file_too_large');
    const caption = str(String(req.body?.caption ?? ''), 'caption', { max: 4000 });
    if (busy) throw new HttpError(429, 'busy');
    busy = true;
    const fid = rid(16);
    const dest = filePath(fid);
    try {
      await fs.promises.copyFile(src, dest, fs.constants.COPYFILE_FICLONE);
      const type = sniff(readHead(dest), false);
      const name = checkName(path.basename(src));
      q.run('INSERT INTO files (id, owner_id, chat_id, name, mime, size, created_at) VALUES (?,?,?,?,?,?,?)', fid, req.user.id, chatId, name, type?.mime ?? 'application/octet-stream', st.size, now());
      const out = postMessage({ chat, user: req.user, text: caption, kind: type?.kind ?? 'file', fileId: fid, clientId: req.body?.client_id ? String(req.body.client_id).slice(0, 64) : null });
      audit(req.user.id, 'nas.send', { chat_id: chatId, target_type: 'file', target_id: fid, ip: req.ip, details: { name, size: st.size, from: path.relative(base, src).split(path.sep).join('/') } });
      res.status(201).json(out);
    } catch (e) {
      fs.unlink(dest, () => {});
      throw e;
    } finally { busy = false; }
  });

  return r;
}
