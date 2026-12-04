// Approvals: "прошу утвердить" as a card. The approvers decide one after another; a refusal carries its reason.
import { h, clear } from './dom.js';
import { t, errText, locale } from './i18n.js';
import { S } from './state.js';
import { api } from './net.js';
import { modal, toast } from './ui.js';

const nameOf = (id, known = '') => (id === S.me.id ? t('task.me') : S.users.get(id)?.name || known || '…');
const hm = (ts) => new Date(ts).toLocaleString(locale(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const call = (method, url, body) => api(method, url, body).catch((e) => { toast(errText(e.code)); return null; });

function askReason(a) {
  const reason = h('textarea', { class: 'input', rows: 3, maxLength: 300, placeholder: t('appr.reason_ph'), 'aria-label': t('appr.reason_ph') });
  const win = modal({
    title: t('appr.reason_title'),
    body: [reason, h('button', { class: 'btn danger', type: 'button', onclick: async () => {
      if (await call('POST', `/api/approvals/${a.id}/decide`, { decision: 'rejected', reason: reason.value.trim() })) win.close();
    } }, t('appr.reject'))],
  });
  setTimeout(() => reason.focus(), 50);
}

// ---------------------------------------------------------------- the card
export function approvalNode(m) {
  const a = m.approval;
  const state = a.status === 'approved' ? ['ok', t('appr.approved')] : a.status === 'rejected' ? ['no', t('appr.rejected')] : ['wait', a.current === S.me.id ? t('appr.your_turn') : t('appr.waiting', { name: nameOf(a.current, a.steps.find((s) => s.user_id === a.current)?.name) })];
  const steps = a.steps.map((s, i) => {
    const now = a.status === 'pending' && s.user_id === a.current;
    const mark = s.decision === 'approved' ? '✓' : s.decision === 'rejected' ? '✕' : String(i + 1);
    const note = s.decision === 'approved' ? t('appr.did_ok', { time: hm(s.at) }) : s.decision === 'rejected' ? t('appr.did_no', { time: hm(s.at) })
      : now ? t('appr.now') : t('appr.later');
    return h('div', { class: `appr-step ${s.decision || (now ? 'now' : '')}` },
      h('span', { class: 'appr-dot', 'aria-hidden': 'true' }, mark),
      h('span', { class: 'appr-who' }, h('b', null, nameOf(s.user_id, s.name)), h('small', { class: 'muted' }, note)));
  });
  const mine = a.status === 'pending' && a.current === S.me.id && !m.pending;
  return h('div', { class: `appr ${state[0]}` },
    h('div', { class: 'appr-head' }, h('span', { class: 'deal-badge' }, `\u{1F4DD} ${t('appr.badge')}`), h('span', { class: `appr-state ${state[0]}` }, state[1])),
    h('div', { class: 'appr-title' }, h('span', null, a.title), a.amount ? h('b', { class: 'appr-amount' }, a.amount) : null),
    h('div', { class: 'appr-steps' }, ...steps),
    a.status === 'rejected' && a.reason ? h('div', { class: 'appr-reason' }, t('appr.reason', { text: a.reason })) : null,
    mine ? h('div', { class: 'deal-actions' },
      h('button', { class: 'btn small', type: 'button', onclick: (e) => { e.stopPropagation(); call('POST', `/api/approvals/${a.id}/decide`, { decision: 'approved' }); } }, t('appr.approve')),
      h('button', { class: 'btn small secondary', type: 'button', onclick: (e) => { e.stopPropagation(); askReason(a); } }, t('appr.reject'))) : null);
}

// ---------------------------------------------------------------- creation
export function openApprovalCreate(chatId) {
  const people = (S.members.get(chatId) || []).map((x) => x.user).filter((u) => u && !u.is_bot && u.id !== S.me.id);
  const title = h('textarea', { class: 'input', rows: 2, maxLength: 300, placeholder: t('appr.title_ph'), 'aria-label': t('appr.title_ph') });
  const amount = h('input', { class: 'input', maxLength: 60, placeholder: t('appr.amount_ph'), 'aria-label': t('appr.amount') });
  const order = [];   // ids in the order they were ticked
  const list = h('div', { class: 'appr-pick' });
  const draw = () => {
    clear(list).append(...(people.length ? people.map((u) => {
      const pos = order.indexOf(u.id);
      return h('button', { class: `appr-pick-row${pos >= 0 ? ' on' : ''}`, type: 'button', 'aria-pressed': String(pos >= 0), onclick: () => {
        if (pos >= 0) order.splice(pos, 1); else if (order.length < 5) order.push(u.id);
        draw();
      } }, h('span', { class: 'appr-dot', 'aria-hidden': 'true' }, pos >= 0 ? String(pos + 1) : ''), h('span', { class: 'ellipsis' }, u.name));
    }) : [h('p', { class: 'muted' }, t('appr.no_people'))]));
  };
  draw();
  const err = h('div', { class: 'err', role: 'alert' });
  const win = modal({
    title: t('appr.new'),
    body: [title, h('label', { class: 'field' }, h('span', null, t('appr.amount')), amount),
      h('div', { class: 'field' }, h('span', null, t('appr.people')), h('small', { class: 'muted' }, t('appr.people_hint')), list), err,
      h('button', { class: 'btn', type: 'button', onclick: async () => {
        if (!title.value.trim()) { err.textContent = t('appr.need_title'); return; }
        if (!order.length) { err.textContent = t('appr.need_people'); return; }
        try {
          await api('POST', `/api/chats/${chatId}/approvals`, { title: title.value.trim(), amount: amount.value.trim(), approvers: order });
          win.close();
          toast(t('appr.created'));
        } catch (e) { err.textContent = errText(e.code); }
      } }, t('appr.create'))],
  });
  setTimeout(() => title.focus(), 50);
}
