// Memory manager: what the app keeps on this device (and how to clear it), and what your files take on the server.
import { h, clear, formatBytes } from './dom.js';
import { t, errText } from './i18n.js';
import { S } from './state.js';
import { api } from './net.js';
import { modal, toast, confirmDialog } from './ui.js';
import { clearAll as clearMedia, mediaPrefs, setMediaPrefs, usage as mediaUsage } from './mediacache.js';
import { snapClear } from './snap.js';
import { CATS, NETS, resetTraffic, trafficStats } from './traffic.js';
import { canSaveToGallery, galleryPrefs, setGalleryPrefs } from './gallery.js';

const still = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/** A number that runs up (or down) to its value. */
function countTo(el, from, to, fmt, ms = 900) {
  if (still() || from === to) { el.textContent = fmt(to); return; }
  const t0 = performance.now();
  const step = (now) => {
    const k = Math.min(1, (now - t0) / ms);
    const e = 1 - (1 - k) ** 3;
    el.textContent = fmt(from + (to - from) * e);
    if (k < 1 && el.isConnected) requestAnimationFrame(step); else el.textContent = fmt(to);
  };
  requestAnimationFrame(step);
}

/** A handful of emojis fly up from a button: a small celebration. */
function burst(anchor, emojis) {
  if (still() || !anchor?.isConnected) return;
  const r = anchor.getBoundingClientRect();
  for (let i = 0; i < 14; i += 1) {
    const s = h('span', { class: 'fx-bit', 'aria-hidden': 'true' }, emojis[i % emojis.length]);
    s.style.left = `${r.left + r.width / 2}px`;
    s.style.top = `${r.top + r.height / 2}px`;
    s.style.setProperty('--dx', `${Math.round((Math.random() - 0.5) * 220)}px`);
    s.style.setProperty('--dy', `${-Math.round(60 + Math.random() * 140)}px`);
    s.style.setProperty('--rot', `${Math.round((Math.random() - 0.5) * 120)}deg`);
    s.style.animationDelay = `${Math.round(Math.random() * 120)}ms`;
    document.body.append(s);
    setTimeout(() => s.remove(), 1400);
  }
}

const CAT_ICON = { messages: '\u{1F4AC}', photos: '\u{1F5BC}\uFE0F', video: '\u{1F3AC}', audio: '\u{1F3B5}', files: '\u{1F4C4}', other: '\u{1F310}' };
const NET_ICON = { wifi: '\u{1F4F6}', cellular: '\u{1F4F1}', roaming: '\u{1F30D}' };

/** "Use of traffic": a big number, the networks, the kinds of data, each with a bar that grows. */
function trafficSection(redraw) {
  const s = trafficStats();
  const total = s.rx + s.tx;
  const big = h('div', { class: 'tr-big' }, formatBytes(0));
  countTo(big, 0, total, (v) => formatBytes(Math.round(v)));
  const biggest = Math.max(1, ...CATS.map((c) => s.byCat[c].rx + s.byCat[c].tx));
  const netTotal = Math.max(1, ...NETS.map((n) => s.byNet[n].rx + s.byNet[n].tx));
  const row = (icon, label, rx, tx, max, i) => {
    const fill = h('i');
    fill.style.setProperty('--w', `${Math.round(((rx + tx) / max) * 100)}%`);
    const line = h('div', { class: 'tr-row' },
      h('span', { class: 'tr-ico' }, icon), h('span', { class: 'tr-lab' }, label),
      h('span', { class: 'tr-val' }, `\u2193 ${formatBytes(rx)}  \u2191 ${formatBytes(tx)}`),
      h('div', { class: 'tr-bar' }, fill));
    line.style.setProperty('--i', String(i));
    fill.style.setProperty('--i', String(i));
    return line;
  };
  const since = new Date(s.since).toLocaleDateString();
  const reset = h('button', { class: 'btn secondary', type: 'button', onclick: async (e) => {
    if (!(await confirmDialog(t('tr.reset_confirm'), { okLabel: t('tr.reset'), danger: true }))) return;
    burst(e.currentTarget, ['\u{1F389}', '\u2728', '\u{1F9F9}', '\u{1F4A8}']);
    countTo(big, total, 0, (v) => formatBytes(Math.round(v)), 600);
    resetTraffic();
    setTimeout(redraw, 700);
  } }, t('tr.reset'));
  return [
    h('h3', null, t('tr.title')),
    h('div', { class: 'tr-card' },
      h('div', { class: 'tr-head' }, h('span', { class: 'tr-spark', 'aria-hidden': 'true' }, '\u{1F4CA}'), big),
      h('div', { class: 'tr-sub' }, `\u2193 ${formatBytes(s.rx)} \u00b7 \u2191 ${formatBytes(s.tx)} \u00b7 ${t('tr.since', { d: since })}`)),
    h('h4', null, t('tr.nets')),
    ...NETS.map((n, i) => row(NET_ICON[n], t(`auto.net_${n}`), s.byNet[n].rx, s.byNet[n].tx, netTotal, i)),
    h('h4', null, t('tr.kinds')),
    ...CATS.map((c, i) => row(CAT_ICON[c], t(`tr.cat_${c}`), s.byCat[c].rx, s.byCat[c].tx, biggest, i)),
    h('p', { class: 'muted' }, t('tr.hint')),
    h('div', { class: 'st-actions' }, reset),
  ];
}

/** The Android app: new photos and videos go to the gallery by themselves (per kind of chat). */
function gallerySection() {
  if (!canSaveToGallery()) return [];
  const p = galleryPrefs();
  const sw = (kind) => h('label', { class: 'row gal-row' }, h('span', { class: 'grow' }, t(`stor.ttl_${kind}`)),
    h('input', { type: 'checkbox', checked: !!p[kind], onchange: (e) => { p[kind] = e.target.checked; setGalleryPrefs(p); if (p[kind]) burst(e.target, ['\u{1F5BC}\uFE0F', '\u2728', '\u{1F4F8}']); } }));
  return [h('h3', null, t('gal.title')), sw('direct'), sw('group'), sw('channel'), h('p', { class: 'muted' }, t('gal.hint'))];
}

const bar = (used, total) => {
  const i = h('i');
  queueMicrotask(() => { i.style.width = `${total ? Math.min(100, Math.round((used / total) * 100)) : 0}%`; });
  return h('div', { class: 'mini-bar st-bar' }, i);
};

const GB = 1024 * 1024 * 1024;
const select = (value, options, onchange, label) => h('select', { class: 'input', 'aria-label': label, onchange: (e) => onchange(Number(e.target.value)) },
  options.map(([v, text]) => h('option', { value: String(v), selected: v === value }, text)));

/** Like the "Data and storage" of Telegram: how long it stays, how big the cache may be. */
function mediaSettings() {
  const p = mediaPrefs();
  const save = () => setMediaPrefs(p);
  const ttl = (kind) => h('div', { class: 'st-row' }, h('span', null, t(`stor.ttl_${kind}`)),
    select(p.ttl[kind], [[0, t('stor.never')], [1, t('stor.d1')], [7, t('stor.d7')], [30, t('stor.d30')]], (v) => { p.ttl[kind] = v; save(); }, t(`stor.ttl_${kind}`)));
  return [
    h('h3', null, t('stor.autodel')),
    ttl('direct'), ttl('group'), ttl('channel'),
    h('p', { class: 'muted' }, t('stor.autodel_hint')),
    h('h3', null, t('stor.max')),
    select(p.max, [[300 * 1024 * 1024, '300 MB'], [GB, '1 GB'], [5 * GB, '5 GB'], [20 * GB, '20 GB'], [0, t('stor.nolimit')]], (v) => { p.max = v; save(); }, t('stor.max')),
    h('p', { class: 'muted' }, t('stor.max_hint')),
  ];
}

const clean = { kind: 'video', months: 3 };

/** "Free the room": my own files of one kind and age, from all chats or one; the conversation stays, the attachment goes. */
function cleanSection(server, draw, chat) {
  const days = () => (clean.months === 12 ? 365 : clean.months * 30);
  const go = async (chatId, chatTitle) => {
    const qs = `kind=${clean.kind}&days=${days()}${chatId ? `&chat_id=${chatId}` : ''}`;
    let n;
    try { n = await api('GET', `/api/me/storage/cleanable?${qs}`); } catch (e) { toast(errText(e.code)); return; }
    if (!n.files) { toast(t('stor.clean_none')); return; }
    const where = chatId ? t('stor.clean_where_chat', { chat: chatTitle }) : t('stor.clean_where_all');
    if (!(await confirmDialog(t('stor.clean_confirm', { files: n.files, size: formatBytes(n.bytes), where }), { okLabel: t('common.delete'), danger: true }))) return;
    try {
      const r = await api('POST', '/api/me/storage/clean', { kind: clean.kind, days: days(), chat_id: chatId || undefined });
      toast(t('stor.clean_done', { files: r.files, size: formatBytes(r.bytes) }));
      try { Object.assign(server, await api('GET', '/api/me/storage')); } catch { /* the numbers are refreshed next time */ }
      draw();
    } catch (e) { toast(errText(e.code)); }
  };
  if (chat) return h('button', { class: 'btn link', type: 'button', onclick: () => go(chat.chat.id, chat.chat.title || chat.chat.peer || '') }, t('stor.clean_chat'));
  const sel = (opts, cur, set) => h('select', { onchange: (e) => { set(e.target.value); draw(); } }, opts.map(([v, label]) => h('option', { value: v, selected: String(v) === String(cur) }, label)));
  return [
    h('h4', null, t('stor.clean_title')),
    h('div', { class: 'st-actions' },
      sel(['video', 'image', 'audio', 'file'].map((k) => [k, t(`stor.clean_kind_${k}`)]), clean.kind, (v) => { clean.kind = v; }),
      sel([[1, t('stor.clean_age', { n: 1 })], [3, t('stor.clean_age', { n: 3 })], [6, t('stor.clean_age', { n: 6 })], [12, t('stor.clean_age_year')]], clean.months, (v) => { clean.months = Number(v); }),
      h('button', { class: 'btn secondary', type: 'button', onclick: () => go(null) }, t('stor.clean_go'))),
    h('p', { class: 'muted' }, t('stor.clean_hint')),
  ];
}

export async function openStorage() {
  const body = h('div', { class: 'storage' }, h('p', { class: 'muted' }, t('list.loading')));
  const win = modal({ title: t('st.storage'), className: 'drive', body: [body] });
  let server;
  try { server = await api('GET', '/api/me/storage'); } catch (e) { win.close(); toast(errText(e.code)); return; }
  const local = await mediaUsage();

  const draw = async () => {
    const dev = await mediaUsage();
    const est = dev.quota;
    clear(body).append(...[
      h('h3', null, t('stor.device')),
      h('div', { class: 'st-row' }, h('span', null, t('stor.media_cache')), h('b', null, `${formatBytes(dev.bytes)} · ${dev.items}`)),
      est?.usage ? h('div', { class: 'st-row' }, h('span', null, t('stor.app_total')), h('b', null, `${formatBytes(est.usage)}${est.quota ? ` / ${formatBytes(est.quota)}` : ''}`)) : null,
      h('div', { class: 'st-actions' },
        h('button', { class: 'btn secondary', type: 'button', onclick: async (e) => { const before = dev.bytes; burst(e.currentTarget, ['\u2728', '\u{1F9F9}', '\u{1FAE7}']); await clearMedia(); toast(t('stor.cleared')); const cell = body.querySelector('.st-row b'); if (cell) countTo(cell, before, 0, (v) => formatBytes(Math.round(v)), 700); setTimeout(draw, 800); } }, t('stor.clear_media')),
        h('button', { class: 'btn secondary', type: 'button', onclick: async () => { await snapClear(); toast(t('stor.cleared')); draw(); } }, t('stor.clear_offline'))),
      h('p', { class: 'muted' }, t('stor.device_hint')),
      ...mediaSettings(draw),
      ...gallerySection(),
      ...trafficSection(draw),
      h('h3', null, t('stor.server')),
      h('div', { class: 'st-row' }, h('span', null, t('stor.used')), h('b', null, `${formatBytes(server.used)}${server.quota ? ` / ${formatBytes(server.quota)}` : ''}`)),
      server.quota ? bar(server.used, server.quota) : null,
      server.kinds.length ? h('div', { class: 'st-kinds' }, server.kinds.map((k) => h('span', { class: 'task-chip' }, `${t(`digest.m_${k.kind}`)}: ${formatBytes(k.bytes)}`))) : null,
      ...(server.chats.length ? cleanSection(server, draw) : []),
      server.chats.length ? h('h4', null, t('stor.by_chat')) : h('p', { class: 'muted' }, t('stor.nothing')),
      ...server.chats.slice(0, 12).map((c) => h('div', { class: 'st-row' }, h('span', { class: 'ellipsis' }, c.chat.title || c.chat.peer || ''), h('b', null, `${formatBytes(c.bytes)} · ${c.n}`), cleanSection(server, draw, c))),
      server.biggest.length ? h('h4', null, t('stor.biggest')) : null,
      ...server.biggest.slice(0, 15).map((f) => h('div', { class: 'st-file' },
        h('span', { class: 'ellipsis' }, f.name),
        h('small', { class: 'muted' }, `${formatBytes(f.size)} · ${S.chats.get(f.chat_id)?.title || S.chats.get(f.chat_id)?.peer?.name || ''}`),
        h('button', { class: 'btn link', type: 'button', onclick: async () => {
          if (!(await confirmDialog(t('stor.delete_confirm', { name: f.name }), { okLabel: t('common.delete'), danger: true }))) return;
          try {
            await api('DELETE', `/api/messages/${f.message_id}`);
            server.biggest = server.biggest.filter((x) => x !== f);
            server.used -= f.size;
            draw();
          } catch (e) { toast(errText(e.code)); }
        } }, t('common.delete')))),
    ].filter(Boolean));
  };
  void local;
  draw();
}
