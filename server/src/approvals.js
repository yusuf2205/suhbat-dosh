// Approvals: "прошу утвердить" as a card in the chat. The approvers decide one after another; whoever's turn it is gets
// a personal note, a refusal carries its reason, and the author learns the outcome.
import express from 'express';
import { q, tx } from './db.js';
import { EVENTS } from '../../shared/contracts.js';
import { HttpError, int, now, rateLimit, str } from './util.js';
import { emit } from './realtime.js';
import { approvalSteps as stepsOf, chatOut, currentStep, getMessage, isEncrypted, memberIds, membership, messageOut, requireMember } from './service.js';
import { serviceMessage } from './notify.js';

let host = { postMessage: null };
export function wireApprovals(h) { host = h; }
export const approvals = express.Router();

const MAX_STEPS = 5;


const push = (messageId) => {
  const m = getMessage(messageId);
  const out = messageOut(m);
  emit(memberIds(m.chat_id), { type: EVENTS.MESSAGE_UPDATE, message: out });
  return out;
};

const where = (a, uid) => { const c = chatOut(a.chat_id, uid); return c?.title || c?.peer?.name || ''; };
const label = (a) => `«${a.title}»${a.amount ? `, ${a.amount}` : ''}`;

approvals.post('/chats/:id/approvals', (req, res) => {
  const id = int(req.params.id, 'id');
  const me = requireMember(id, req.user.id);
  const chat = q.get('SELECT * FROM chats WHERE id = ?', id);
  host.assertCanPost(chat, me, req.user.id); // channel read-only, restricted members, blocked private chats, read-only mirrors
  if (isEncrypted(id)) throw new HttpError(403, 'secret_no_tasks');
  if (chat.imported_from === 'tgbridge') throw new HttpError(400, 'bridge_text_only');
  if (!rateLimit(`approval:${req.user.id}`, 20, 60_000)) throw new HttpError(429, 'slow_down');
  const title = str(req.body?.title, 'title', { min: 1, max: 300 });
  const amount = str(req.body?.amount ?? '', 'amount', { max: 60 }).trim();
  const raw = Array.isArray(req.body?.approvers) ? req.body.approvers : [];
  const people = raw.map(Number);
  if (!people.length || people.length > MAX_STEPS || new Set(people).size !== people.length) throw new HttpError(400, 'invalid_input');
  for (const uid of people) {
    const u = Number.isInteger(uid) && membership(id, uid) ? q.get('SELECT is_bot FROM users WHERE id = ?', uid) : null;
    if (!u || u.is_bot) throw new HttpError(400, 'invalid_input');
  }
  const out = host.postMessage({ chat, user: req.user, text: title, kind: 'approval' });
  tx(() => {
    const r = q.run('INSERT INTO approvals (message_id, chat_id, creator_id, title, amount, created_at) VALUES (?,?,?,?,?,?)', out.message.id, id, req.user.id, title, amount, now());
    const aid = Number(r.lastInsertRowid);
    people.forEach((uid, i) => q.run('INSERT INTO approval_steps (approval_id, pos, user_id) VALUES (?,?,?)', aid, i, uid));
  });
  res.status(201).json({ message: push(out.message.id) });
});

/** The decision of the person whose turn it is. */
approvals.post('/approvals/:id/decide', (req, res) => {
  const a = q.get('SELECT * FROM approvals WHERE id = ?', int(req.params.id, 'id'));
  if (!a) throw new HttpError(404, 'not_found');
  requireMember(a.chat_id, req.user.id);
  const decision = req.body?.decision;
  if (decision !== 'approved' && decision !== 'rejected') throw new HttpError(400, 'invalid_input');
  const reason = decision === 'rejected' ? str(req.body?.reason ?? '', 'reason', { max: 300 }).trim() : '';
  if (a.status !== 'pending') throw new HttpError(409, 'already_decided');
  const cur = currentStep(stepsOf(a.id));
  if (!cur || cur.user_id !== req.user.id) throw new HttpError(403, 'not_your_turn');
  const t = now();
  q.run('UPDATE approval_steps SET decision = ?, at = ? WHERE approval_id = ? AND pos = ?', decision, t, a.id, cur.pos);
  const next = decision === 'approved' ? currentStep(stepsOf(a.id)) : null;
  if (decision === 'rejected') {
    q.run("UPDATE approvals SET status = 'rejected', reason = ?, decided_at = ? WHERE id = ?", reason, t, a.id);
    if (a.creator_id !== req.user.id) serviceMessage(a.creator_id, `❌ Отклонено: ${label(a)} (${req.user.name})${reason ? `. Причина: ${reason}` : ''}`);
  } else if (!next) {
    q.run("UPDATE approvals SET status = 'approved', decided_at = ? WHERE id = ?", t, a.id);
    if (a.creator_id !== req.user.id) serviceMessage(a.creator_id, `✅ Утверждено: ${label(a)}`);
  } else if (next.user_id && next.user_id !== req.user.id) {
    serviceMessage(next.user_id, `📝 Ждёт вашего согласования: ${label(a)}${where(a, next.user_id) ? ` в «${where(a, next.user_id)}»` : ''}`);
  }
  res.json({ message: push(a.message_id) });
});

/** Requests waiting for my decision, and my own that are still in progress. */
export function approvalsFor(uid) {
  const rows = q.all(
    `SELECT a.* FROM approvals a JOIN members mb ON mb.chat_id = a.chat_id AND mb.user_id = ? AND mb.banned = 0
     WHERE a.status = 'pending' AND (a.creator_id = ? OR EXISTS (SELECT 1 FROM approval_steps s WHERE s.approval_id = a.id AND s.user_id = ?))
     ORDER BY a.created_at DESC LIMIT 100`, uid, uid, uid);
  const out = rows.map((a) => {
    const cur = currentStep(stepsOf(a.id));
    return { id: a.id, chat_id: a.chat_id, message_id: a.message_id, title: a.title, amount: a.amount, creator_id: a.creator_id, current: cur?.user_id ?? null, created_at: a.created_at };
  });
  return { mine: out.filter((a) => a.current === uid), sent: out.filter((a) => a.creator_id === uid && a.current !== uid) };
}

approvals.get('/approvals', (req, res) => res.json(approvalsFor(req.user.id)));
