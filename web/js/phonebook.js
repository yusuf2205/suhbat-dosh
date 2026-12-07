// "People from your phone book": the contacts of the phone are compared with the accounts here (only numbers are sent, the server does not keep them).
// In the Android app the whole phone book is read after one permission; in a browser that has the contact picker the person chooses the contacts.
import { h } from './dom.js';
import { t, errText } from './i18n.js';
import { S, fire } from './state.js';
import { api } from './net.js';
import { avatar, modal, toast } from './ui.js';

export const phonebookAvailable = () => !!(window.SuhbatNative?.readContacts || (navigator.contacts?.select && window.isSecureContext));

/** A number as typed in a phone book -> +CCNNNNNNNNN (or '' when it cannot be told); local 9-digit numbers get the country code of the person's own number. */
export function toE164(raw, own = S.me?.phone || '') {
  let s = String(raw || '').replace(/[\s()\-. ]/g, '');
  if (s.startsWith('00')) s = `+${s.slice(2)}`;
  if (s.startsWith('+')) return /^\+[1-9]\d{7,14}$/.test(s) ? s : '';
  const d = s.replace(/\D/g, '');
  const ownDigits = String(own).replace(/\D/g, '');
  const local = d.startsWith('0') ? d.slice(1) : d;
  if (local.length === 9 && ownDigits.length > 9) return `+${ownDigits.slice(0, ownDigits.length - 9)}${local}`;
  if (d.length >= 11 && d.length <= 15) return `+${d}`;
  return '';
}

function readFromApp() {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'generic' })), 60000);
    window.__contactsLoaded = (list, reason) => {
      clearTimeout(timer);
      if (list) resolve(list); else reject(Object.assign(new Error(reason || 'failed'), { reason: reason || 'failed' }));
    };
    window.SuhbatNative.readContacts();
  });
}
async function readFromPicker() {
  const picked = await navigator.contacts.select(['name', 'tel'], { multiple: true });
  return picked.map((c) => ({ name: c.name?.[0] || '', phones: c.tel || [] }));
}

export function openPhonebook() {
  const m = modal({ title: t('pb.title'), body: [] });
  const startBtn = h('button', { class: 'btn', type: 'button', style: { width: '100%' } }, t('pb.find'));
  const result = h('div', { class: 'pb-list' });
  m.setBody(h('p', { class: 'muted' }, t('pb.hint')), startBtn, result);

  startBtn.addEventListener('click', async () => {
    startBtn.disabled = true;
    result.replaceChildren(h('p', { class: 'muted' }, t('list.loading')));
    try {
      const book = window.SuhbatNative?.readContacts ? await readFromApp() : await readFromPicker();
      const nameOf = new Map();
      const phones = [];
      for (const c of book) for (const p of c.phones || []) { const e = toE164(p); if (e) { phones.push(e); if (!nameOf.has(e)) nameOf.set(e, c.name || ''); } }
      const r = phones.length ? await api('POST', '/api/contacts/match', { phones: [...new Set(phones)].slice(0, 5000) }) : { matches: [] };
      const seen = new Set();
      const rows = r.matches.filter((x) => !seen.has(x.user.id) && seen.add(x.user.id)).map((x, i) => h('div', { class: 'pb-row', style: { animationDelay: `${Math.min(i, 12) * 40}ms` } },
        avatar(x.user),
        h('span', { class: 'pb-main' }, h('b', { class: 'ellipsis' }, nameOf.get(x.phone) || x.user.name), h('small', { class: 'muted ellipsis' }, x.user.username ? `@${x.user.username}` : x.user.name)),
        h('button', { class: 'btn small', type: 'button', onclick: async () => {
          try { const c = await api('POST', '/api/chats/direct', { user_id: x.user.id }); S.chats.set(c.chat.id, c.chat); fire('chats'); m.close(); fire('open-chat', c.chat.id); } catch (e) { toast(errText(e.code)); }
        } }, t('pb.write'))));
      result.replaceChildren(...(rows.length ? [h('p', { class: 'muted' }, t('pb.found', { n: rows.length })), ...rows] : [h('p', { class: 'muted pb-none' }, t('pb.none'))]));
    } catch (e) {
      result.replaceChildren(h('p', { class: 'err' }, e?.reason === 'permission' ? t('pb.denied') : e?.name === 'AbortError' ? '' : (e?.code ? errText(e.code) : t('pb.failed'))));
    }
    startBtn.disabled = false;
  });
}
