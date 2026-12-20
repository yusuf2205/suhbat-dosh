import express from 'express';
import crypto from 'node:crypto';
import { OFFICE } from './office.js';
import { bridgeAdmin, bridgeCleanup } from './bridge.js';
import { q, tx, place } from './db.js';
import { HttpError, escapeLike, int, now, str } from './util.js';
import { textCondition } from './search.js';
import { dedupTotals, dedupState } from './dedup.js';
import { dropSession, emit, emitAll, isOnline } from './realtime.js';
import { currentMaintenance, saveMaintenance } from './maintenance.js';
import { audit, getUser, memberIds, messageOut } from './service.js';
import { filePath, removeFile } from './files.js';
import { playableFor } from './playable.js';
import fs from 'node:fs';
import { TRASH_DAYS, listTrash, purgeOne, restoreTrash, trashTotals } from './trash.js';
import { getRule, preview as cleanPreview, runAutoclean, saveRule, state as cleanState } from './autoclean.js';
import { EVENTS } from '../../shared/contracts.js';
import { ROOM_MAX_TOP, roomMax } from './groupcalls.js';
import { REGISTRATION_MODES, createInvite, getSetting, registrationMode, setSetting } from './access.js';
import { broadcast, serviceMessage } from './notify.js';
import { newestApk } from './telegram.js';
import { config } from './config.js';
import { hashPassword } from './passwords.js';
import { DEFAULT_QUOTA_MB, quotaFor, safetyAdmin, usedBytes } from './safety.js';
import { transcriberReady } from './transcribe.js';
import { translatorReady } from './translate.js';
import { embedderReady, rankByMeaning } from './semantic.js';
import { ADMIN_PERMS, READ_MODES, adminGate, chatHiddenFrom, cleanPerms, hiddenChatSql, isOwner, permsOf, personHiddenFrom } from './adminperms.js';
import { integrityState, lastRuns, runIntegrity } from './integrity.js';
import { timingSummary } from './timing.js';
import { FORMATS, createLink, describeScope, extendLink, listLinks, revokeLink, streamExport } from './exports.js';
import { disk as fsDisk, backupPath, createBackup, deleteBackup, filesMirror, listBackups, mirrorConfig, mirrorStatus, scheduleRestore, systemSnapshot, verifyBackup, verifyStatus } from './ops.js';

// Super-admin API. Every route requires users.is_admin = 1; reading private content is itself audited.
export const admin = express.Router();

admin.use(adminGate);

const target = (req) => {
  const u = getUser(int(req.params.id, 'id'));
  if (!u) throw new HttpError(404, 'not_found');
  return u;
};

// ---- who may do what: only the main administrator hands out rights
const ownerOnly = (req) => { if (!isOwner(req.user)) throw new HttpError(403, 'no_permission'); };
const readOut = (u) => ({ mode: u.admin_read_mode, people: q.all('SELECT u.* FROM admin_read_people r JOIN users u ON u.id = r.user_id WHERE r.admin_id = ? ORDER BY u.name', u.id).map(userRef) });
const adminOut = (u) => ({ ...userRef(u), owner: isOwner(u), perms: permsOf(u), read: readOut(u), last_seen: u.last_seen, online: isOnline(u.id) });
const hiddenChat = (req, chatId) => { if (chatHiddenFrom(chatId, req.user)) throw new HttpError(403, 'no_permission'); };
admin.get('/me', (req, res) => res.json({ owner: isOwner(req.user), perms: permsOf(req.user), read_limited: !isOwner(req.user) && req.user.admin_read_mode !== 'all', catalog: ADMIN_PERMS }));
admin.get('/admins', (req, res) => {
  ownerOnly(req);
  const list = q.all('SELECT id FROM users WHERE is_admin = 1 AND is_bot = 0 ORDER BY admin_owner DESC, id').map((r) => getUser(r.id));
  res.json({ admins: list.map(adminOut), catalog: ADMIN_PERMS });
});
admin.put('/users/:id/admin-perms', (req, res) => {
  ownerOnly(req);
  const u = target(req);
  if (!u.is_admin || isOwner(u)) throw new HttpError(400, 'invalid_input');
  const perms = cleanPerms(req.body?.perms);
  q.run('UPDATE users SET admin_perms = ? WHERE id = ?', JSON.stringify(perms), u.id);
  audit(req.user.id, 'admin.set_perms', { target_type: 'user', target_id: String(u.id), ip: req.ip, details: { perms } });
  res.json({ perms });
});
admin.put('/users/:id/admin-read', (req, res) => {
  ownerOnly(req);
  const u = target(req);
  if (!u.is_admin || isOwner(u)) throw new HttpError(400, 'invalid_input');
  const { mode, people } = req.body || {};
  if (!READ_MODES.includes(mode) || !Array.isArray(people) || people.length > 1000) throw new HttpError(400, 'invalid_input');
  const ids = mode === 'all' ? [] : [...new Set(people)].filter((id) => { const p = Number.isInteger(id) ? getUser(id) : null; return p && p.id !== u.id && !isOwner(p); });
  tx(() => {
    q.run('UPDATE users SET admin_read_mode = ? WHERE id = ?', mode, u.id);
    q.run('DELETE FROM admin_read_people WHERE admin_id = ?', u.id);
    for (const id of ids) q.run('INSERT INTO admin_read_people (admin_id, user_id) VALUES (?, ?)', u.id, id);
  });
  const read = readOut(getUser(u.id));
  audit(req.user.id, 'admin.set_read', { target_type: 'user', target_id: String(u.id), ip: req.ip, details: { mode, people: read.people.map((p) => p.name) } });
  res.json({ read });
});
// a conversation closed to this administrator, whichever way it is asked for
admin.param('id', (req, _res, next, value) => {
  if (isOwner(req.user)) return next();
  const id = Number(value);
  if (!Number.isInteger(id)) return next();
  if (/^\/chats\//.test(req.path) && chatHiddenFrom(id, req.user)) return next(new HttpError(403, 'no_permission'));
  // the account of another administrator: not to be blocked, deleted or looked into by another one
  if (/^\/users\//.test(req.path)) {
    const u = getUser(id);
    if (u?.is_admin && u.id !== req.user.id) return next(new HttpError(403, 'no_permission'));
  }
  return next();
});

admin.use(safetyAdmin);
admin.use('/bridge', bridgeAdmin);

const pageSize = (v) => int(v, 'limit', { min: 1, max: 200, optional: true }) ?? 50;

const userRef = (u) => (u ? { id: u.id, name: u.name, username: u.username, phone: u.phone?.startsWith('email:') || u.phone?.startsWith('login:') ? '' : u.phone, email: u.email || null } : null);

function auditOut(r) {
  const actor = r.actor_id ? getUser(r.actor_id) : null;
  let details = null;
  try { details = r.details ? JSON.parse(r.details) : null; } catch { /* keep null */ }
  return {
    id: r.id, ts: r.ts, action: r.action, actor: userRef(actor), target_type: r.target_type, target_id: r.target_id,
    chat_id: r.chat_id, details, ip: r.ip,
  };
}

// The figures of the console are counted over millions of rows and the server does that on its one thread, so a recent answer is kept for a while
// (the console is not a live counter: a minute or five is fine), and the people of the messenger do not wait for the administrator's clicks.
const memo = new Map();
const cached = (key, ttl, fn) => {
  const m = memo.get(key);
  if (m && Date.now() - m.at < ttl) return m.v;
  const v = fn();
  memo.set(key, { at: Date.now(), v });
  return v;
};

admin.get('/overview', (_req, res) => {
  const n = (sql) => q.get(sql).n;
  const day = Date.now() - 86400_000;
  const base = cached('overview', 60_000, () => ({
    users: n('SELECT COUNT(*) n FROM users'),
    admins: n('SELECT COUNT(*) n FROM users WHERE is_admin = 1'),
    chats: n('SELECT COUNT(*) n FROM chats'),
    messages: n('SELECT COUNT(*) n FROM messages'),
    files: n('SELECT COUNT(*) n FROM files'),
    storage_bytes: n('SELECT COALESCE(SUM(size),0) n FROM files'),
    active_sessions: n('SELECT COUNT(*) n FROM sessions WHERE revoked = 0'),
    messages_24h: q.get('SELECT COUNT(*) n FROM messages WHERE created_at > ?', day).n,
    events_24h: q.get('SELECT COUNT(*) n FROM audit_log WHERE ts > ?', day).n,
    new_users_7d: q.get('SELECT COUNT(*) n FROM users WHERE created_at > ?', Date.now() - 7 * 86400_000).n,
  }));
  res.json({
    ...base,
    // what needs a look, and which parts of the server are running
    attention: (() => {
      const sys = systemSnapshot().now;
      const last = listBackups()[0];
      return {
        reports_open: n("SELECT COUNT(*) n FROM reports WHERE status = 'open'"),
        banned: n('SELECT COUNT(*) n FROM users WHERE banned_at IS NOT NULL'),
        failed_logins_24h: q.get("SELECT COUNT(*) n FROM audit_log WHERE action = 'auth.login_failed' AND ts > ?", day).n,
        disk_free: sys.disk_free, disk_total: sys.disk_total, db_bytes: sys.db_bytes,
        last_backup_at: last ? last.created_at : null,
        files_mirror_error: filesMirror.last?.error || null,
        offsite: mirrorConfig().configured, offsite_ok: mirrorConfig().configured && mirrorStatus.last ? (!mirrorStatus.last.dir || mirrorStatus.last.dir === 'ok') && (!mirrorStatus.last.webdav || mirrorStatus.last.webdav === 'ok') : null,
        integrity: (() => { const r = lastRuns(1)[0]; return r ? { ok: r.ok, bad: r.bad, warn: r.warn, at: r.ts, problems: r.checks.filter((c) => c.status === 'bad').map((c) => `${c.name}: ${c.text}`) } : null; })(),
        backup_verify: verifyStatus.last ? { ok: verifyStatus.last.ok, at: verifyStatus.last.at, problems: verifyStatus.last.problems } : null,
        uptime: sys.uptime, cpu: sys.cpu, mem: sys.mem,
        services: {
          calls: !!sys.turn?.configured, speech: transcriberReady(), translate: translatorReady(), search: embedderReady(),
        },
      };
    })(),
    registration: registrationMode(),
  });
});

// Aggregates for the dashboard charts (counts only, no content).
admin.get('/stats', (req, res) => {
  const DAY = 86400_000;
  const key = `stats:${req.query.tz ?? 0}:${req.query.days ?? 14}`;
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < 300_000) { res.json({ ...hit.v, online: q.all('SELECT id FROM users').filter((r) => isOnline(r.id)).length }); return; }
  const tz = int(req.query.tz ?? 0, 'tz', { min: -840, max: 840 }) * 60_000; // client UTC offset, minutes -> ms
  const n = int(req.query.days ?? 14, 'days', { min: 7, max: 30 });
  const now = Date.now();
  const todayStart = Math.floor((now + tz) / DAY) * DAY - tz;
  const first = todayStart - (n - 1) * DAY;
  const bucket = (sql, ...a) => {
    const m = new Map(q.all(sql, tz, DAY, ...a).map((r) => [r.d, r.n]));
    return Array.from({ length: n }, (_, i) => m.get(Math.floor((first + i * DAY + tz) / DAY)) || 0);
  };
  const messages = bucket('SELECT CAST((created_at + ?) / ? AS INTEGER) d, COUNT(*) n FROM messages WHERE created_at >= ? GROUP BY d', first);
  const users = bucket('SELECT CAST((created_at + ?) / ? AS INTEGER) d, COUNT(*) n FROM users WHERE created_at >= ? GROUP BY d', first);
  const events = bucket('SELECT CAST((ts + ?) / ? AS INTEGER) d, COUNT(*) n FROM audit_log WHERE ts >= ? GROUP BY d', first);
  const logins = bucket("SELECT CAST((ts + ?) / ? AS INTEGER) d, COUNT(*) n FROM audit_log WHERE ts >= ? AND action = 'auth.login' GROUP BY d", first);
  const calls = bucket("SELECT CAST((ts + ?) / ? AS INTEGER) d, COUNT(*) n FROM audit_log WHERE ts >= ? AND action = 'call.start' GROUP BY d", first);
  const week = now - 7 * DAY;
  const kinds = Object.fromEntries(q.all('SELECT kind, COUNT(*) n FROM messages WHERE created_at >= ? GROUP BY kind', week).map((r) => [r.kind, r.n]));
  const chatTypes = Object.fromEntries(q.all(`SELECT ${TG_TYPE} AS type, COUNT(*) n FROM chats c LEFT JOIN tg_chats tgk ON tgk.chat_id = c.id GROUP BY 1`).map((r) => [r.type, r.n]));
  const top = q.all(
    `SELECT u.id, u.name, u.username, u.avatar_file, COUNT(*) n FROM messages m JOIN users u ON u.id = m.sender_id
     WHERE m.created_at >= ? GROUP BY u.id ORDER BY n DESC LIMIT 5`, week).map((r) => ({ id: r.id, name: r.name, username: r.username, avatar: r.avatar_file ? `/api/admin/files/${r.avatar_file}` : null, n: r.n }));
  const onlineUsers = q.all('SELECT id FROM users').filter((r) => isOnline(r.id)).length;
  const out = {
    days: Array.from({ length: n }, (_, i) => first + i * DAY),
    series: { messages, users, events, logins, calls },
    kinds, chat_types: chatTypes, top_users: top, online: onlineUsers,
  };
  memo.set(key, { at: Date.now(), v: out });
  res.json(out);
});

admin.get('/users', (req, res) => {
  const term = req.query.q ? str(String(req.query.q), 'q', { max: 64 }) : '';
  const like = `%${escapeLike(term)}%`;
  const rows = q.all(
    `SELECT u.*,
       (SELECT COUNT(*) FROM messages m WHERE m.sender_id = u.id) AS msg_count,
       (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.revoked = 0) AS sessions,
       (SELECT COUNT(*) FROM members mb WHERE mb.user_id = u.id AND mb.banned = 0) AS chats
     FROM users u
     WHERE ? = '' OR u.name LIKE ? ESCAPE '\\' OR u.username LIKE ? ESCAPE '\\' OR u.phone LIKE ? ESCAPE '\\'
     ORDER BY u.last_seen DESC LIMIT 500`,
    term, like, like, like,
  );
  res.json({
    users: rows.map((u) => ({
      ...userRef(u), is_admin: !!u.is_admin, created_at: u.created_at, last_seen: u.last_seen, online: isOnline(u.id), banned: !!u.banned_at, is_bot: !!u.is_bot, storage: usedBytes(u.id), quota: quotaFor(u),
      messages: u.msg_count, sessions: u.sessions, chats: u.chats,
    })),
  });
});

admin.get('/users/:id', (req, res) => {
  const u = getUser(int(req.params.id, 'id'));
  if (!u) throw new HttpError(404, 'not_found');
  audit(req.user.id, 'admin.view_user', { target_type: 'user', target_id: String(u.id), ip: req.ip });
  const chats = q.all(
    `SELECT c.id, c.type, c.title, c.direct_key, c.imported_from, mb.role, mb.banned, mb.joined_at,
       (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.id AND m.sender_id = ?) AS sent,
       (SELECT kind FROM tg_chats WHERE chat_id = c.id AND user_id = ?) AS tg_kind
     FROM members mb JOIN chats c ON c.id = mb.chat_id WHERE mb.user_id = ? ORDER BY c.last_message_at DESC`,
    u.id, u.id, u.id,
  ).filter((c) => !chatHiddenFrom(c.id, req.user)).map((c) => {
    let title = c.title;
    if (c.type === 'direct') {
      const peer = q.get('SELECT u.* FROM members m JOIN users u ON u.id = m.user_id WHERE m.chat_id = ? AND m.user_id != ?', c.id, u.id);
      title = peer ? `${peer.name}${peer.username ? ` (@${peer.username})` : ''}` : '—';
    }
    return { id: c.id, type: kindOfCopy(c), title, role: c.role, banned: !!c.banned, joined_at: c.joined_at, sent: c.sent };
  });
  const sessions = q.all('SELECT id, device, ip, created_at, last_active, revoked FROM sessions WHERE user_id = ? ORDER BY last_active DESC LIMIT 50', u.id);
  const blocks = q.all('SELECT u.id, u.name, u.username FROM blocks b JOIN users u ON u.id = b.blocked_id WHERE b.user_id = ?', u.id);
  res.json({
    user: {
      ...userRef(u), bio: u.bio, status: u.status, is_admin: !!u.is_admin, banned_at: u.banned_at, ban_reason: u.ban_reason, is_bot: !!u.is_bot, created_at: u.created_at, last_seen: u.last_seen,
      has_password: !!u.pw_hash, admin_login: u.admin_login || null, has_admin_pass: !!u.admin_pass,
      online: isOnline(u.id), privacy: { photo: u.privacy_photo, status: u.privacy_status, last_seen: u.privacy_last_seen },
      avatar: u.avatar_file ? `/api/admin/files/${u.avatar_file}` : null,
    },
    chats, sessions, blocks,
  });
});

admin.get('/chats', (req, res) => {
  const term = req.query.q ? str(String(req.query.q), 'q', { max: 64 }) : '';
  const like = `%${escapeLike(term)}%`;
  const hidden = hiddenChatSql(req.user); // in the query, so closed chats do not use up the 500
  const rows = q.all(
    `SELECT c.*, (SELECT COUNT(*) FROM members WHERE chat_id = c.id AND banned = 0) AS members,
       (SELECT COUNT(*) FROM messages WHERE chat_id = c.id) AS messages,
       (SELECT kind FROM tg_chats WHERE chat_id = c.id LIMIT 1) AS tg_kind
     FROM chats c WHERE (? = '' OR c.title LIKE ? ESCAPE '\\') AND NOT ${hidden.sql} ORDER BY c.last_message_at DESC LIMIT 500`,
    term, like, ...hidden.params,
  );
  res.json({
    chats: rows.map((c) => {
      let title = c.title;
      let people = [];
      if (c.type === 'direct') {
        people = q.all('SELECT u.id, u.name, u.username, u.phone FROM members m JOIN users u ON u.id = m.user_id WHERE m.chat_id = ?', c.id);
        title = people.map((p) => p.name).join(' ↔ ');
      }
      // the last line, so the list reads like a messenger: who wrote what last
      const lm = q.get('SELECT m.text, m.kind, m.import_author, u.name AS author FROM messages m LEFT JOIN users u ON u.id = m.sender_id WHERE m.chat_id = ? ORDER BY m.created_at DESC, m.id DESC LIMIT 1', c.id);
      const label = { image: 'Фото', video: 'Видео', voice: 'Голосовое', audio: 'Аудио', file: 'Файл', call: 'Звонок', location: 'Геопозиция' }[lm?.kind];
      const last = lm ? { author: lm.import_author || lm.author || '', text: previewOf(lm, label).slice(0, 120) } : null;
      return {
        last, id: c.id, type: kindOfCopy(c), title, description: c.description, members: c.members, messages: c.messages,
        owner: userRef(c.owner_id ? getUser(c.owner_id) : null), people, last_message_at: c.last_message_at, created_at: c.created_at,
      };
    }),
  });
});

/** Every person with their chats counted by kind: the first screen of "Chats and correspondence". */
admin.get('/chats/people', (req, res) => {
  const hidden = hiddenChatSql(req.user);
  const rows = q.all(
    // a copy of a Telegram chat is a "group" here, but it is counted as what it is in Telegram: a personal chat, a group or a channel
    `SELECT u.id, u.name, u.username, CASE WHEN c.imported_from = 'tgbridge' AND t.kind = 'user' THEN 'direct' WHEN c.imported_from = 'tgbridge' AND t.kind IN ('group', 'channel') THEN t.kind ELSE c.type END AS type,
            COUNT(*) AS n, MAX(c.last_message_at) AS last_at
     FROM members mb JOIN users u ON u.id = mb.user_id JOIN chats c ON c.id = mb.chat_id LEFT JOIN tg_chats t ON t.chat_id = c.id AND t.user_id = mb.user_id
     WHERE mb.banned = 0 AND u.is_bot = 0 AND NOT ${hidden.sql} GROUP BY u.id, 4`, ...hidden.params,
  );
  const by = new Map();
  for (const r of rows) {
    if (personHiddenFrom(r.id, req.user)) continue;
    const p = by.get(r.id) || { id: r.id, name: r.name, username: r.username, direct: 0, group: 0, channel: 0, last_at: 0 };
    p[r.type] = r.n;
    p.last_at = Math.max(p.last_at, r.last_at || 0);
    by.set(r.id, p);
  }
  res.json({ people: [...by.values()].sort((a, b) => b.last_at - a.last_at) });
});

/** The chats of one person, the same lines as the full list. */
admin.get('/chats/of/:uid', (req, res) => {
  const uid = int(req.params.uid, 'uid');
  if (!getUser(uid) || personHiddenFrom(uid, req.user)) throw new HttpError(404, 'not_found');
  const hidden = hiddenChatSql(req.user);
  const rows = q.all(
    `SELECT c.*, (SELECT COUNT(*) FROM members WHERE chat_id = c.id AND banned = 0) AS members,
       (SELECT COUNT(*) FROM messages WHERE chat_id = c.id) AS messages,
       (SELECT kind FROM tg_chats WHERE chat_id = c.id AND user_id = ?) AS tg_kind
     FROM members mb JOIN chats c ON c.id = mb.chat_id WHERE mb.user_id = ? AND NOT ${hidden.sql} ORDER BY c.last_message_at DESC LIMIT 1000`, uid, uid, ...hidden.params,
  );
  res.json({
    chats: rows.map((c) => {
      let title = c.title;
      const type = c.imported_from === 'tgbridge' && c.tg_kind ? (c.tg_kind === 'user' ? 'direct' : c.tg_kind) : c.type;   // what it is in Telegram
      if (c.type === 'direct') {
        const peers = q.all('SELECT u.name FROM members m JOIN users u ON u.id = m.user_id WHERE m.chat_id = ? AND m.user_id != ?', c.id, uid);
        title = peers.length ? peers.map((p) => p.name).join(' ↔ ') : 'Избранное';
      }
      const lm = q.get('SELECT m.text, m.kind, m.import_author, u.name AS author FROM messages m LEFT JOIN users u ON u.id = m.sender_id WHERE m.chat_id = ? ORDER BY m.created_at DESC, m.id DESC LIMIT 1', c.id);
      const label = { image: 'Фото', video: 'Видео', voice: 'Голосовое', audio: 'Аудио', file: 'Файл', call: 'Звонок', location: 'Геопозиция' }[lm?.kind];
      return {
        id: c.id, type, title, members: c.members, messages: c.messages, last_message_at: c.last_message_at,
        last: lm ? { author: lm.import_author || lm.author || '', text: previewOf(lm, label).slice(0, 120) } : null,
      };
    }),
  });
});

admin.get('/chats/:id', (req, res) => {
  const id = int(req.params.id, 'id');
  const c = q.get('SELECT * FROM chats WHERE id = ?', id);
  if (!c) throw new HttpError(404, 'not_found');
  const members = q.all(
    `SELECT u.id, u.name, u.username, u.phone, m.role, m.banned, m.can_send, m.joined_at
     FROM members m JOIN users u ON u.id = m.user_id WHERE m.chat_id = ? ORDER BY m.joined_at`, id,
  );
  const tg = c.imported_from === 'tgbridge' ? q.get('SELECT user_id, kind, tg_username, tg_phone FROM tg_chats WHERE chat_id = ? LIMIT 1', id) : null;
  const tgk = tg?.kind || null;
  // how to reach the people of a copied Telegram chat: the other side as Telegram told it (phone, @nickname), the owner of the account as it is here
  const contact = (phone, username) => {
    const ph = String(phone || '').replace(/[^\d]/g, '');
    const un = String(username || '').replace(/^@/, '');
    return { phone: ph.length >= 5 ? `+${ph}` : '', username: un };
  };
  const owner = tg ? getUser(tg.user_id) : null;
  const peer = tg ? contact(tg.tg_phone, tg.tg_username) : null;
  // the owner of the account: the number of the account here, else the one Telegram told the bridge
  let mine = owner ? contact(/^(email|login):/.test(owner.phone || '') ? '' : owner.phone, owner.username) : null;
  if (mine && !mine.phone) mine = contact(q.get('SELECT tg_phone FROM tg_bridge WHERE user_id = ?', owner.id)?.tg_phone, owner.username);
  res.json({ chat: { id: c.id, type: kindOfCopy({ ...c, tg_kind: tgk }), title: c.title, description: c.description, created_at: c.created_at, owner_id: c.owner_id, imported: c.imported_from || null, import_me: c.import_me || '', peer, owner_contact: mine }, members });
});

// Filters of the admin's conversation view: text, kind, author, dates. Shared by the page and the export.
// A copy of a Telegram chat is stored as a group, but the console says what it is in Telegram: a personal chat, a group or a channel
const kindOfCopy = (c) => (c.imported_from === 'tgbridge' && c.tg_kind ? (c.tg_kind === 'user' ? 'direct' : c.tg_kind) : c.type);
const TG_TYPE = "CASE WHEN c.imported_from = 'tgbridge' AND tgk.kind = 'user' THEN 'direct' WHEN c.imported_from = 'tgbridge' AND tgk.kind IN ('group', 'channel') THEN tgk.kind ELSE c.type END";

const KIND_SQL = { marked: 'm.id IN (SELECT message_id FROM admin_marks)', edited: 'm.edited_at IS NOT NULL', deleted: 'm.tg_deleted = 1', media: "m.kind IN ('image','video')", image: "m.kind = 'image'", video: "m.kind = 'video'", file: "m.kind = 'file'", voice: "m.kind IN ('voice','audio')", link: "m.text LIKE '%http%'", photo: "m.kind = 'image' AND m.file_id NOT IN (SELECT id FROM files WHERE mime = 'image/gif' OR lower(name) LIKE '%.gif')", gif: "m.kind IN ('image','video','file') AND m.file_id IN (SELECT id FROM files WHERE mime = 'image/gif' OR lower(name) LIKE '%.gif')", audio: "m.kind = 'audio'", voicemsg: "m.kind = 'voice'", call: "m.kind = 'call'", location: "m.kind = 'location'" };
function chatFilter(id, query) {
  const where = ['m.chat_id = ?'];
  const params = [id];
  const text = String(query.q ?? '').trim().slice(0, 100);
  if (text) { where.push("lc(m.text) LIKE ? ESCAPE '\\'"); params.push(`%${escapeLike(text.toLowerCase())}%`); }
  const kind = String(query.kind ?? '');
  if (kind) {
    if (!KIND_SQL[kind]) throw new HttpError(400, 'bad_kind');
    where.push(KIND_SQL[kind]);
  }
  const who = String(query.author ?? '').trim().slice(0, 60);
  if (who) {
    where.push("(lc(m.import_author) LIKE ? ESCAPE '\\' OR m.sender_id IN (SELECT id FROM users WHERE lc(name) LIKE ? ESCAPE '\\' OR lc(username) LIKE ? ESCAPE '\\'))");
    const like = `%${escapeLike(who.toLowerCase())}%`;
    params.push(like, like, like);
  }
  if (query.since) { where.push('m.created_at >= ?'); params.push(int(query.since, 'since', { min: 0 })); }
  if (query.until) { where.push('m.created_at <= ?'); params.push(int(query.until, 'until', { min: 0 })); }
  return { where, params, filtered: !!(text || kind || who || query.since || query.until) };
}

/**
 * Who deleted a message in Telegram. Telegram does not say, so it is worked out: the chat deleted from here is the owner; a message the owner wrote cannot be
 * removed from the owner's side by anyone else, so it was the owner; a message of the other side was removed by the owner or by its author (not told apart).
 */
function deletedInfo(m) {
  const owner = m.tg_deleted_by || m.sender_id || q.get('SELECT user_id FROM tg_chats WHERE chat_id = ?', m.chat_id)?.user_id || null;
  const info = { at: m.tg_deleted_at || null, by: null, maybe: null };
  if (m.tg_deleted_by || m.sender_id) info.by = userRef(getUser(m.tg_deleted_by || m.sender_id));
  else info.maybe = { author: m.import_author || null, owner: owner ? userRef(getUser(owner)) : null };
  return info;
}
/** A shared contact as the administrator sees it: everything known about it, including the number and the account of a person who is a user here
 *  (the chat itself carries only the name and the id of such a person: nobody's number is handed out to the other side). */
/** The last message of a chat in the list: a contact reads as its name, not as the JSON it is kept in. */
function previewOf(lm, label) {
  if (lm?.kind === 'contact') { try { return `👤 ${JSON.parse(lm.text).name}`; } catch { return '👤 Контакт'; } }
  return String(lm?.text || label || '');
}
function contactOf(m) {
  if (m.kind !== 'contact') return null;
  let c; try { c = JSON.parse(m.text); } catch { return null; }
  if (!c || typeof c !== 'object') return null;
  const u = Number.isInteger(c.user_id) ? getUser(c.user_id) : null;
  return { name: String(c.name ?? ''), phone: c.phone ? String(c.phone) : '', user: userRef(u), user_id: u ? u.id : (Number.isInteger(c.user_id) ? c.user_id : null),
    shared_by_self: !!u && u.id === m.sender_id };
}
const adminMessage = (m, history = {}) => {
  const s = m.sender_id ? getUser(m.sender_id) : null;
  const contact = contactOf(m);
  return { ...messageOut(m), sender: userRef(s), ...(contact ? { contact } : {}), edits: history[String(m.id)] || [], mark: q.get('SELECT note, created_at FROM admin_marks WHERE message_id = ?', m.id) || null,
    ...(m.tg_deleted ? { tg_deleted_info: deletedInfo(m) } : {}) };
};
const editHistory = (chatId) => {
  const history = {};
  for (const e of q.all(`SELECT ts, target_id, details FROM audit_log WHERE action = 'message.edit' AND chat_id = ? ORDER BY id`, chatId)) (history[e.target_id] ||= []).push({ ts: e.ts, ...JSON.parse(e.details || '{}') });
  return history;
};

// Full history of a chat, with who wrote each message and what happened to it afterwards.
// ?before pages back; ?after is the live feed (no journal entry); ?q ?kind ?author ?since ?until narrow it.
admin.get('/chats/:id/messages', (req, res) => {
  const id = int(req.params.id, 'id');
  if (!q.get('SELECT 1 AS x FROM chats WHERE id = ?', id)) throw new HttpError(404, 'not_found');
  const before = int(req.query.before, 'before', { optional: true });
  const after = int(req.query.after, 'after', { optional: true });
  const limit = pageSize(req.query.limit);
  const f = chatFilter(id, req.query);
  if (before === undefined && after === undefined) {
    audit(req.user.id, 'admin.view_chat', { target_type: 'chat', target_id: String(id), chat_id: id, ip: req.ip, ...(f.filtered ? { details: { filter: { q: req.query.q || undefined, kind: req.query.kind || undefined, author: req.query.author || undefined } } } : {}) });
  }
  if (after !== undefined) {
    const rows = q.all(`SELECT m.* FROM messages m WHERE ${f.where.join(' AND ')} AND m.id > ? ORDER BY m.id LIMIT ?`, ...f.params, after, limit);
    const history = rows.length ? editHistory(id) : {};
    return res.json({ messages: rows.map((m) => adminMessage(m, history)), has_more: false, deleted: [] });
  }
  // ?around=<message id>: a window of messages on both sides of one message (a search result opened in its conversation)
  const around = int(req.query.around, 'around', { optional: true });
  let page;
  let more;
  if (around !== undefined && before === undefined) {
    const le = place(around, '<=', 'm');
    const gt = place(around, '>', 'm');
    const older = q.all(`SELECT m.* FROM messages m WHERE ${f.where.join(' AND ')} AND ${le.sql} ORDER BY m.created_at DESC, m.id DESC LIMIT 41`, ...f.params, ...le.args);
    const newer = q.all(`SELECT m.* FROM messages m WHERE ${f.where.join(' AND ')} AND ${gt.sql} ORDER BY m.created_at, m.id LIMIT 40`, ...f.params, ...gt.args);
    page = [...older.slice(0, 40).reverse(), ...newer];
    more = older.length > 40;
  } else {
    const lt = before === undefined ? { sql: '1', args: [] } : place(before, '<', 'm');
    const rows = q.all(`SELECT m.* FROM messages m WHERE ${f.where.join(' AND ')} AND ${lt.sql} ORDER BY m.created_at DESC, m.id DESC LIMIT ?`, ...f.params, ...lt.args, limit + 1);
    page = rows.slice(0, limit).reverse();
    more = rows.length > limit;
  }
  const history = page.length ? editHistory(id) : {};
  const out = { messages: page.map((m) => adminMessage(m, history)), has_more: more };
  if (before === undefined) {
    // messages that were deleted by their authors / admins are kept in the journal
    out.deleted = q.all(`SELECT * FROM audit_log WHERE action = 'message.delete' AND chat_id = ? ORDER BY id DESC LIMIT 200`, id).map(auditOut);
    out.trash = q.all('SELECT id FROM trash WHERE chat_id = ?', id).map((r) => r.id);   // those of them that can be put back
    out.authors = [...new Set([
      ...q.all('SELECT DISTINCT import_author AS n FROM messages WHERE chat_id = ? AND import_author IS NOT NULL LIMIT 50', id).map((r) => r.n),
      ...q.all('SELECT u.name AS n FROM users u WHERE u.id IN (SELECT DISTINCT sender_id FROM messages WHERE chat_id = ?)', id).map((r) => r.n),
    ])].filter(Boolean).slice(0, 50);
    out.total = q.get(`SELECT COUNT(*) AS n FROM messages m WHERE ${f.where.join(' AND ')}`, ...f.params).n;
  } else out.deleted = [];
  res.json(out);
});

// The places of a word in the conversation, like the search of Telegram: the numbers of the messages that have it, the newest first.
// The conversation itself is not narrowed; the page jumps from one place to the next.
admin.get('/chats/:id/hits', (req, res) => {
  const id = int(req.params.id, 'id');
  if (!q.get('SELECT 1 AS x FROM chats WHERE id = ?', id)) throw new HttpError(404, 'not_found');
  const text = String(req.query.q ?? '').trim().slice(0, 100);
  // through the full-text index (a scan of a conversation of millions of messages would hold the whole server): three letters at least
  if ([...text].length < 3) return res.json({ ids: [], total: 0, short: true });
  const f = chatFilter(id, { ...req.query, q: '' });
  const tc = textCondition(text);
  if (!tc) return res.json({ ids: [], total: 0, short: true });
  f.where.push(tc.sql);
  f.params.push(...tc.args);
  audit(req.user.id, 'admin.view_chat', { target_type: 'chat', target_id: String(id), chat_id: id, ip: req.ip, details: { filter: { q: String(req.query.q).slice(0, 100), kind: req.query.kind || undefined, author: req.query.author || undefined } } });
  const total = q.get(`SELECT COUNT(*) AS n FROM messages m WHERE ${f.where.join(' AND ')}`, ...f.params).n;
  const ids = q.all(`SELECT m.id FROM messages m WHERE ${f.where.join(' AND ')} ORDER BY m.created_at DESC, m.id DESC LIMIT 2000`, ...f.params).map((r) => r.id);
  res.json({ ids, total });
});

// A message an administrator wants to come back to, with a note. The people in the chat never see it.
// the trash: what people deleted and what can still be put back
admin.get('/trash', (req, res) => {
  const chat = req.query.chat_id ? int(req.query.chat_id, 'chat_id') : null;
  if (chat && chatHiddenFrom(chat, req.user)) throw new HttpError(404, 'not_found');
  const term = req.query.q ? str(String(req.query.q), 'q', { max: 64 }) : '';
  const before = req.query.before ? int(req.query.before, 'before', { min: 1 }) : null;
  const r = listTrash({ chatId: chat, term, before, limit: 50 });
  const items = r.items.filter((t) => !chatHiddenFrom(t.chat_id, req.user)).map((t) => {
    const c = q.get('SELECT type, title FROM chats WHERE id = ?', t.chat_id);
    const peers = c?.type === 'direct' ? q.all('SELECT u.name FROM members m JOIN users u ON u.id = m.user_id WHERE m.chat_id = ?', t.chat_id).map((x) => x.name) : null;
    return { ...t, chat_title: peers ? peers.join(' ↔ ') : c?.title || `#${t.chat_id}`, author: t.sender_id ? getUser(t.sender_id)?.name || null : t.import_author, deleted_by_name: t.deleted_by ? getUser(t.deleted_by)?.name || null : null };
  });
  res.json({ trash: items, items, more: r.more, totals: trashTotals(), days: TRASH_DAYS });
});
admin.delete('/trash/:id', (req, res) => {
  const id = int(req.params.id, 'id');
  const t = q.get('SELECT chat_id FROM trash WHERE id = ?', id);
  if (t && chatHiddenFrom(t.chat_id, req.user)) throw new HttpError(404, 'not_found');
  purgeOne(id, req.user.id, req.ip);
  res.json({ ok: true });
});
admin.post('/trash/:id/restore', (req, res) => {
  const id = int(req.params.id, 'id');
  const t = q.get('SELECT chat_id FROM trash WHERE id = ?', id);
  if (t && chatHiddenFrom(t.chat_id, req.user)) throw new HttpError(404, 'not_found');
  res.json({ message: restoreTrash(id, req.user.id, req.ip) });
});

admin.post('/messages/:id/mark', (req, res) => {
  const id = int(req.params.id, 'id');
  const m = q.get('SELECT chat_id FROM messages WHERE id = ?', id);
  if (!m) throw new HttpError(404, 'not_found');
  hiddenChat(req, m.chat_id);
  const note = str(String(req.body?.note ?? ''), 'note', { max: 500 });
  q.run('INSERT INTO admin_marks (message_id, chat_id, note, admin_id, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(message_id) DO UPDATE SET note = excluded.note, admin_id = excluded.admin_id, created_at = excluded.created_at', id, m.chat_id, note, req.user.id, now());
  audit(req.user.id, 'admin.message_mark', { target_type: 'message', target_id: String(id), chat_id: m.chat_id, ip: req.ip });
  res.json({ ok: true });
});
admin.delete('/messages/:id/mark', (req, res) => {
  const id = int(req.params.id, 'id');
  const m = q.get('SELECT chat_id FROM admin_marks WHERE message_id = ?', id);
  if (m) hiddenChat(req, m.chat_id);
  q.run('DELETE FROM admin_marks WHERE message_id = ?', id);
  if (m) audit(req.user.id, 'admin.message_unmark', { target_type: 'message', target_id: String(id), chat_id: m.chat_id, ip: req.ip });
  res.json({ ok: true });
});

// A summary of a conversation: who wrote how much, of what kind, from when to when.
admin.get('/chats/:id/stats', (req, res) => {
  const id = int(req.params.id, 'id');
  if (!q.get('SELECT 1 AS x FROM chats WHERE id = ?', id)) throw new HttpError(404, 'not_found');
  const one = (sql) => q.get(sql, id).n;
  res.json({
    total: one('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?'),
    edited: one('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND edited_at IS NOT NULL'),
    links: one("SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND text LIKE '%http%'"),
    marked: one('SELECT COUNT(*) AS n FROM admin_marks WHERE chat_id = ?'),
    deleted: one("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'message.delete' AND chat_id = ?"),
    files_bytes: one('SELECT COALESCE(SUM(f.size), 0) AS n FROM messages m JOIN files f ON f.id = m.file_id WHERE m.chat_id = ?'),
    first_at: one('SELECT MIN(created_at) AS n FROM messages WHERE chat_id = ?'),
    last_at: one('SELECT MAX(created_at) AS n FROM messages WHERE chat_id = ?'),
    by_author: q.all(`SELECT COALESCE(m.import_author, u.name, '—') AS name, MIN(u.id) AS user_id, COUNT(*) AS n, MIN(m.created_at) AS first_at, MAX(m.created_at) AS last_at
      FROM messages m LEFT JOIN users u ON u.id = m.sender_id WHERE m.chat_id = ? GROUP BY 1 ORDER BY n DESC LIMIT 50`, id),
    // like the "shared media" of Telegram: how many of each, and the same names open the list (?kind=)
    media: Object.fromEntries(['photo', 'video', 'file', 'audio', 'link', 'voicemsg', 'gif'].map((k) => [k, one(`SELECT COUNT(*) AS n FROM messages m WHERE m.chat_id = ? AND ${KIND_SQL[k]}`)])),
    by_kind: q.all('SELECT kind, COUNT(*) AS n FROM messages WHERE chat_id = ? GROUP BY kind ORDER BY n DESC', id),
  });
});

// Where to go: a message by its number, or the first one from a moment on (the last one when there is none after it).
admin.get('/chats/:id/find', (req, res) => {
  const id = int(req.params.id, 'id');
  const mid = int(req.query.id, 'id', { optional: true });
  const at = int(req.query.at, 'at', { optional: true });
  if (mid === undefined && at === undefined) throw new HttpError(400, 'invalid_input');
  const row = mid !== undefined
    ? q.get('SELECT id FROM messages WHERE id = ? AND chat_id = ?', mid, id)
    : q.get('SELECT id FROM messages WHERE chat_id = ? AND created_at >= ? ORDER BY created_at, id LIMIT 1', id, at) || q.get('SELECT id FROM messages WHERE chat_id = ? ORDER BY created_at DESC, id DESC LIMIT 1', id);
  if (!row) throw new HttpError(404, 'not_found');
  res.json({ id: row.id });
});

// Exports of messages: download at once, or hand out a link with limits (time, number of downloads, password); links can be revoked.
const exportSpec = (src) => ({
  scope: src.scope === 'user' ? 'user' : src.scope === 'message' ? 'message' : 'chat', scope_id: int(src.scope_id ?? src.id, 'scope_id'), format: FORMATS[src.format] ? src.format : 'zip', media: src.media === true || src.media === '1',
  since: src.since ? int(src.since, 'since', { min: 0 }) : null, until: src.until ? int(src.until, 'until', { min: 0 }) : null,
});
// a link carries its secret address, so the others see and change only the links they made themselves
admin.get('/exports', (req, res) => res.json({ links: listLinks().filter((l) => isOwner(req.user) || l.created_by === req.user.id) }));
const ownLink = (req, id) => {
  const l = q.get('SELECT created_by FROM export_links WHERE id = ?', id);
  if (l && !isOwner(req.user) && l.created_by !== req.user.id) throw new HttpError(403, 'no_permission');
};
const exportAllowed = (req, spec) => {
  if (isOwner(req.user)) return;
  if (spec.scope === 'chat') hiddenChat(req, spec.scope_id);
  if (spec.scope === 'message') hiddenChat(req, q.get('SELECT chat_id FROM messages WHERE id = ?', spec.scope_id)?.chat_id ?? 0);
  if (spec.scope === 'user' && personHiddenFrom(spec.scope_id, req.user)) throw new HttpError(403, 'no_permission');
};
admin.get('/exports/now', async (req, res) => {
  const spec = exportSpec(req.query);
  exportAllowed(req, spec);
  const about = describeScope(spec.scope, spec.scope_id);
  audit(req.user.id, 'admin.export_data', { target_type: spec.scope, target_id: String(spec.scope_id), chat_id: spec.scope === 'chat' ? spec.scope_id : null, ip: req.ip, details: { title: about.title, format: spec.format, media: spec.media } });
  await streamExport(res, { ...spec, viewer: req.user });
});
admin.post('/exports', (req, res) => {
  exportAllowed(req, exportSpec(req.body || {}));
  const l = createLink(req.user.id, req.body || {});
  audit(req.user.id, 'admin.export_link', { target_type: l.scope, target_id: String(l.scope_id), chat_id: l.scope === 'chat' ? l.scope_id : null, ip: req.ip, details: { title: l.title, format: l.format, media: l.media, expires_at: l.expires_at, view: l.view, allow_download: l.allow_download, max_views: l.max_views, max_downloads: l.max_downloads, password: l.password } });
  res.status(201).json({ link: l });
});
admin.patch('/exports/:id', (req, res) => {
  const id = int(req.params.id, 'id');
  ownLink(req, id);
  const l = extendLink(id, req.body?.extend_hours);
  audit(req.user.id, 'admin.export_extend', { target_type: 'export', target_id: String(id), ip: req.ip, details: { expires_at: l.expires_at } });
  res.json({ link: l });
});
admin.delete('/exports/:id', (req, res) => {
  const id = int(req.params.id, 'id');
  ownLink(req, id);
  revokeLink(id);
  audit(req.user.id, 'admin.export_revoke', { target_type: 'export', target_id: String(id), ip: req.ip });
  res.json({ ok: true });
});

// The daily check that everything is recorded: the last runs, and a button to run it now.
admin.get('/integrity', (_req, res) => res.json({ state: integrityState(), runs: lastRuns(14) }));
admin.post('/integrity/run', (req, res) => {
  if (integrityState().running) return res.json({ started: false, running: true });
  audit(req.user.id, 'admin.integrity_run', { ip: req.ip });
  runIntegrity('manual').catch(() => {});
  res.json({ started: true });
});

// Search across the messages: the words themselves (any letter case) or the meaning of a phrase. Every search is written to the journal.
admin.get('/search', async (req, res) => {
  // narrowing: a kind of message (photo, video, voice...), a person, a period, a type of chat; the words may then be left out
  const narrow = chatFilter(0, { ...req.query, q: '' });
  const ct = String(req.query.chat_type ?? '');
  if (ct && !['direct', 'group', 'channel'].includes(ct)) throw new HttpError(400, 'invalid_input');
  const where = narrow.where.slice(1);
  const wparams = narrow.params.slice(1);
  if (ct) { where.push('m.chat_id IN (SELECT id FROM chats WHERE type = ?)'); wparams.push(ct); }
  const filtered = where.length > 0;
  const term = filtered && !String(req.query.q ?? '').trim() ? '' : str(String(req.query.q ?? ''), 'q', { min: 2, max: 200 });
  const meaning = req.query.mode === 'meaning' && !!term;
  const chatId = int(req.query.chat_id, 'chat_id', { optional: true });
  audit(req.user.id, 'admin.search', { target_type: chatId !== undefined ? 'chat' : null, target_id: chatId !== undefined ? String(chatId) : null, chat_id: chatId ?? null, ip: req.ip, details: { q: term.slice(0, 100), mode: meaning ? 'meaning' : 'text', ...(filtered ? { kind: req.query.kind || undefined, author: req.query.author || undefined, chat_type: ct || undefined } : {}) } });
  let rows;
  let scores = new Map();
  if (meaning) {
    if (term.length < 3) throw new HttpError(400, 'invalid_input');
    const { ranked } = await rankByMeaning(term, { chatId, limit: 30 });
    rows = ranked.map((r) => q.get('SELECT * FROM messages WHERE id = ?', r.id)).filter(Boolean);
    scores = new Map(ranked.map((r) => [r.id, r.score]));
  } else {
    // the whole history at once: words of three letters or more go through the full-text index (text, speech of voice messages, file names), shorter ones are matched on what it left
    const conds = [...where];
    const args = [...wparams];
    const tc = textCondition(term);
    if (tc) { conds.push(tc.sql); args.push(...tc.args); } else if (term.trim()) return res.json({ results: [], mode: 'text' });   // words with nothing to look for (only signs)
    if (chatId !== undefined) { conds.push('m.chat_id = ?'); args.push(chatId); }
    const hidden = hiddenChatSql(req.user);
    rows = q.all(`SELECT m.* FROM messages m WHERE ${conds.join(' AND ')} AND m.chat_id NOT IN (SELECT c.id FROM chats c WHERE ${hidden.sql}) ORDER BY m.created_at DESC, m.id DESC LIMIT 60`, ...args, ...hidden.params);
  }
  rows = rows.filter((m) => !chatHiddenFrom(m.chat_id, req.user));
  res.json({ results: rows.map((m) => ({ ...adminMessage(m), score: scores.get(m.id) ?? null })), mode: meaning ? 'meaning' : 'text' });
});

const KIND_LABEL = { image: 'Фото', video: 'Видео', voice: 'Голосовое', audio: 'Аудио', file: 'Файл', location: 'Геопозиция', call: 'Звонок', sticker: 'Стикер', poll: 'Опрос' };
// The whole conversation (with the filters) as a text file or a page: for the record, or for sending to somebody.
admin.get('/chats/:id/export', (req, res) => {
  const id = int(req.params.id, 'id');
  const chat = q.get('SELECT * FROM chats WHERE id = ?', id);
  if (!chat) throw new HttpError(404, 'not_found');
  const format = req.query.format === 'html' ? 'html' : 'txt';
  const f = chatFilter(id, req.query);
  const rows = q.all(`SELECT m.* FROM messages m WHERE ${f.where.join(' AND ')} ORDER BY m.created_at, m.id LIMIT 100000`, ...f.params);
  audit(req.user.id, 'admin.export_chat', { target_type: 'chat', target_id: String(id), chat_id: id, ip: req.ip, details: { format, messages: rows.length } });
  const stamp = (t) => new Date(t).toISOString().replace('T', ' ').slice(0, 19);
  const items = rows.map((m) => {
    const who = m.import_author || getUser(m.sender_id)?.name || '—';
    const what = m.kind === 'text' ? m.text : `[${KIND_LABEL[m.kind] || m.kind}]${m.text ? ` ${m.text}` : ''}`;
    return { when: stamp(m.created_at), who, what: `${what}${m.tg_deleted ? ' (удалено в Телеграме)' : ''}` };
  });
  const title = chat.title || `Чат ${id}`;
  const safe = encodeURIComponent(title.replace(/[^\p{L}\p{N} _-]+/gu, '').trim() || `chat-${id}`);
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${safe}.${format}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (format === 'txt') {
    res.type('text/plain; charset=utf-8').send(`${title}\n${'='.repeat(Math.min(60, title.length))}\n\n${items.map((i) => `[${i.when}] ${i.who}: ${i.what}`).join('\n')}\n`);
    return;
  }
  const esc = (x) => String(x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  // a page that reads like the chat: bubbles, a side for each person, days as dividers, small pictures inside the file
  let inline = 0;
  const picture = (m) => {
    if (m.kind !== 'image' || !m.file_id || inline > 15_000_000) return '';
    try {
      const thumb = `${filePath(m.file_id)}.thumb`;
      const src = fs.existsSync(thumb) ? thumb : (fs.statSync(filePath(m.file_id)).size <= 250_000 ? filePath(m.file_id) : null);
      if (!src) return '';
      const buf = fs.readFileSync(src);
      inline += buf.length;
      const mime = src === thumb ? 'image/jpeg' : (q.get('SELECT mime FROM files WHERE id = ?', m.file_id)?.mime || 'image/jpeg');
      return `<img alt="" src="data:${mime};base64,${buf.toString('base64')}">`;
    } catch { return ''; }
  };
  const people = [...new Set(rows.map((m) => m.import_author || getUser(m.sender_id)?.name || '—'))];
  const day = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Tashkent' });
  const hm = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tashkent' });
  let lastDay = '';
  const body = rows.map((m, n) => {
    const who = people.indexOf(m.import_author || getUser(m.sender_id)?.name || '—');
    const name = people[who];
    const d = day.format(m.created_at);
    const sep = d !== lastDay ? `<div class="d"><span>${esc(d)}</span></div>` : '';
    lastDay = d;
    const same = n > 0 && !sep && (rows[n - 1].import_author || getUser(rows[n - 1].sender_id)?.name || '—') === name;
    const label = m.kind === 'text' ? '' : `<div class="k">${esc(KIND_LABEL[m.kind] || m.kind)}${m.duration ? ` · ${Math.floor(m.duration / 60)}:${String(m.duration % 60).padStart(2, '0')}` : ''}</div>`;
    const file = m.file_id && m.kind !== 'image' ? q.get('SELECT name FROM files WHERE id = ?', m.file_id)?.name : '';
    return `${sep}<div class="r s${who % 2}"><div class="m${m.tg_deleted ? ' x' : ''}">${same ? '' : `<div class="w c${who % 6}">${esc(name)}</div>`}${picture(m)}${label}${file ? `<div class="f">📎 ${esc(file)}</div>` : ''}${m.text ? `<div class="b">${esc(m.text)}</div>` : ''}<span class="t">${esc(hm.format(m.created_at))}${m.edited_at ? ' · изменено' : ''}${m.tg_deleted ? ' · удалено в Телеграме' : ''}</span></div></div>`;
  }).join('\n');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox");
  res.type('text/html; charset=utf-8').send(`<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>
:root{color-scheme:light}body{font:15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;background:#efe7d0;color:#1d1d1f}
header{position:sticky;top:0;background:#fbc700;padding:10px 16px;box-shadow:0 1px 4px #0003}header h1{margin:0;font-size:1.05rem}header small{opacity:.7}
main{max-width:760px;margin:0 auto;padding:10px 10px 40px}.d{text-align:center;margin:14px 0 6px}.d span{background:#0000001f;color:#fff;border-radius:999px;padding:3px 12px;font-size:.78rem}
.r{display:flex;margin:2px 0}.r.s1{justify-content:flex-end}.m{max-width:80%;background:#fff;border-radius:14px 14px 14px 4px;padding:6px 10px 4px;box-shadow:0 1px 2px #0002;overflow-wrap:anywhere}
.s1 .m{background:#fff3b8;border-radius:14px 14px 4px 14px}.m.x{opacity:.65}.w{font-weight:700;font-size:.85rem}.c0{color:#b25e00}.c1{color:#1c7c3a}.c2{color:#1c5fa8}.c3{color:#9b2d8f}.c4{color:#a82d2d}.c5{color:#00796b}
.b{white-space:pre-wrap}.k{color:#7a6a2e;font-size:.85rem}.f{font-size:.85rem}.t{display:block;text-align:right;color:#888;font-size:.7rem;margin-top:2px}img{display:block;max-width:100%;max-height:320px;border-radius:10px;margin:4px 0}
@media print{header{position:static;box-shadow:none}body{background:#fff}.m{box-shadow:none;border:1px solid #ddd;break-inside:avoid}}
</style>
<header><h1>${esc(title)}</h1><small>${rows.length} сообщ. · ${esc(rows.length ? `${day.format(rows[0].created_at)} — ${day.format(rows[rows.length - 1].created_at)}` : '')}</small></header>
<main>${body}</main>
</html>`);
});

admin.get('/audit', (req, res) => {
  const where = [];
  const params = [];
  if (req.query.actor) { where.push('actor_id = ?'); params.push(int(req.query.actor, 'actor')); }
  if (req.query.chat) { where.push('chat_id = ?'); params.push(int(req.query.chat, 'chat')); }
  if (req.query.action) { where.push('action LIKE ?'); params.push(`${str(String(req.query.action), 'action', { max: 40 })}%`); }
  if (req.query.since) { where.push('ts >= ?'); params.push(int(req.query.since, 'since', { min: 0 })); }
  if (req.query.until) { where.push('ts <= ?'); params.push(int(req.query.until, 'until', { min: 0 })); }
  if (req.query.before) { where.push('id < ?'); params.push(int(req.query.before, 'before')); }
  const limit = pageSize(req.query.limit);
  const rows = q.all(
    `SELECT * FROM audit_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`, ...params, limit + 1,
  );
  res.json({ events: rows.slice(0, limit).filter((r) => !r.chat_id || !chatHiddenFrom(r.chat_id, req.user)).map(auditOut), has_more: rows.length > limit });
});

// Any stored file (attachments, avatars) — for reviewing what was sent.
admin.get('/files/:id', async (req, res) => {
  const f = q.get('SELECT * FROM files WHERE id = ?', str(req.params.id, 'id', { min: 8, max: 40 }));
  if (!f || !fs.existsSync(filePath(f.id))) throw new HttpError(404, 'not_found');
  if (f.chat_id) hiddenChat(req, f.chat_id);
  for (const m of q.all('SELECT DISTINCT chat_id FROM messages WHERE file_id = ?', f.id)) hiddenChat(req, m.chat_id);
  audit(req.user.id, 'admin.view_file', { target_type: 'file', target_id: f.id, ip: req.ip, details: { name: f.name } });
  const ext = (String(f.name).split('.').pop() || '').toLowerCase();
  const inlineMedia = /^(image\/(jpeg|png|gif|webp)|audio\/|video\/)/.test(f.mime);
  const pdf = f.mime === 'application/pdf' || ext === 'pdf';
  const text = !inlineMedia && !pdf && ['txt', 'csv', 'log', 'json', 'md'].includes(ext);
  const inline = inlineMedia || pdf || text || !!OFFICE[ext];
  const alt = inlineMedia && req.query.download !== '1' ? await playableFor(f, req.headers['user-agent']).catch(() => null) : null;   // an old voice message or video an iPhone cannot play as it is
  if (alt) res.setHeader('Vary', 'User-Agent');
  // a document is shown where the browser can show it (PDF, text) and is handed over with its real type otherwise (Word, Excel...), so the system opens it in the right program
  res.setHeader('Content-Type', inlineMedia ? (alt?.mime || f.mime) : pdf ? 'application/pdf' : text ? 'text/plain; charset=utf-8' : OFFICE[ext] || 'application/octet-stream');
  res.setHeader('Content-Disposition', `${inline && req.query.download !== '1' ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // the PDF viewer of a browser does not work inside a sandboxed document, so a PDF gets a CSP without the sandbox (it has no scripts of ours to run)
  res.setHeader('Content-Security-Policy', pdf ? "default-src 'none'; object-src 'self'; style-src 'unsafe-inline'; img-src data:" : "default-src 'none'; sandbox");
  res.sendFile(alt?.path || filePath(f.id), { dotfiles: 'allow', cacheControl: false });
});

// ------------------------------------------------------------------ account control

/** Block / unblock an account: all its sessions end at once and it cannot sign in. */
admin.post('/users/:id/ban', (req, res) => {
  const u = target(req);
  if (u.id === req.user.id) throw new HttpError(400, 'cannot_self');
  const banned = req.body?.banned !== false;
  if (banned && u.is_admin) throw new HttpError(400, 'cannot_ban_admin');
  const reason = banned ? str(String(req.body?.reason ?? ''), 'reason', { max: 200 }) : null;
  q.run('UPDATE users SET banned_at = ?, ban_reason = ? WHERE id = ?', banned ? now() : null, reason, u.id);
  if (banned) {
    for (const s of q.all('SELECT id FROM sessions WHERE user_id = ? AND revoked = 0', u.id)) dropSession(s.id);
    q.run('UPDATE sessions SET revoked = 1 WHERE user_id = ?', u.id);
  }
  audit(req.user.id, banned ? 'admin.ban_user' : 'admin.unban_user', { target_type: 'user', target_id: String(u.id), ip: req.ip, details: { reason } });
  res.json({ ok: true, banned });
});

/** Sign the account out everywhere. */
admin.post('/users/:id/logout', (req, res) => {
  const u = target(req);
  for (const s of q.all('SELECT id FROM sessions WHERE user_id = ? AND revoked = 0', u.id)) dropSession(s.id);
  q.run('UPDATE sessions SET revoked = 1 WHERE user_id = ?', u.id);
  audit(req.user.id, 'admin.logout_user', { target_type: 'user', target_id: String(u.id), ip: req.ip });
  res.json({ ok: true });
});

/** The password is given only here, by the main administrator: typed by them or made up by the server; shown once, never written to the journal; the old sessions end. */
admin.post('/users/:id/password', (req, res) => {
  ownerOnly(req);
  const u = target(req);
  if (u.id === req.user.id) throw new HttpError(400, 'cannot_self');
  if (u.is_bot) throw new HttpError(400, 'invalid_input');
  if (u.is_admin && u.admin_pass) throw new HttpError(400, 'admin_account');   // an administrator's own password is not this one
  let login = u.username;
  if (!login) {   // an account without a login gets one together with the password
    login = String(req.body?.username ?? '').replace(/^@/, '').trim();
    if (!login) throw new HttpError(400, 'no_login');
    if (!/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(login)) throw new HttpError(400, 'invalid_username');
    if (q.get('SELECT 1 AS x FROM users WHERE username = ? COLLATE NOCASE AND id != ?', login, u.id)) throw new HttpError(409, 'username_taken');
    q.run('UPDATE users SET username = ? WHERE id = ?', login, u.id);
  }
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  const typed = req.body?.password;
  if (typed !== undefined && typed !== null && typed !== '' && (typeof typed !== 'string' || typed.length < 8 || typed.length > 200)) throw new HttpError(400, 'weak_password');
  const password = typed ? typed : Array.from({ length: 12 }, () => abc[crypto.randomInt(abc.length)]).join('');
  q.run('UPDATE users SET pw_hash = ? WHERE id = ?', hashPassword(password), u.id);
  for (const s of q.all('SELECT id FROM sessions WHERE user_id = ? AND revoked = 0', u.id)) dropSession(s.id);
  q.run('UPDATE sessions SET revoked = 1 WHERE user_id = ?', u.id);
  audit(req.user.id, 'admin.reset_password', { target_type: 'user', target_id: String(u.id), ip: req.ip });
  res.json({ ok: true, login, password });
});

/** Promote / demote a super administrator. The last one cannot be removed. */
admin.post('/users/:id/admin', (req, res) => {
  ownerOnly(req);
  const u = target(req);
  const on = req.body?.is_admin === true;
  if (u.is_bot) throw new HttpError(400, 'invalid_input');
  if (!on && isOwner(u)) throw new HttpError(400, 'last_admin');
  if (!on && u.is_admin && q.get('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1').n <= 1) throw new HttpError(400, 'last_admin');
  q.run("UPDATE users SET is_admin = ?, admin_perms = NULL, admin_read_mode = 'all' WHERE id = ?", on ? 1 : 0, u.id); // rights are chosen each time, they do not come back by themselves
  q.run('DELETE FROM admin_read_people WHERE admin_id = ?', u.id);
  audit(req.user.id, on ? 'admin.grant_admin' : 'admin.revoke_admin', { target_type: 'user', target_id: String(u.id), ip: req.ip });
  res.json({ ok: true, is_admin: on });
});

/** Delete an account with its personal chats; messages it wrote in groups stay (shown as a deleted user). */
admin.delete('/users/:id', (req, res) => {
  const u = target(req);
  if (u.id === req.user.id) throw new HttpError(400, 'cannot_self');
  if (u.is_admin) throw new HttpError(400, 'cannot_ban_admin');
  const chats = q.all("SELECT c.id FROM chats c JOIN members m ON m.chat_id = c.id WHERE m.user_id = ? AND c.type = 'direct'", u.id).map((r) => r.id);
  const watchers = new Map(chats.map((id) => [id, memberIds(id).filter((x) => x !== u.id)]));
  const fileIds = [];
  tx(() => {
    for (const id of chats) {
      fileIds.push(...q.all('SELECT id FROM files WHERE chat_id = ?', id).map((r) => r.id));
      q.run('DELETE FROM chats WHERE id = ?', id);
    }
    fileIds.push(...q.all('SELECT id FROM files WHERE owner_id = ? AND chat_id IS NULL', u.id).map((r) => r.id));
    for (const s of q.all('SELECT id FROM sessions WHERE user_id = ?', u.id)) dropSession(s.id);
    bridgeCleanup(u.id);
    q.run('DELETE FROM users WHERE id = ?', u.id);
  });
  for (const f of fileIds) removeFile(f);
  for (const [id, uids] of watchers) emit(uids, { type: EVENTS.CHAT_REMOVE, chat_id: id });
  audit(req.user.id, 'admin.delete_user', { target_type: 'user', target_id: String(u.id), ip: req.ip, details: { name: u.name, username: u.username } });
  res.json({ ok: true });
});

/**
 * Free the disk: the files of one person (what they sent and what the copy of their Telegram holds), the messages stay.
 * A mirrored message whose file is gone is put on the "do not fetch again" list, otherwise the next pass would download it anew.
 * Filters: kinds (image, video, audio, file), a chat, older than N days.
 */
const PURGE_KINDS = { image: "f.mime LIKE 'image/%'", video: "f.mime LIKE 'video/%'", audio: "f.mime LIKE 'audio/%'", file: "f.mime NOT LIKE 'image/%' AND f.mime NOT LIKE 'video/%' AND f.mime NOT LIKE 'audio/%'" };
function purgeFilter(req) {
  const u = target(req);
  const b = { ...req.query, ...(req.body || {}) };
  const kinds = String(b.kinds || '').split(',').filter((k) => PURGE_KINDS[k]);
  const where = ['(f.owner_id = ? OR f.chat_id IN (SELECT chat_id FROM tg_chats WHERE user_id = ?))', 'f.chat_id IS NOT NULL'];
  const args = [u.id, u.id];
  if (kinds.length) where.push(`(${kinds.map((k) => PURGE_KINDS[k]).join(' OR ')})`);
  // personal chats, groups, channels (a copy of a Telegram chat counts as what it is in Telegram)
  const types = String(b.chat_types || '').split(',').filter((t) => ['direct', 'group', 'channel'].includes(t));
  if (b.chat_types && !types.length) where.push('0');   // a choice was made, and nothing valid is in it: nothing is deleted
  if (types.length && types.length < 3) {
    where.push(`f.chat_id IN (SELECT c.id FROM chats c LEFT JOIN tg_chats tgk ON tgk.chat_id = c.id WHERE ${TG_TYPE} IN (${types.map(() => '?').join(',')}))`);
    args.push(...types);
  }
  if (b.chat_id) { where.push('f.chat_id = ?'); args.push(int(b.chat_id, 'chat_id')); }
  if (b.older_days) { where.push('f.created_at < ?'); args.push(now() - int(b.older_days, 'older_days', { min: 1, max: 3650 }) * 86400_000); }
  // a profile photo, a sticker or a story is not "data in chats": only files that a message or a chat holds
  where.push('(EXISTS (SELECT 1 FROM messages m WHERE m.file_id = f.id))');
  return { u, sql: where.join(' AND '), args };
}

admin.get('/users/:id/purge', (req, res) => {
  const { sql, args } = purgeFilter(req);
  const total = q.get(`SELECT COUNT(*) files, COALESCE(SUM(f.size),0) bytes FROM files f WHERE ${sql}`, ...args);
  const by = {};
  for (const [k, cond] of Object.entries(PURGE_KINDS)) by[k] = q.get(`SELECT COUNT(*) files, COALESCE(SUM(f.size),0) bytes FROM files f WHERE ${sql} AND ${cond}`, ...args);
  const types = {};
  for (const t of ['direct', 'group', 'channel']) types[t] = q.get(`SELECT COUNT(*) files, COALESCE(SUM(f.size),0) bytes FROM files f WHERE ${sql} AND f.chat_id IN (SELECT c.id FROM chats c LEFT JOIN tg_chats tgk ON tgk.chat_id = c.id WHERE ${TG_TYPE} = ?)`, ...args, t);
  res.json({ ...total, by, types });
});

admin.post('/users/:id/purge', (req, res) => {
  if (req.body?.confirm !== true) throw new HttpError(400, 'confirm_required');
  const { u, sql, args } = purgeFilter(req);
  const ids = q.all(`SELECT f.id, f.size FROM files f WHERE ${sql}`, ...args);
  const t = now();
  tx(() => {
    for (const f of ids) {
      q.run("INSERT OR IGNORE INTO tg_media_skip (message_id, reason, at) SELECT m.id, 'purged', ? FROM messages m WHERE m.file_id = ? AND m.import_key LIKE 'tg:%'", t, f.id);
      q.run('DELETE FROM files WHERE id = ?', f.id);
    }
  });
  for (const f of ids) removeFile(f.id);
  const bytes = ids.reduce((a, f) => a + f.size, 0);
  audit(req.user.id, 'admin.purge_files', { target_type: 'user', target_id: String(u.id), ip: req.ip, details: { files: ids.length, bytes, kinds: req.body?.kinds || '', chat_types: req.body?.chat_types || '', chat_id: req.body?.chat_id || null, older_days: req.body?.older_days || null } });
  res.json({ ok: true, files: ids.length, bytes });
});

// the automatic cleaning of the disk: the rule, what it would take now, and a button to do it at once
admin.get('/autoclean', (_req, res) => {
  const rule = getRule();
  const d = fsDisk();
  res.json({ rule, preview: cleanPreview(rule), last: cleanState.last, disk: d });
});
admin.put('/autoclean', (req, res) => {
  const rule = saveRule(req.body || {});
  audit(req.user.id, 'admin.autoclean_set', { ip: req.ip, details: rule });
  res.json({ rule, preview: cleanPreview(rule) });
});
admin.post('/autoclean/run', (req, res) => {
  if (req.body?.confirm !== true) throw new HttpError(400, 'confirm_required');
  res.json(runAutoclean({ force: true, by: req.user.id, ip: req.ip }));
});

// ------------------------------------------------------------------ which version of the app people have
const APP_UA = /SuhbatApp\/(\d+)\.(\d+)\.(\d+)/;
const vnum = (m) => Number(m[1]) * 1e6 + Number(m[2]) * 1e3 + Number(m[3]);
function appVersions() {
  const latest = newestApk();
  const since = now() - 30 * 86400_000;
  const people = new Map();   // user -> the newest Android session
  for (const s of q.all('SELECT s.user_id, s.device, s.last_active, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.revoked = 0 AND s.last_active > ? AND u.is_bot = 0 AND u.banned_at IS NULL', since)) {
    const m = APP_UA.exec(s.device);
    if (!m || !/Android/i.test(s.device)) continue;
    const prev = people.get(s.user_id);
    if (!prev || prev.last_active < s.last_active) people.set(s.user_id, { id: s.user_id, name: s.name, version: `${m[1]}.${m[2]}.${m[3]}`, v: vnum(m), last_active: s.last_active });
  }
  const list = [...people.values()].sort((a, b) => a.v - b.v || b.last_active - a.last_active);
  const groups = new Map();
  for (const p of list) groups.set(p.version, (groups.get(p.version) || 0) + 1);
  const old = latest ? list.filter((p) => p.v < latest.v) : [];
  return { latest: latest?.version || null, groups: [...groups].map(([version, users]) => ({ version, users })), outdated: old.map(({ id, name, version, last_active }) => ({ id, name, version, last_active })) };
}
admin.get('/app-versions', (_req, res) => res.json(appVersions()));
admin.post('/app-versions/remind', (req, res) => {
  if (req.body?.confirm !== true) throw new HttpError(400, 'confirm_required');
  const r = appVersions();
  if (!r.latest) throw new HttpError(404, 'not_found');
  const link = `${config.publicUrl || 'https://suhbat-dosh.uz'}/download`;
  for (const p of r.outdated) serviceMessage(p.id, `📲 Вышла новая версия приложения ${r.latest} (у вас ${p.version}). Скачать: ${link}`);
  audit(req.user.id, 'admin.app_remind', { ip: req.ip, details: { latest: r.latest, sent: r.outdated.length } });
  res.json({ sent: r.outdated.length });
});

// ------------------------------------------------------------------ maintenance banner
admin.get('/maintenance', (_req, res) => res.json({ maintenance: currentMaintenance() }));
admin.put('/maintenance', (req, res) => {
  const m = saveMaintenance(req.body?.text, req.body?.until);
  audit(req.user.id, 'admin.maintenance', { ip: req.ip, details: { on: !!m, until: m?.until ?? null } });
  emitAll({ type: EVENTS.MAINTENANCE, maintenance: m });
  res.json({ maintenance: m });
});

// ------------------------------------------------------------------ registration, invitations
admin.get('/settings', (_req, res) => {
  res.json({ registration: registrationMode(), modes: REGISTRATION_MODES, set: getSetting('registration') !== null, quota_default_mb: Number(getSetting('quota_default_mb', String(DEFAULT_QUOTA_MB))), gcall_max: roomMax(), gcall_max_top: ROOM_MAX_TOP, stories_audience: getSetting('stories_audience', '0') === '1' });
});

admin.put('/settings', (req, res) => {
  if (req.body?.quota_default_mb !== undefined) {
    const mb = int(req.body.quota_default_mb, 'quota_default_mb', { min: 0, max: 1_000_000 });
    setSetting('quota_default_mb', mb);
    audit(req.user.id, 'admin.settings', { ip: req.ip, details: { quota_default_mb: mb } });
    if (req.body.registration === undefined && req.body.gcall_max === undefined && req.body.stories_audience === undefined) return res.json({ quota_default_mb: mb });
  }
  if (req.body?.gcall_max !== undefined) {
    const n = int(req.body.gcall_max, 'gcall_max', { min: 2, max: ROOM_MAX_TOP });
    setSetting('gcall_max', n);
    audit(req.user.id, 'admin.settings', { ip: req.ip, details: { gcall_max: n } });
    if (req.body.registration === undefined) return res.json({ gcall_max: n });
  }
  if (req.body?.stories_audience !== undefined) {
    setSetting('stories_audience', req.body.stories_audience ? '1' : '0');
    audit(req.user.id, 'admin.settings', { ip: req.ip, details: { stories_audience: !!req.body.stories_audience } });
    if (req.body.registration === undefined) return res.json({ stories_audience: !!req.body.stories_audience });
  }
  const mode = req.body?.registration;
  if (!REGISTRATION_MODES.includes(mode)) throw new HttpError(400, 'invalid_input');
  setSetting('registration', mode);
  audit(req.user.id, 'admin.settings', { ip: req.ip, details: { registration: mode } });
  return res.json({ registration: mode });
});

const inviteOut = (i) => ({
  id: i.id, code: i.code, note: i.note, created_at: i.created_at, expires_at: i.expires_at, max_uses: i.max_uses, uses: i.uses,
  active: i.uses < i.max_uses && (!i.expires_at || i.expires_at > now()),
});

admin.get('/invites', (_req, res) => {
  res.json({ invites: q.all('SELECT * FROM invites ORDER BY id DESC LIMIT 200').map(inviteOut) });
});

admin.post('/invites', (req, res) => {
  const b = req.body || {};
  const code = createInvite({
    by: req.user.id, note: str(String(b.note ?? ''), 'note', { max: 120 }),
    maxUses: int(b.max_uses ?? 1, 'max_uses', { min: 1, max: 1000 }), ttlDays: int(b.ttl_days ?? 0, 'ttl_days', { min: 0, max: 365 }),
  });
  audit(req.user.id, 'admin.invite_create', { ip: req.ip, details: { max_uses: b.max_uses ?? 1 } });
  res.status(201).json({ invite: inviteOut(q.get('SELECT * FROM invites WHERE code = ?', code)) });
});

admin.delete('/invites/:id', (req, res) => {
  q.run('DELETE FROM invites WHERE id = ?', int(req.params.id, 'id'));
  res.json({ ok: true });
});

// ------------------------------------------------------------------ broadcast from the service account
admin.post('/broadcast', (req, res) => {
  const text = str(req.body?.text, 'text', { min: 1, max: 2000 });
  const sent = broadcast(text);
  audit(req.user.id, 'admin.broadcast', { ip: req.ip, details: { recipients: sent, length: text.length, text: text.slice(0, 300) } });
  res.json({ sent });
});

// ------------------------------------------------------------------ server health & backups
admin.get('/system', (_req, res) => res.json(systemSnapshot()));
admin.get('/speed', (_req, res) => res.json(timingSummary()));

admin.get('/backups', (_req, res) => res.json({ backups: listBackups(), mirror: { ...mirrorConfig(), last: mirrorStatus.last }, files_mirror: filesMirror.last, verify: verifyStatus.last }));

admin.post('/backups/:name/verify', async (req, res) => {
  const r = await verifyBackup(req.params.name);
  audit(req.user.id, 'admin.backup_verify', { ip: req.ip, details: { name: r.name, ok: r.ok } });
  res.json({ verify: r });
});

// Where the disk goes: by person, by kind of file, by chat. Counts and sizes only, no content.
admin.get('/storage', (_req, res) => {
  const kindOf = (mime) => (mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : 'file');
  // over 600 thousand files and 3 million messages this was three seconds of the one thread: files and messages are counted once each, not per person / per chat
  const base = cached('storage', 300_000, () => {
    const kinds = {};
    for (const r of q.all('SELECT mime, COUNT(*) n, COALESCE(SUM(size),0) b FROM files GROUP BY mime')) {
      const k = kindOf(r.mime || '');
      kinds[k] ||= { files: 0, bytes: 0 };
      kinds[k].files += r.n; kinds[k].bytes += r.b;
    }
    const users = q.all(
      `SELECT u.id, u.name, u.username, COALESCE(f.files, 0) files, COALESCE(f.bytes, 0) bytes, COALESCE(m.n, 0) messages
       FROM users u
       LEFT JOIN (SELECT owner_id, COUNT(*) files, SUM(size) bytes FROM files WHERE chat_id IS NOT NULL GROUP BY owner_id) f ON f.owner_id = u.id
       LEFT JOIN (SELECT sender_id, COUNT(*) n FROM messages GROUP BY sender_id) m ON m.sender_id = u.id
       WHERE COALESCE(f.bytes, 0) > 0 OR COALESCE(m.n, 0) > 0 ORDER BY bytes DESC, messages DESC LIMIT 12`).map((r) => ({ ...r, quota: quotaFor(getUser(r.id)) }));
    const chats = q.all(
      `SELECT t.id, t.type, t.title, t.imported_from, t.files, t.bytes, (SELECT COUNT(*) FROM messages m WHERE m.chat_id = t.id) messages FROM (
         SELECT c.id, c.type, c.title, c.imported_from, COALESCE(f.files, 0) files, COALESCE(f.bytes, 0) bytes FROM chats c
         LEFT JOIN (SELECT chat_id, COUNT(*) files, SUM(size) bytes FROM files WHERE chat_id IS NOT NULL GROUP BY chat_id) f ON f.chat_id = c.id
         ORDER BY bytes DESC, c.last_message_at DESC LIMIT 10) t`)
      .map((r) => ({ id: r.id, type: r.type, title: r.title || '', bridge: r.imported_from === 'tgbridge', files: r.files, bytes: r.bytes, messages: r.messages }));
    const bridge = q.get(`SELECT COUNT(*) files, COALESCE(SUM(f.size),0) bytes FROM files f JOIN chats c ON c.id = f.chat_id WHERE c.imported_from = 'tgbridge'`);
    return { kinds, users, chats, bridge, total: q.get('SELECT COUNT(*) files, COALESCE(SUM(size),0) bytes FROM files') };
  });
  res.json({ ...base, dedup: { ...dedupTotals(), running: dedupState.running } });
});

admin.post('/backups', async (req, res) => {
  const b = await createBackup('manual');
  audit(req.user.id, 'admin.backup_create', { ip: req.ip, details: { name: b.name, size: b.size } });
  res.status(201).json({ backup: b });
});

admin.get('/backups/:name', (req, res) => {
  audit(req.user.id, 'admin.backup_download', { ip: req.ip, details: { name: req.params.name } });
  res.download(backupPath(req.params.name));
});

admin.delete('/backups/:name', (req, res) => {
  deleteBackup(req.params.name);
  audit(req.user.id, 'admin.backup_delete', { ip: req.ip, details: { name: req.params.name } });
  res.json({ ok: true });
});

admin.post('/backups/:name/restore', async (req, res) => {
  if (req.body?.confirm !== true) throw new HttpError(400, 'confirm_required');
  await createBackup('pre-restore');
  const name = scheduleRestore(req.params.name);
  audit(req.user.id, 'admin.backup_restore', { ip: req.ip, details: { name } });
  res.json({ ok: true, restarting: true });
});

// ------------------------------------------------------------------ call quality per user (figures only)
admin.get('/call-quality', (req, res) => {
  const days = int(req.query.days ?? 30, 'days', { min: 1, max: 90 });
  const since = now() - days * 86400_000;
  const rows = q.all("SELECT actor_id, details FROM audit_log WHERE action = 'call.quality' AND ts >= ? ORDER BY id DESC LIMIT 20000", since);
  const by = new Map();
  for (const r of rows) {
    let d;
    try { d = JSON.parse(r.details || '{}'); } catch { continue; }
    const a = by.get(r.actor_id) || { calls: 0, rtt: [], loss: [], jitter: [], reconnects: 0, relay: 0, kbps: [], duration: 0 };
    a.calls++;
    if (d.rtt_ms != null) a.rtt.push(d.rtt_ms);
    if (d.loss_pct != null) a.loss.push(d.loss_pct);
    if (d.jitter_ms != null) a.jitter.push(d.jitter_ms);
    if (d.kbps_in != null) a.kbps.push(d.kbps_in);
    a.reconnects += d.reconnects || 0;
    a.relay += d.relay ? 1 : 0;
    a.duration += d.duration || 0;
    by.set(r.actor_id, a);
  }
  const avg = (x) => (x.length ? Math.round((x.reduce((p, c) => p + c, 0) / x.length) * 10) / 10 : null);
  const users = [...by.entries()].map(([id, a]) => {
    const u = getUser(id);
    const loss = avg(a.loss);
    const rtt = avg(a.rtt);
    const grade = (loss ?? 0) > 5 || (rtt ?? 0) > 400 ? 'bad' : (loss ?? 0) > 2 || (rtt ?? 0) > 200 ? 'fair' : 'good';
    return {
      user: userRef(u), calls: a.calls, rtt_ms: rtt, loss_pct: loss, jitter_ms: avg(a.jitter), kbps_in: avg(a.kbps),
      reconnects: a.reconnects, relay_pct: Math.round((a.relay / a.calls) * 100), minutes: Math.round(a.duration / 60), grade,
    };
  }).sort((x, y) => y.calls - x.calls);
  res.json({ days, users });
});

// ------------------------------------------------------------------ the admin's own login + password
admin.get('/credentials', (req, res) => {
  const u = getUser(req.user.id);
  res.json({ login: u.admin_login || null, has_password: !!u.admin_pass });
});

admin.put('/credentials', (req, res) => {
  const me = getUser(req.user.id);
  const login = str(String(req.body?.login ?? ''), 'login', { min: 4, max: 64 }).toLowerCase();
  const password = str(String(req.body?.password ?? ''), 'password', { min: 10, max: 200 });
  if (!/^[a-z0-9._-]{4,64}$/.test(login)) throw new HttpError(400, 'invalid_login');
  try {
    q.run('UPDATE users SET admin_login = ?, admin_pass = ? WHERE id = ?', login, hashPassword(password), me.id);
  } catch (e) {
    if (/UNIQUE/.test(e.message)) throw new HttpError(409, 'login_taken');
    throw e;
  }
  audit(me.id, 'admin.credentials_set', { ip: req.ip });
  res.json({ ok: true, login });
});

// per-user storage quota (MB; null = server default; 0 = unlimited)
admin.put('/users/:id/quota', (req, res) => {
  const u = getUser(int(req.params.id, 'id'));
  if (!u) throw new HttpError(404, 'not_found');
  const raw = req.body?.mb;
  const bytes = raw === null || raw === undefined || raw === '' ? null : int(raw, 'mb', { min: 0, max: 1_000_000 }) * 1024 * 1024;
  q.run('UPDATE users SET quota_bytes = ? WHERE id = ?', bytes, u.id);
  audit(req.user.id, 'admin.quota_set', { target_type: 'user', target_id: String(u.id), ip: req.ip, details: { mb: raw ?? null } });
  res.json({ ok: true, quota: quotaFor(getUser(u.id)) });
});
