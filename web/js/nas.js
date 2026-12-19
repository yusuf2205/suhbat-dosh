// "Choose from the NAS" (administrators): the folders the owner has shown to the messenger; a file goes to the chat from the disk itself.
import { h, clear, formatBytes } from './dom.js';
import { t, errText } from './i18n.js';
import { api } from './net.js';
import { icon } from './icons.js';
import { fmtDay, modal, toast } from './ui.js';

export function openNasPicker(chatId) {
  const list = h('div', { class: 'nas-list', role: 'list' });
  const crumb = h('div', { class: 'muted nas-path' });
  const m = modal({ title: t('nas.title'), body: [crumb, list], className: 'nas-modal' });
  let cur = '';

  async function go(path) {
    let r;
    try { r = await api('GET', `/api/nas/list?path=${encodeURIComponent(path)}`); } catch (e) { toast(errText(e.code)); return; }
    cur = r.path;
    crumb.textContent = `/${cur}`;
    clear(list);
    if (!r.configured) { list.append(h('div', { class: 'empty' }, t('nas.not_set'))); return; }
    if (cur) list.append(h('button', { class: 'list-item clickable', type: 'button', onclick: () => go(cur.split('/').slice(0, -1).join('/')) }, icon('back', 22), h('span', { class: 'grow' }, '..')));
    if (!r.entries.length) list.append(h('div', { class: 'empty' }, t('nas.empty')));
    for (const e of r.entries) {
      const full = cur ? `${cur}/${e.name}` : e.name;
      list.append(h('button', { class: 'list-item clickable', type: 'button', onclick: () => (e.dir ? go(full) : send(full, e)) },
        icon(e.dir ? 'folder' : 'file', 22),
        h('span', { class: 'grow' }, h('b', { class: 'ellipsis', style: { display: 'block' } }, e.name), e.dir ? null : h('span', { class: 'muted' }, `${formatBytes(e.size)} · ${fmtDay(e.mtime)}`))));
    }
    if (r.more) list.append(h('div', { class: 'muted' }, t('nas.more')));
  }

  async function send(path, e) {
    m.close();
    toast(t('nas.sending', { name: e.name }), 6000);
    try { await api('POST', '/api/nas/send', { chat_id: chatId, path }); toast(t('nas.sent')); } catch (x) { toast(errText(x.code)); }
  }
  go('');
}
