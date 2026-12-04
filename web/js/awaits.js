// "Жду ответа": a private mark on one's own message with a time. A reminder comes if nobody answers by then;
// an answer closes the mark by itself. Only the author sees the mark.
import { h, uuid } from './dom.js';
import { t, errText } from './i18n.js';
import { S, fire, on } from './state.js';
import { api } from './net.js';
import { popMenu, toast } from './ui.js';
import { dueLabel } from './tasks.js';

S.awaits = new Map();   // message id -> { id, chat_id, message_id, due_at, answered_at }

let loading = null;
export function loadAwaits() {
  loading ||= api('GET', '/api/awaits').then((r) => {
    S.awaits = new Map(r.awaits.map((a) => [a.message_id, a]));
    fire('awaits');
  }).catch(() => { /* offline: the chips come later */ }).finally(() => { loading = null; });
  return loading;
}

// a message from someone else in a chat where I wait: the server decides whether it is an answer
let soon = 0;
on('ws', (ev) => {
  if (ev.type !== 'message.new' || !ev.message || ev.message.sender_id === S.me?.id) return;
  const chatId = ev.message.chat_id;
  if (![...S.awaits.values()].some((a) => a.chat_id === chatId && !a.answered_at)) return;
  clearTimeout(soon);
  soon = setTimeout(loadAwaits, 800);
});

const at = (days, hour) => { const d = new Date(); d.setDate(d.getDate() + days); d.setHours(hour, 0, 0, 0); return d.getTime(); };
function presets() {
  const evening = at(0, 18);
  return [
    ...(evening > Date.now() + 30 * 60_000 ? [['await.evening', evening]] : []),
    ['await.tomorrow', at(1, 12)], ['await.days3', at(3, 12)], ['await.week', at(7, 12)],
  ];
}

async function setAwait(m, due) {
  try {
    const r = await api('POST', `/api/messages/${m.id}/await`, { due_at: due });
    S.awaits.set(m.id, r.await);
    fire('awaits');
    toast(t('await.set'));
  } catch (e) { toast(errText(e.code)); }
}

async function drop(m) {
  try {
    await api('DELETE', `/api/messages/${m.id}/await`);
    S.awaits.delete(m.id);
    fire('awaits');
  } catch (e) { toast(errText(e.code)); }
}

/** A short reply to the message itself, written as the person. */
export async function nudge(chatId, messageId) {
  try {
    await api('POST', `/api/chats/${chatId}/messages`, { text: t('await.nudge_text'), reply_to: messageId, client_id: uuid() });
    toast(t('await.nudged'));
  } catch (e) { toast(errText(e.code)); }
}

/** The choice of time (from the message menu). */
export function openAwaitMenu(anchor, m) {
  popMenu(anchor, presets().map(([key, due]) => ({ label: t(key), onClick: () => setAwait(m, due) })));
}

/** Whether the message menu offers "Жду ответа": my own message, sent, not in a secret chat. */
export const canAwait = (m, c) => m.sender_id === S.me.id && typeof m.id === 'number' && !m.pending && !c.saved
  && !['call', 'secret', 'poll', 'event', 'task', 'deal', 'approval', 'note', 'miniapp'].includes(m.kind);

/** The chip under my message. */
export function awaitChip(m) {
  const a = S.awaits.get(m.id);
  if (!a) return null;
  const late = !a.answered_at && a.due_at < Date.now();
  const text = a.answered_at ? t('await.answered') : t(late ? 'await.overdue' : 'await.chip', { when: dueLabel(a.due_at) });
  return h('button', {
    class: `await-chip${a.answered_at ? ' ok' : late ? ' late' : ''}`, type: 'button',
    onclick: (e) => {
      e.stopPropagation();
      const anchor = e.currentTarget;
      popMenu(anchor, a.answered_at
        ? [{ label: t('await.drop'), onClick: () => drop(m) }]
        : [
          { label: t('await.nudge'), onClick: () => nudge(m.chat_id, m.id) },
          { label: t('await.change'), onClick: () => openAwaitMenu(anchor, m) },
          { label: t('await.drop'), onClick: () => drop(m) },
        ]);
    },
  }, text);
}
