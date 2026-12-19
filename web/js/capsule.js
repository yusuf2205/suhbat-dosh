// A time capsule: a text for the future that arrives in the chat in a year, five or ten years (or on a day of your choice).
import { h } from './dom.js';
import { t, errText } from './i18n.js';
import { api } from './net.js';
import { modal, toast } from './ui.js';

export function openCapsule(chatId) {
  const text = h('textarea', { class: 'input', rows: 5, maxLength: 3800, placeholder: t('cap.ph'), 'aria-label': t('cap.ph') });
  const pick = h('input', { type: 'file', accept: 'image/*,video/*,audio/*', hidden: true });
  const picked = h('span', { class: 'muted' });
  pick.addEventListener('change', () => { const f = pick.files?.[0]; picked.textContent = f ? `${f.name} (${Math.round(f.size / 1048576 * 10) / 10} МБ)` : ''; });
  const day = h('input', { class: 'input', type: 'date', 'aria-label': t('cap.date') });
  const addYears = (n) => { const d = new Date(); d.setFullYear(d.getFullYear() + n); return d; };
  const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  day.min = iso(new Date(Date.now() + 86400_000));
  day.max = iso(addYears(10));
  const quick = [[1, 'cap.y1'], [5, 'cap.y5'], [10, 'cap.y10']].map(([n, k]) => h('button', { class: 'btn secondary small', type: 'button', onclick: () => { day.value = iso(addYears(n)); } }, t(k)));
  const sealed = h('div', { class: 'cap-list' });
  const draw = (list) => {
    sealed.replaceChildren(...list.filter((s) => s.chat_id === chatId && s.text.startsWith('\u23F3')).map((s) => h('div', { class: 'row' },
      h('span', { class: 'grow muted' }, `${new Date(s.send_at).toLocaleDateString()} · ${s.text.split('\n\n')[1]?.slice(0, 40) || ''}`),
      h('button', { class: 'btn link', type: 'button', onclick: async () => { try { draw((await api('DELETE', `/api/scheduled/${s.id}`)).scheduled); } catch (e) { toast(errText(e.code)); } } }, t('chat.cancel')))));
  };
  api('GET', '/api/scheduled').then((r) => draw(r.scheduled)).catch(() => {});
  let go;
  const win = modal({
    title: t('cap.new'),
    body: [h('p', { class: 'muted' }, t('cap.hint')), text, h('div', { class: 'row', style: { gap: '6px', flexWrap: 'wrap' } }, ...quick), h('label', { class: 'field' }, h('span', null, t('cap.date')), day), h('div', { class: 'row', style: { gap: '8px', alignItems: 'center' } }, h('button', { class: 'btn secondary small', type: 'button', onclick: () => pick.click() }, t('cap.attach')), picked, pick), sealed,
      go = h('button', { class: 'btn', type: 'button', onclick: async () => {
        const body = text.value.trim();
        const [y, m, d] = day.value.split('-').map(Number);
        const file = pick.files?.[0] || null;
        if ((!body && !file) || !y) { toast(t('cap.need')); return; }
        const at = new Date(y, m - 1, d, 9, 0, 0).getTime();
        try {
          if (file) {
            if (file.size > 4096 * 1048576) { toast(t('cap.too_big')); return; }
            go.disabled = true; go.textContent = t('cap.sending');
            const r = await fetch(`/api/chats/${chatId}/capsule-file?name=${encodeURIComponent(file.name)}&send_at=${at}&caption=${encodeURIComponent(body)}`, { method: 'POST', headers: { 'content-type': file.type || 'application/octet-stream' }, body: file, credentials: 'same-origin' });
            if (!r.ok) throw Object.assign(new Error('upload'), { code: (await r.json().catch(() => ({}))).error });
          } else await api('POST', `/api/chats/${chatId}/capsule`, { text: body, send_at: at });
          win.close();
          toast(t('cap.done', { date: new Date(at).toLocaleDateString() }));
        } catch (e) { go.disabled = false; go.textContent = t('cap.new'); toast(errText(e.code)); }
      } }, t('cap.new'))],
  });
  setTimeout(() => text.focus(), 50);
}
