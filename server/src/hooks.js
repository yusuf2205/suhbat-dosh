// Incoming webhooks of a chat. The owner or an administrator of a group or a channel makes one, gets an address and puts it into a script, a router,
// a monitoring tool, a home-automation rule: whatever is sent to that address appears in the chat. Under the hood it is a bot that belongs to this one chat,
// so it is shown as a member, has its own name, and is removed together with the hook (or when the chat goes away).
import express from 'express';
import { q } from './db.js';
import { createBotAccount, deleteBotAccount, botFromToken } from './bots.js';
import { LIMITS } from '../../shared/contracts.js';
import {
  HttpError, now, rateLimit, rid, str,
} from './util.js';
import { audit, requireMember } from './service.js';

const MAX_PER_CHAT = 10;

const hookOut = (u) => ({ id: u.id, name: u.name, created_at: u.created_at, last_used: u.hook_used ?? null });

function manage(chatId, user) {
  const me = requireMember(chatId, user.id);
  const chat = q.get('SELECT * FROM chats WHERE id = ?', chatId);
  if (!chat || !['group', 'channel'].includes(chat.type) || chat.e2e) throw new HttpError(400, 'invalid_input');
  if (!['owner', 'admin'].includes(me.role)) throw new HttpError(403, 'forbidden');
  return chat;
}

/** The part that needs a signed-in person: make, list, remove. */
export function makeHooks({ pushChat }) {
  const r = express.Router();

  r.get('/chats/:id/hooks', (req, res) => {
    manage(Number(req.params.id), req.user);
    res.json({ hooks: q.all('SELECT * FROM users WHERE is_bot = 1 AND hook_chat_id = ? ORDER BY id', Number(req.params.id)).map(hookOut) });
  });

  r.post('/chats/:id/hooks', (req, res) => {
    const chat = manage(Number(req.params.id), req.user);
    if (q.get('SELECT COUNT(*) AS n FROM users WHERE is_bot = 1 AND hook_chat_id = ?', chat.id).n >= MAX_PER_CHAT) throw new HttpError(400, 'too_many_hooks');
    const name = str(req.body?.name, 'name', { min: 1, max: LIMITS.NAME_MAX });
    const { bot, token } = createBotAccount(req.user, name, `hook_${rid(8).toLowerCase().replace(/[^a-z0-9]/g, 'x')}_bot`);
    q.run('UPDATE users SET hook_chat_id = ? WHERE id = ?', chat.id, bot.id);
    q.run("INSERT INTO members (chat_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)", chat.id, bot.id, chat.type === 'channel' ? 'admin' : 'member', now());
    audit(req.user.id, 'hook.create', { chat_id: chat.id, target_type: 'chat', target_id: chat.id, details: { name } });
    pushChat?.(chat.id);
    res.json({ hook: hookOut(q.get('SELECT * FROM users WHERE id = ?', bot.id)), token });
  });

  r.delete('/chats/:id/hooks/:hid', (req, res) => {
    const chat = manage(Number(req.params.id), req.user);
    const bot = q.get('SELECT * FROM users WHERE id = ? AND is_bot = 1 AND hook_chat_id = ?', Number(req.params.hid), chat.id);
    if (!bot) throw new HttpError(404, 'not_found');
    const owner = q.get('SELECT * FROM users WHERE id = ?', bot.bot_owner_id);
    q.run('DELETE FROM members WHERE chat_id = ? AND user_id = ?', chat.id, bot.id);
    deleteBotAccount(owner || req.user, bot.id);
    audit(req.user.id, 'hook.delete', { chat_id: chat.id, target_type: 'chat', target_id: chat.id, details: { name: bot.name } });
    pushChat?.(chat.id);
    res.json({ ok: true });
  });
  return r;
}

/** The part for scripts: no sign-in, the secret address is the key. A JSON {"text": "..."}, a form field text=..., or plain text. */
export function makeHookIn({ postMessage }) {
  const r = express.Router();
  r.post('/hook/:token', express.json({ limit: '64kb' }), express.text({ type: ['text/*'], limit: '64kb' }), express.urlencoded({ extended: false, limit: '64kb' }), (req, res) => {
    const bot = botFromToken(req.params.token);
    if (!bot?.hook_chat_id) return res.status(404).json({ ok: false });
    if (!rateLimit(`hook:${bot.id}`, 60, 60_000)) return res.status(429).json({ ok: false, error: 'slow_down' });
    const b = req.body;
    let text = typeof b === 'string' ? b : (b?.text ?? b?.message ?? b?.content ?? '');
    if (typeof text !== 'string') text = JSON.stringify(text);
    text = text.trim().slice(0, LIMITS.TEXT_MAX);
    if (!text) return res.status(400).json({ ok: false, error: 'empty' });
    const chat = q.get('SELECT * FROM chats WHERE id = ?', bot.hook_chat_id);
    if (!chat) return res.status(404).json({ ok: false });
    postMessage({ chat, user: bot, text });
    q.run('UPDATE users SET last_seen = ? WHERE id = ?', now(), bot.id);
    res.json({ ok: true });
  });
  return r;
}
