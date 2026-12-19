// Walkie-talkie (push to talk) in a group or in a chat of two: one person speaks at a time, the voice goes out in short pieces over the WebSocket to the members who are
// in the air and within the chosen distance of the speaker (1, 3 or 10 km, or everybody). The positions live only in this process's memory, only while
// the person is in the air, and are never sent to anybody (the speaker is told just how many people hear them). A finished transmission is kept in the
// group as a quiet voice message, so it can be listened to again and gets a transcript like any other voice message.
import fs from 'node:fs';
import express from 'express';
import { q } from './db.js';
import { emit } from './realtime.js';
import { log, now, rid } from './util.js';
import { getUser, membership, memberIds } from './service.js';

const memberCount = (chatId) => memberIds(chatId).length;
import { filePath, readHead, removeFile, sniff } from './files.js';
import { getHost } from './bots.js';
import { transcribeAuto } from './transcribe.js';

export const MAX_TALK_MS = 60_000;
const POS_FRESH_MS = 3 * 60_000;     // a position older than this is not used
const MAX_CLIP_BYTES = 800_000;
const MAX_PIECE = 9000;              // base64 characters in one piece (a piece is about a quarter of a second of Opus)
export const RANGES = [0, 1, 3, 10]; // kilometres, 0 = the whole group

const chats = new Map();   // chatId -> { air: Map<userId, { lat, lon, at }>, floor: null | { userId, name, since, range, timer, pieces: Buffer[], bytes, seq } }

const state = (chatId) => {
  let s = chats.get(chatId);
  if (!s) { s = { air: new Map(), floor: null }; chats.set(chatId, s); }
  return s;
};

export function distanceKm(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(x));
}

const fresh = (p) => p && now() - p.at < POS_FRESH_MS;

/** Who hears the speaker: those in the air (not the speaker) within `range` km; range 0 = all of them. */
function hearers(s, speakerId, range) {
  const me = s.air.get(speakerId);
  const out = [];
  for (const [id, p] of s.air) {
    if (id === speakerId) continue;
    if (range === 0) out.push(id);
    else if (fresh(me) && fresh(p) && distanceKm(me, p) <= range) out.push(id);
  }
  return out;
}

const info = (chatId, s) => ({
  type: 'ptt.state', chat_id: chatId, listeners: s.air.size, air: [...s.air.keys()],
  speaker: s.floor ? { id: s.floor.userId, name: s.floor.name, since: s.floor.since } : null,
});
const announce = (chatId, s) => emit([...s.air.keys()], info(chatId, s));

function allowed(chatId, userId) {
  const chat = q.get('SELECT * FROM chats WHERE id = ?', chatId);
  if (!chat || !['group', 'direct'].includes(chat.type) || chat.e2e) return null;
  if (chat.type === 'direct' && memberCount(chatId) !== 2) return null;   // the chat with oneself (saved messages) has no one to talk to
  if (q.get('SELECT 1 AS x FROM secret_chats WHERE chat_id = ?', chatId)) return null;
  const mem = membership(chatId, userId);
  if (!mem || mem.banned) return null;
  return chat;
}

function release(chatId, userId, reason = 'released') {
  const s = chats.get(chatId);
  const f = s?.floor;
  if (!f || (userId && f.userId !== userId)) return false;
  clearTimeout(f.timer);
  s.floor = null;
  emit([...s.air.keys()], { type: 'ptt.free', chat_id: chatId, speaker: f.userId, reason });
  announce(chatId, s);
  save(chatId, f);
  return true;
}

/** The transmission becomes a quiet voice message of the speaker in the group. */
function save(chatId, f) {
  const ms = Date.now() - f.since;
  if (f.bytes < 1500 || ms < 700) return;
  const chat = q.get('SELECT * FROM chats WHERE id = ?', chatId);
  const user = getUser(f.userId);
  if (!chat || !user) return;
  const fid = rid(16);
  const dest = filePath(fid);
  try {
    fs.writeFileSync(dest, Buffer.concat(f.pieces));
    const type = sniff(readHead(dest), true);
    if (!type || !['voice', 'audio'].includes(type.kind)) { removeFile(fid); return; }
    q.run('INSERT INTO files (id, owner_id, chat_id, name, mime, size, created_at) VALUES (?,?,?,?,?,?,?)', fid, f.userId, chatId, `ptt-${Date.now()}.webm`, type.mime, f.bytes, now());
    const out = getHost().postMessage({ chat, user, text: '\u{1F4FB}', kind: 'voice', fileId: fid, duration: Math.max(1, Math.round(ms / 1000)), silent: true });
    const id = out?.message?.id ?? out?.id;
    if (id) transcribeAuto(id, f.userId);
    if (out?.message) emit([...(chats.get(chatId)?.air.keys() || []), f.userId], { type: 'ptt.clip', chat_id: chatId, message: out.message });
  } catch (e) { removeFile(fid); log('warn', 'ptt save', { err: String(e.message).slice(0, 80) }); }
}

export function handlePtt(userId, m) {
  const chatId = Number(m.chat_id);
  if (!Number.isInteger(chatId)) return;
  const err = (code) => emit([userId], { type: 'ptt.error', chat_id: chatId, code });
  switch (m.type) {
    case 'ptt.join': {
      if (!allowed(chatId, userId)) return err('forbidden');
      const s = state(chatId);
      if (!s.air.has(userId)) { s.air.set(userId, { lat: null, lon: null, at: 0 }); announce(chatId, s); } else emit([userId], info(chatId, s));   // saying it again (after the connection came back) changes nothing for the others
      break;
    }
    case 'ptt.leave': {
      const s = chats.get(chatId);
      if (!s?.air.delete(userId)) return;
      release(chatId, userId, 'left');
      if (!s.air.size) chats.delete(chatId); else announce(chatId, s);
      break;
    }
    case 'ptt.pos': {
      const p = chats.get(chatId)?.air.get(userId);
      const lat = Number(m.lat); const lon = Number(m.lon);
      if (!p || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return;
      p.lat = lat; p.lon = lon; p.at = now();
      break;
    }
    case 'ptt.talk': {
      const s = chats.get(chatId);
      if (!s?.air.has(userId)) return err('not_in_air');
      const range = RANGES.includes(Number(m.range)) ? Number(m.range) : 0;
      if (s.floor && s.floor.userId !== userId) return emit([userId], { type: 'ptt.busy', chat_id: chatId, speaker: s.floor.userId, name: s.floor.name });
      if (range > 0 && !fresh(s.air.get(userId))) return err('no_position');
      if (s.floor) clearTimeout(s.floor.timer);
      s.floor = {
        userId, name: getUser(userId)?.name || '', since: Date.now(), range, pieces: [], bytes: 0, seq: -1,
        timer: setTimeout(() => release(chatId, userId, 'timeout'), MAX_TALK_MS),
      };
      s.floor.timer.unref?.();
      emit([...s.air.keys()], { type: 'ptt.active', chat_id: chatId, speaker: userId, name: s.floor.name, since: s.floor.since });
      announce(chatId, s);
      emit([userId], { type: 'ptt.reach', chat_id: chatId, hear: hearers(s, userId, range).length });
      break;
    }
    case 'ptt.audio': {
      const s = chats.get(chatId);
      const f = s?.floor;
      if (!f || f.userId !== userId || typeof m.d !== 'string' || m.d.length > MAX_PIECE || !/^[A-Za-z0-9+/=]+$/.test(m.d)) return;
      const buf = Buffer.from(m.d, 'base64');
      if (f.bytes + buf.length > MAX_CLIP_BYTES) return release(chatId, userId, 'too_long');
      f.pieces.push(buf); f.bytes += buf.length; f.seq += 1;
      const to = hearers(s, userId, f.range);
      if (to.length) emit(to, { type: 'ptt.audio', chat_id: chatId, from: userId, seq: f.seq, d: m.d });
      if (f.seq === 0 || f.seq % 8 === 0) emit([userId], { type: 'ptt.reach', chat_id: chatId, hear: to.length });
      break;
    }
    case 'ptt.end':
      release(chatId, userId, 'released');
      break;
    default:
  }
}

/** The person went away (all connections closed): out of every channel, the floor is let go. */
export function pttGone(userId) {
  for (const [chatId, s] of [...chats]) {
    if (!s.air.delete(userId)) continue;
    release(chatId, userId, 'disconnect');
    if (!s.air.size) chats.delete(chatId); else announce(chatId, s);
  }
}

/** For tests and the console: how many people are in the air in a chat. */
export const airCount = (chatId) => chats.get(chatId)?.air.size || 0;

/** How many people are in the air in each of my chats (for the list of channels). */
export const ptt = express.Router();
ptt.get('/ptt/air', (req, res) => {
  const mine = new Set(q.all('SELECT chat_id FROM members WHERE user_id = ? AND banned = 0', req.user.id).map((r) => r.chat_id));
  const air = {};
  for (const [chatId, s] of chats) if (mine.has(chatId) && s.air.size) air[chatId] = { n: s.air.size, speaker: s.floor ? s.floor.name : null };
  res.json({ air });
});
