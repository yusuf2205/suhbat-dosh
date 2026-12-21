import { ADMIN_COMMANDS, WATCHMAN_PHONE } from './watchcommands.js';
import fs from 'node:fs';
import { q } from './db.js';
import { thumbPath } from './files.js';
import { isOnline } from './realtime.js';
import { HttpError, now } from './util.js';
import { normalizeFocus } from '../../shared/focus.js';
import { normalizeWork } from '../../shared/work.js';

const parseJson = (v) => { try { return v ? JSON.parse(v) : null; } catch { return null; } };

const directKey = (a, b) => (a < b ? `${a}:${b}` : `${b}:${a}`);
export { directKey };

export const getUser = (id) => q.get('SELECT * FROM users WHERE id = ?', id);

export function isContact(a, b) {
  return !!q.get('SELECT 1 AS x FROM chats WHERE direct_key = ?', directKey(a, b));
}

export function isBlockedEitherWay(a, b) {
  return !!q.get(
    'SELECT 1 AS x FROM blocks WHERE (user_id = ? AND blocked_id = ?) OR (user_id = ? AND blocked_id = ?)',
    a, b, b, a,
  );
}

function canSee(owner, viewerId, field) {
  if (owner.id === viewerId) return true;
  const p = owner[`privacy_${field}`];
  if (p === 'everyone') return true;
  if (p === 'nobody') return false;
  return isContact(owner.id, viewerId);
}

const isMainAdmin = (id) => !!id && !!q.get('SELECT 1 AS x FROM users WHERE id = ? AND admin_owner = 1', id);

export function publicUser(u, viewerId) {
  if (!u) return null;
  const photoOk = canSee(u, viewerId, 'photo');
  const statusOk = canSee(u, viewerId, 'status');
  const seenOk = canSee(u, viewerId, 'last_seen');
  return {
    id: u.id,
    name: u.name,
    username: u.username,
    bio: u.bio,
    status: statusOk ? u.status : '',
    presence: u.presence || '',
    ...(u.emoji_status ? { emoji_status: u.emoji_status } : {}),
    avatar: photoOk && u.avatar_file ? `/api/users/${u.id}/avatar?v=${u.avatar_file.slice(0, 8)}` : null,
    online: seenOk ? isOnline(u.id) : false,
    last_seen: seenOk ? u.last_seen : null,
    birthday: canSee(u, viewerId, 'birthday') ? u.birthday || null : null,
    ...(u.is_bot ? { is_bot: true, commands: u.phone === WATCHMAN_PHONE && isMainAdmin(viewerId) ? ADMIN_COMMANDS : JSON.parse(u.bot_commands || '[]') } : {}),
  };
}

export function selfUser(u) {
  return {
    ...publicUser(u, u.id),
    phone: u.phone?.startsWith('email:') || u.phone?.startsWith('login:') ? null : u.phone,
    email: u.email || null,
    has_password: !!u.pw_hash,
    auto_reply: u.auto_reply || '',
    auto_reply_on: !!u.auto_reply_on,
    work: normalizeWork(parseJson(u.work)),
    greeting: u.greeting || '',
    read_receipts: u.read_receipts !== 0,
    focus: normalizeFocus(parseJson(u.focus)),
    privacy: { photo: u.privacy_photo, status: u.privacy_status, last_seen: u.privacy_last_seen, birthday: u.privacy_birthday, forward: u.privacy_forward || 'everyone' },
    is_admin: !!u.is_admin,
    created_at: u.created_at,
  };
}

export function membership(chatId, userId) {
  return q.get('SELECT * FROM members WHERE chat_id = ? AND user_id = ? AND banned = 0', chatId, userId);
}

/** 404 (not 403) for non-members so chat existence is not disclosed. */
export function requireMember(chatId, userId) {
  const m = membership(chatId, userId);
  if (!m) throw new HttpError(404, 'not_found');
  return m;
}

export const isAdmin = (m) => m.role === 'owner' || m.role === 'admin';

export function memberIds(chatId) {
  return q.all('SELECT user_id FROM members WHERE chat_id = ? AND banned = 0', chatId).map((r) => r.user_id);
}

export function directPeerId(chatId, userId) {
  return q.get('SELECT user_id FROM members WHERE chat_id = ? AND user_id != ?', chatId, userId)?.user_id ?? null;
}

// ---------------- messages ----------------

export function transcriptOut(row) {
  const t = q.get('SELECT * FROM transcripts WHERE message_id = ?', row.id);
  if (!t) return null;
  let words = [];
  try { words = JSON.parse(t.words || '[]'); } catch { /* none */ }
  return { status: t.status, lang: t.lang, text: t.text || '', words, model: t.model, error: t.error };
}

/** Messages of this chat are end-to-end encrypted: a secret one-to-one chat or an encrypted group. */
export function isEncrypted(chatId) {
  return !!q.get('SELECT 1 AS x FROM secret_chats WHERE chat_id = ?', chatId) || !!q.get('SELECT 1 AS x FROM chats WHERE id = ? AND e2e = 1', chatId);
}

/** Posts of a channel with comments on carry the number of comments. */
const commentsOn = (row) => !row.thread_of && !!q.get('SELECT 1 AS x FROM chats WHERE id = ? AND comments = 1', row.chat_id);

export function noteOut(row) {
  const n = q.get('SELECT * FROM notes WHERE message_id = ?', row.id);
  if (!n) return null;
  return {
    id: n.id, title: n.title, rev: n.rev, length: n.body.length, preview: n.body.replace(/\s+/g, ' ').trim().slice(0, 140),
    creator_id: n.creator_id, updated_by: n.updated_by, updated_at: n.updated_at,
  };
}

export function taskOut(row) {
  const k = q.get('SELECT * FROM tasks WHERE message_id = ?', row.id);
  if (!k) return null;
  return {
    id: k.id, title: k.title, creator_id: k.creator_id, assignee_id: k.assignee_id, due_at: k.due_at,
    done: !!k.done, done_at: k.done_at, done_by: k.done_by, source_id: k.source_id,
  };
}

export function dealOut(row) {
  const d = q.get('SELECT * FROM deals WHERE message_id = ?', row.id);
  if (!d) return null;
  return {
    id: d.id, title: d.title, creator_id: d.creator_id, owner_id: d.owner_id, due_at: d.due_at, done: !!d.done, done_at: d.done_at,
    agreed: q.all('SELECT user_id FROM deal_ok WHERE deal_id = ? ORDER BY at', d.id).map((r) => r.user_id),
    people: q.get("SELECT COUNT(*) AS n FROM members m JOIN users u ON u.id = m.user_id WHERE m.chat_id = ? AND m.banned = 0 AND u.is_bot = 0", d.chat_id).n,
  };
}

/** People asked to confirm a "Ознакомлен" message: members who are not bots, without the author. */
export const ackAskedIds = (m) => q.all(
  `SELECT mb.user_id FROM members mb JOIN users u ON u.id = mb.user_id
   WHERE mb.chat_id = ? AND mb.banned = 0 AND u.is_bot = 0 AND mb.user_id != ?`, m.chat_id, m.sender_id ?? 0).map((r) => r.user_id);

export function ackOut(row) {
  const asked = new Set(ackAskedIds(row));
  const by = q.all('SELECT user_id FROM message_acks WHERE message_id = ? ORDER BY at', row.id).map((r) => r.user_id).filter((id) => asked.has(id));
  return { by, total: asked.size };
}

export const approvalSteps = (id) => q.all('SELECT pos, user_id, decision, at FROM approval_steps WHERE approval_id = ? ORDER BY pos', id);
export const currentStep = (steps) => steps.find((s) => !s.decision) || null;

export function approvalOut(row) {
  const a = q.get('SELECT * FROM approvals WHERE message_id = ?', row.id);
  if (!a) return null;
  const steps = approvalSteps(a.id);
  const cur = a.status === 'pending' ? currentStep(steps) : null;
  return {
    id: a.id, title: a.title, amount: a.amount, status: a.status, reason: a.reason, creator_id: a.creator_id,
    created_at: a.created_at, decided_at: a.decided_at, current: cur ? cur.user_id : null,
    steps: steps.map((s) => ({ user_id: s.user_id, name: s.user_id ? q.get('SELECT name FROM users WHERE id = ?', s.user_id)?.name || '' : '', decision: s.decision, at: s.at })),
  };
}

export function miniOut(row) {
  const a = q.get('SELECT * FROM mini_apps WHERE message_id = ?', row.id);
  if (!a) return null;
  let data = {};
  try { data = JSON.parse(a.data); } catch { /* empty */ }
  return { id: a.id, type: a.type, title: a.title, creator_id: a.creator_id, data };
}

export function eventOut(row) {
  const e = q.get('SELECT * FROM events WHERE message_id = ?', row.id);
  if (!e) return null;
  const rsvp = { yes: [], maybe: [], no: [] };
  for (const r of q.all('SELECT user_id, status FROM event_rsvp WHERE event_id = ? ORDER BY rowid', e.id)) rsvp[r.status]?.push(r.user_id);
  return {
    id: e.id, title: e.title, description: e.description, location: e.location, start_at: e.start_at, end_at: e.end_at,
    meeting: !!e.meeting, canceled: !!e.canceled, creator_id: e.creator_id, rsvp,
  };
}

export function pollOut(row) {
  const p = q.get('SELECT * FROM polls WHERE message_id = ?', row.id);
  if (!p) return null;
  const options = JSON.parse(p.options);
  const votes = options.map(() => []);
  for (const v of q.all('SELECT user_id, option FROM poll_votes WHERE poll_id = ? ORDER BY rowid', p.id)) votes[v.option]?.push(v.user_id);
  const voters = new Set(q.all('SELECT DISTINCT user_id FROM poll_votes WHERE poll_id = ?', p.id).map((r) => r.user_id));
  return {
    id: p.id, kind: p.kind || 'poll', question: p.question, multiple: !!p.multiple, closed: !!p.closed, total_voters: voters.size,
    // the right answer of a quiz is revealed only when it is over (a voter gets it from /polls/:id/result)
    ...(p.kind === 'quiz' && p.closed ? { correct: p.correct, explanation: p.explanation } : {}),
    options: options.map((text, i) => ({ text, votes: votes[i] })),
  };
}



const replyCount = (id) => q.get('SELECT COUNT(*) AS n FROM messages WHERE reply_to = ?', id).n;

export function messageOut(row) {
  if (!row) return null;
  let file = null;
  if (row.file_id) {
    const f = q.get('SELECT id, name, mime, size, width, height, has_thumb, tiny FROM files WHERE id = ?', row.file_id);
    if (f) {
      // the disk is asked once per file, not for every message on every page
      if (f.has_thumb === null) {
        f.has_thumb = fs.existsSync(thumbPath(f.id)) ? 1 : 0;
        q.run('UPDATE files SET has_thumb = ? WHERE id = ?', f.has_thumb, f.id);
      }
      file = {
        id: f.id, name: f.name, mime: f.mime, size: f.size, url: `/api/files/${f.id}`, width: f.width, height: f.height,
        thumb: f.has_thumb ? `/api/files/${f.id}/thumb` : null, tiny: f.tiny || null,
      };
    }
  }
  let reply = null;
  if (row.reply_to) {
    const r = q.get(
      `SELECT m.id, m.text, m.kind, m.sender_id, u.name AS sender_name
       FROM messages m LEFT JOIN users u ON u.id = m.sender_id WHERE m.id = ?`,
      row.reply_to,
    );
    if (r) reply = { id: r.id, text: r.text.slice(0, 120), kind: r.kind, sender_id: r.sender_id, sender_name: r.sender_name, ...(row.reply_quote ? { quote: row.reply_quote } : {}) };
  }
  const reactions = {};
  for (const r of q.all('SELECT emoji, user_id FROM reactions WHERE message_id = ? ORDER BY rowid', row.id)) {
    (reactions[r.emoji] ||= []).push(r.user_id);
  }
  return {
    id: row.id,
    chat_id: row.chat_id,
    sender_id: row.sender_id,
    client_id: row.client_id,
    kind: row.kind,
    text: row.text,
    reply_to: reply,
    forward_from: row.forward_from,
    ...(row.forward_note ? { forward_note: row.forward_note } : {}),
    ...(row.forward_hops ? { forward_path: JSON.parse(row.forward_hops) } : {}),
    file,
    duration: row.duration,
    waveform: row.waveform || null,
    markup: row.markup ? JSON.parse(row.markup) : null,
    poll: row.kind === 'poll' ? pollOut(row) : null,
    event: row.kind === 'event' ? eventOut(row) : null,
    mini: row.kind === 'miniapp' ? miniOut(row) : null,
    task: row.kind === 'task' ? taskOut(row) : null,
    deal: row.kind === 'deal' ? dealOut(row) : null,
    ...(row.kind === 'approval' ? { approval: approvalOut(row) } : {}),
    ...(row.need_ack ? { ack: ackOut(row) } : {}),
    note: row.kind === 'note' ? noteOut(row) : null,
    ...(row.urgent ? { urgent: true } : {}),
    ...(row.as_chat ? { as_chat: true } : {}),
    ...(row.once ? { once: { views: q.all('SELECT user_id FROM once_views WHERE message_id = ?', row.id).map((r) => r.user_id) } } : {}),
    ...(row.live_until ? { live_until: row.live_until } : {}),
    ...(row.topic_id ? { topic_id: row.topic_id } : {}),
    ...(row.album_id ? { album: row.album_id } : {}),
    ...(replyCount(row.id) ? { replies: replyCount(row.id) } : {}),
    ...(commentsOn(row) ? { comments: q.get('SELECT COUNT(*) AS n FROM messages WHERE thread_of = ?', row.id).n } : {}),
    ...(row.import_author ? { import_author: row.import_author } : {}),
    ...(row.tg_deleted ? { tg_deleted: true } : {}),
    ...(row.import_key && row.edited_at ? { tg_prev: q.all('SELECT text, at FROM tg_edits WHERE message_id = ? ORDER BY id', row.id) } : {}),
    transcript: row.kind === 'voice' || row.kind === 'audio' || row.kind === 'video' ? transcriptOut(row) : null,
    reactions,
    edited_at: row.edited_at,
    created_at: row.created_at,
    access_until: row.access_until || null,
  };
}

export const getMessage = (id) => q.get('SELECT * FROM messages WHERE id = ?', id);

export function refreshLastMessage(chatId) {
  const last = q.get('SELECT id, created_at FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT 1', chatId);
  const chat = q.get('SELECT created_at FROM chats WHERE id = ?', chatId);
  q.run(
    `UPDATE chats SET last_message_id = ?, last_message_at = ?, last_shown_id = CASE WHEN imported_from IS NULL THEN NULL ELSE
       (SELECT m.id FROM messages m WHERE m.chat_id = chats.id AND m.thread_of IS NULL ORDER BY m.created_at DESC, m.id DESC LIMIT 1) END WHERE id = ?`,
    last?.id ?? null, last?.created_at ?? chat.created_at, chatId,
  );
}

// ---------------- chats ----------------

/** Who uses an animal name in this group: { aliases: { userId: { n, a, real? } } }. Admins also get the real name. */
function aliasesOf(chatId, viewerId, viewerMember) {
  const rows = q.all("SELECT user_id, alias_name, alias_animal FROM members WHERE chat_id = ? AND alias_animal != '' AND banned = 0", chatId);
  if (!rows.length) return {};
  const boss = isAdmin(viewerMember);
  const out = {};
  for (const r of rows) {
    out[r.user_id] = { n: r.alias_name, a: r.alias_animal };
    if (boss || r.user_id === viewerId) out[r.user_id].real = getUser(r.user_id)?.name || '';
  }
  return { aliases: out };
}

export function chatOut(chatId, viewerId) {
  const c = q.get('SELECT * FROM chats WHERE id = ?', chatId);
  if (!c) return null;
  const m = membership(chatId, viewerId);
  if (!m) return null;
  // a group with topics counts what is unread in every topic separately
  const unread = c.forum
    ? q.get(
      `SELECT COUNT(*) AS n FROM messages x LEFT JOIN topic_reads tr ON tr.chat_id = x.chat_id AND tr.user_id = ? AND tr.topic_id = COALESCE(x.topic_id, 0)
       WHERE x.chat_id = ? AND x.thread_of IS NULL AND x.id > ? AND x.id > COALESCE(tr.last_read_id, 0) AND (x.sender_id IS NULL OR x.sender_id != ?)`,
      viewerId, chatId, m.cleared_before || 0, viewerId,
    ).n
    : q.get(
      'SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND id > ? AND thread_of IS NULL AND (sender_id IS NULL OR sender_id != ?)',
      chatId, Math.max(m.last_read_id, m.cleared_before || 0), viewerId,
    ).n;
  // unread "@me" and answers to my messages; unread reactions on my messages
  const uname = getUser(viewerId)?.username;
  const mentions = c.type === 'direct' ? 0 : q.get(
    `SELECT COUNT(*) AS n FROM messages x LEFT JOIN messages r ON r.id = x.reply_to
     WHERE x.chat_id = ? AND x.id > ? AND x.thread_of IS NULL AND (x.sender_id IS NULL OR x.sender_id != ?)
       AND ((? != '' AND x.kind = 'text' AND instr(lower(x.text), '@' || lower(?)) > 0) OR r.sender_id = ?)`,
    chatId, Math.max(m.last_read_id, m.cleared_before || 0), viewerId, uname || '', uname || '', viewerId,
  ).n;
  const reactionsUnread = q.get(
    `SELECT COUNT(*) AS n FROM reactions r JOIN messages x ON x.id = r.message_id
     WHERE x.chat_id = ? AND x.sender_id = ? AND r.user_id != ? AND r.rowid > ?`,
    chatId, viewerId, viewerId, m.react_seen || 0,
  ).n;
  const others = q.get(
    `SELECT COALESCE(MAX(last_read_id),0) AS r, COALESCE(MAX(last_delivered_id),0) AS d
     FROM members WHERE chat_id = ? AND user_id != ? AND banned = 0`,
    chatId, viewerId,
  );
  // a mirrored Telegram chat has no other member here: what the other person read in Telegram stands for it
  if (c.imported_from === 'tgbridge') {
    const o = q.get('SELECT MAX(out_read) AS r FROM tg_chats WHERE chat_id = ?', chatId)?.r || 0;
    if (o > others.r) others.r = o;
    if (o > others.d) others.d = o;
  }
  const count = q.get('SELECT COUNT(*) AS n FROM members WHERE chat_id = ? AND banned = 0', chatId).n;
  let peer = null;
  let blocked_by_me = false;
  let blocked_me = false;
  if (c.type === 'direct') {
    const pid = directPeerId(chatId, viewerId) ?? viewerId; // a chat with yourself is the "Saved" chat
    peer = publicUser(getUser(pid), viewerId);
    blocked_by_me = !!q.get('SELECT 1 AS x FROM blocks WHERE user_id = ? AND blocked_id = ?', viewerId, pid);
    blocked_me = !!q.get('SELECT 1 AS x FROM blocks WHERE user_id = ? AND blocked_id = ?', pid, viewerId);
  }
  const sc = c.type === 'direct' ? q.get('SELECT * FROM secret_chats WHERE chat_id = ?', chatId) : null;
  const shownId = c.last_shown_id || c.last_message_id;   // a copy of a Telegram chat: the newest by time
  const last = shownId && shownId > (m.cleared_before || 0) ? messageOut(getMessage(shownId)) : null;
  const pinRows = q.all('SELECT message_id FROM pins WHERE chat_id = ? ORDER BY pinned_at, message_id LIMIT 20', chatId);
  const pins = pinRows.map((r) => getMessage(r.message_id)).filter(Boolean).map(messageOut);
  const pinned = pins.length ? pins[pins.length - 1] : null;
  const themeOf = (v) => { try { return v ? JSON.parse(v) : null; } catch { return null; } };
  const bridgeLocked = c.imported_from === 'tgbridge' && !q.get(`SELECT 1 AS x FROM tg_chats t JOIN tg_bridge b ON b.user_id = t.user_id WHERE t.chat_id = ? AND t.two_way = 1 AND (t.kind = 'user' OR t.user_id NOT IN (${String(process.env.BRIDGE_GROUPS_PAUSED_USERS || '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0).join(',') || 0}))`, chatId);
  const canPost = !bridgeLocked &&
    !(c.type === 'channel' && m.role === 'member') && !(m.role === 'member' && !m.can_send) && !blocked_by_me && !blocked_me;
  return {
    id: c.id,
    type: c.type,
    title: c.title,
    avatar: c.avatar_file ? `/api/files/${c.avatar_file}` : null,
    ...(c.imported_from === 'tgbridge' ? (() => {
      const t = q.get('SELECT kind, tg_username, tg_phone, tg_online_until, tg_seen, tg_approx FROM tg_chats WHERE chat_id = ?', chatId);
      if (!t) return {};
      const presence = t.tg_online_until || t.tg_seen || t.tg_approx ? { presence: { online: t.tg_online_until > Date.now(), until: t.tg_online_until, seen: t.tg_seen, approx: t.tg_approx } } : {};
      // tg_kind: which sort of Telegram chat it is (user = a personal chat, group, channel): the list sorts the copies by it
      return { tg_kind: t.kind, ...(t.tg_username || t.tg_phone || presence.presence ? { tg: { username: t.tg_username, phone: t.tg_phone, ...presence } } : {}) };
    })() : {}),
    description: c.description,
    owner_id: c.owner_id,
    invite_code: isAdmin(m) ? c.invite_code : null,
    members_count: count,
    peer,
    blocked_by_me,
    blocked_me,
    my_role: m.role,
    muted: !!m.muted || (m.muted_until || 0) > now(),
    muted_until: (m.muted_until || 0) > now() ? m.muted_until : 0,
    archived: !!m.archived,
    ...(m.marked_unread ? { marked_unread: true } : {}),
    ttl: c.ttl_seconds || 0,
    ...(c.slow_seconds ? { slow: c.slow_seconds } : {}),
    ...(mentions && unread ? { mentions: Math.min(mentions, unread) } : {}),
    ...(reactionsUnread ? { reactions_unread: reactionsUnread } : {}),
    pinned_at: m.pinned_at || null,
    sound: m.sound || null,
    saved: c.type === 'direct' && /^(\d+):\1$/.test(c.direct_key || ''),
    secret: c.e2e ? { group: true, state: c.e2e_epoch > 0 ? 'ready' : 'pending', epoch: c.e2e_epoch, rotate: !!c.e2e_rotate, initiator_id: c.owner_id } : sc ? { state: sc.peer_pub ? 'ready' : 'pending', initiator_id: sc.initiator_id, peer_id: sc.peer_id, init_pub: sc.init_pub, peer_pub: sc.peer_pub } : null,
    ...(c.type === 'group' ? aliasesOf(chatId, viewerId, m) : {}),
    ...(c.is_public ? { public: true } : {}),
    ...(c.forum ? { forum: true } : {}),
    ...(c.comments ? { comments: true } : {}),
    ...(c.imported_from ? { imported: c.imported_from, import_me: c.import_me || '' } : {}),
    can_post: canPost,
    draft: m.draft,
    unread,
    last_read_id: m.last_read_id,
    others_read_id: others.r,
    others_delivered_id: others.d,
    last_message: last,
    last_message_at: c.last_message_at,
    pinned,
    pins,
    theme: themeOf(m.theme) || themeOf(c.theme),
    theme_shared: !!c.theme,
    ...(isAdmin(m) ? { join_approval: !!c.join_approval, slug: c.slug || null } : {}),
    created_at: c.created_at,
  };
}

export function listChats(userId) {
  const ids = q.all(
    `SELECT c.id FROM chats c JOIN members m ON m.chat_id = c.id
     WHERE m.user_id = ? AND m.banned = 0 AND m.hidden = 0 ORDER BY (m.pinned_at IS NULL), m.pinned_at DESC, c.last_message_at DESC LIMIT 500`,
    userId,
  );
  return ids.map((r) => chatOut(r.id, userId));
}

/** Append an entry to the admin-only activity journal. Never throws into the request path. */
export function audit(actorId, action, { target_type = null, target_id = null, chat_id = null, details = null, ip = null } = {}) {
  try {
    q.run(
      'INSERT INTO audit_log (ts, actor_id, action, target_type, target_id, chat_id, details, ip) VALUES (?,?,?,?,?,?,?,?)',
      now(), actorId, action, target_type, target_id === null ? null : String(target_id), chat_id,
      details ? JSON.stringify(details) : null, ip,
    );
  } catch (e) {
    console.error('audit failed', e.message);
  }
}
