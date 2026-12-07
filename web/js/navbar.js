// The bottom bar of the phone: the person chooses which places stand in it (like in Telegram).
// A long press on the bar, or "Bottom bar" in the settings, opens this window.
import { h, clear } from './dom.js';
import { t } from './i18n.js';
import { S, fire, savePrefs } from './state.js';
import { icon } from './icons.js';
import { modal, toast } from './ui.js';
import { barCatalog } from './rail.js';

export const BAR_MAX = 5;
const DEFAULT = ['messages', 'calls', 'contacts', 'nearby', 'settings'];
const LOCKED = new Set(['messages', 'settings']);   // always there: the chats, and the way to the settings

/** The ids in the bar, in order (Messages first, Settings always present). */
export function barIds() {
  const saved = Array.isArray(S.prefs.navItems) ? S.prefs.navItems : DEFAULT;
  const ids = [...new Set(saved)].filter((x) => typeof x === 'string');
  if (!ids.includes('messages')) ids.unshift('messages');
  if (!ids.includes('settings')) ids.push('settings');
  return ids.slice(0, BAR_MAX);
}

function save(ids) {
  S.prefs.navItems = ids;
  savePrefs();
  fire('navbar');
}

export function openBarEditor() {
  const m = modal({ title: t('navbar.title'), className: 'navbar-edit' });
  const cat = () => new Map(barCatalog().map((x) => [x.id, x]));
  const fresh = new Set();   // ids added just now: they pop in
  let shake = false;

  const draw = () => {
    const all = cat();
    const ids = barIds().filter((id) => all.has(id));
    const preview = h('div', { class: `nbe-preview${shake ? ' shake' : ''}`, 'aria-hidden': 'true' },
      ids.map((id) => h('span', { class: `nbe-pi${fresh.has(id) ? ' pop' : ''}${id === 'messages' ? ' on' : ''}` }, icon(all.get(id).ico, 22))));
    shake = false;
    const rows = [
      ...ids.map((id, i) => row(all.get(id), true, i, ids)),
      h('p', { class: 'nbe-sep muted small' }, t('navbar.more')),
      ...[...all.values()].filter((x) => !ids.includes(x.id)).map((x) => row(x, false, -1, ids)),
    ];
    m.setBody(
      preview,
      h('p', { class: 'muted small nbe-hint' }, t('navbar.hint', { n: BAR_MAX })),
      h('div', { class: 'nbe-list' }, rows),
      h('button', { class: 'btn secondary', type: 'button', onclick: () => { fresh.clear(); S.prefs.navItems = null; savePrefs(); fire('navbar'); draw(); } }, t('navbar.reset')),
    );
    setTimeout(() => { fresh.clear(); }, 600);
  };

  const row = (x, on, i, ids) => {
    const locked = LOCKED.has(x.id);
    return h('div', { class: `nbe-row${on ? ' on' : ''}${fresh.has(x.id) ? ' pop' : ''}` },
      h('span', { class: 'nbe-ico' }, icon(x.ico, 22)),
      h('span', { class: 'nbe-name' }, x.label, locked ? h('small', { class: 'muted' }, ` · ${t('navbar.always')}`) : null),
      on ? h('span', { class: 'nbe-move' },
        h('button', { class: 'icon-btn small', type: 'button', disabled: i <= (ids[0] === 'messages' ? 1 : 0), 'aria-label': t('navbar.left'),
          onclick: () => { const a = ids.slice(); [a[i - 1], a[i]] = [a[i], a[i - 1]]; save(a); draw(); } }, '←'),
        h('button', { class: 'icon-btn small', type: 'button', disabled: i >= ids.length - 1 || i === 0 && ids[0] === 'messages', 'aria-label': t('navbar.right'),
          onclick: () => { const a = ids.slice(); [a[i + 1], a[i]] = [a[i], a[i + 1]]; save(a); draw(); } }, '→')) : null,
      locked ? null : h('button', {
        class: `nbe-sw${on ? ' on' : ''}`, type: 'button', role: 'switch', 'aria-checked': String(on), 'aria-label': x.label,
        onclick: () => {
          const a = ids.slice();
          if (on) a.splice(a.indexOf(x.id), 1);
          else {
            if (a.length >= BAR_MAX) { shake = true; toast(t('navbar.full', { n: BAR_MAX })); draw(); return; }
            a.splice(a.length - (a.includes('settings') ? 1 : 0), 0, x.id);   // before Settings, which stays last
            fresh.add(x.id);
          }
          save(a);
          draw();
        },
      }, h('i')));
  };
  draw();
}
