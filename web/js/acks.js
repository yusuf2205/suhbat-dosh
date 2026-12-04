// "Ознакомлен": a message whose readers are asked to confirm it. A reader gets one button; the author (and chat admins)
// see how many have confirmed, who has not, and can remind them.
import { h, clear } from './dom.js';
import { t, errText, locale } from './i18n.js';
import { S } from './state.js';
import { api } from './net.js';
import { modal, toast } from './ui.js';

const call = (method, url, body) => api(method, url, body).catch((e) => { toast(errText(e.code)); return null; });

const manages = (m, c) => m.sender_id === S.me.id || c?.my_role === 'owner' || c?.my_role === 'admin';

/** For the message menu: turn the request on or off. */
export function ackMenuItem(m, c) {
  if (typeof m.id !== 'number' || m.pending || !manages(m, c) || c.saved || c.type === 'direct' || c.imported === 'tgbridge' || m.thread_of) return null;
  if (!['text', 'image', 'video', 'file', 'voice', 'audio'].includes(m.kind)) return null;
  return m.ack
    ? { icon: 'checks', label: t('ack.unask'), onClick: () => call('POST', `/api/messages/${m.id}/ack-request`, { on: false }) }
    : { icon: 'checks', label: t('ack.ask'), onClick: () => call('POST', `/api/messages/${m.id}/ack-request`, { on: true }) };
}

/** The block inside the bubble. */
export function ackNode(m, c) {
  const a = m.ack;
  if (!a) return null;
  const head = h('div', { class: 'ack-badge' }, t('ack.badge'));
  if (manages(m, c)) {
    const bar = h('div', { class: 'deal-bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(a.total), 'aria-valuenow': String(a.by.length) }, h('i'));
    bar.firstChild.style.width = `${a.total ? Math.min(100, (a.by.length / a.total) * 100) : 0}%`;
    return h('div', { class: 'ack' }, head, bar,
      h('div', { class: 'ack-row' }, h('small', null, t('ack.count', { n: a.by.length, total: a.total })),
        a.by.length < a.total ? h('button', { class: 'btn small secondary', type: 'button', onclick: (e) => { e.stopPropagation(); openAckList(m); } }, t('ack.who')) : h('small', { class: 'ack-ok' }, `✓ ${t('ack.all')}`)));
  }
  if (a.by.includes(S.me.id)) return h('div', { class: 'ack' }, head, h('div', { class: 'ack-ok' }, `✓ ${t('ack.done')}`));
  return h('div', { class: 'ack' }, head,
    h('button', { class: 'btn small', type: 'button', disabled: !!m.pending, onclick: (e) => { e.stopPropagation(); call('POST', `/api/messages/${m.id}/ack`, {}); } }, t('ack.button')));
}

/** Who has confirmed and who has not, with a reminder for the latter. */
export async function openAckList(m) {
  const body = h('div', { class: 'ack-list' }, h('p', { class: 'muted' }, t('net.connecting')));
  modal({ title: t('ack.list_title'), body: [body] });
  const r = await call('GET', `/api/messages/${m.id}/acks`);
  clear(body);
  if (!r) return;
  const person = (p, sub) => h('div', { class: 'ack-person' }, h('b', { class: 'ellipsis' }, p.name || '…'), sub ? h('small', { class: 'muted' }, sub) : null);
  if (r.pending.length) {
    const btn = h('button', { class: 'btn', type: 'button', onclick: async () => {
      btn.disabled = true;
      const res = await call('POST', `/api/messages/${m.id}/ack-nudge`, {});
      if (res) toast(t('ack.nudged', { n: res.sent }));
    } }, t('ack.nudge', { n: r.pending.length }));
    body.append(h('h3', null, t('ack.pending', { n: r.pending.length })), ...r.pending.map((p) => person(p)), btn);
  } else body.append(h('p', { class: 'muted' }, `✓ ${t('ack.all')}`));
  if (r.acked.length) {
    body.append(h('h3', null, t('ack.acked', { n: r.acked.length })),
      ...r.acked.map((p) => person(p, new Date(p.at).toLocaleString(locale(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))));
  }
}
