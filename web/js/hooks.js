// Incoming webhooks of a chat (for the owner / administrator of a group or a channel): an address that a script, a router or a home-automation rule posts to.
import { h, clear } from './dom.js';
import { t, errText } from './i18n.js';
import { api } from './net.js';
import { confirmDialog, toast } from './ui.js';

export function hooksSection(chat) {
  const list = h('div', { class: 'hooks-list' });
  const shown = h('div', { class: 'hooks-new' });
  const name = h('input', { class: 'input', maxLength: 60, placeholder: t('hook.name_ph'), 'aria-label': t('hook.name_ph') });
  const draw = async () => {
    let hooks = [];
    try { hooks = (await api('GET', `/api/chats/${chat.id}/hooks`)).hooks; } catch { /* not allowed or offline: nothing shown */ }
    clear(list);
    for (const k of hooks) {
      list.append(h('div', { class: 'row hook-row' }, h('b', { class: 'grow' }, k.name),
        h('button', { class: 'btn link', type: 'button', onclick: async () => {
          if (!(await confirmDialog(t('hook.del_confirm', { name: k.name }), { okLabel: t('msg.delete'), danger: true }))) return;
          try { await api('DELETE', `/api/chats/${chat.id}/hooks/${k.id}`); draw(); } catch (e) { toast(errText(e.code)); }
        } }, t('msg.delete'))));
    }
  };
  const add = h('button', { class: 'btn secondary', type: 'button', onclick: async () => {
    const n = name.value.trim();
    if (!n) { name.focus(); return; }
    try {
      const r = await api('POST', `/api/chats/${chat.id}/hooks`, { name: n });
      const url = `${location.origin}/hook/${r.token}`;
      name.value = '';
      clear(shown);
      shown.append(h('p', { class: 'muted' }, t('hook.once')), h('div', { class: 'invite' }, url),
        h('div', { class: 'row', style: { marginTop: '8px' } },
          h('button', { class: 'btn secondary', type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(url); toast(t('info.copied')); } catch { /* ignore */ } } }, t('info.copy'))),
        h('pre', { class: 'hook-sample' }, `curl -X POST ${url} -d 'text=Hello'`));
      draw();
    } catch (e) { toast(errText(e.code)); }
  } }, t('hook.add'));
  draw();
  return h('div', { class: 'hooks' }, h('h3', null, t('hook.title')), h('p', { class: 'muted' }, t('hook.hint')), list, h('div', { class: 'row' }, name, add), shown);
}
