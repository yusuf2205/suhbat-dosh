// Super-admin console (separate window). All data comes from /api/admin/*, which the server restricts to admins.
import { h, clear, linkify } from './dom.js';
import { SPEEDS, currentSpeed, setSpeed } from './speed.js';
import './ripple.js';
import { icon } from './icons.js';
import { mapCard } from './geomap.js';
import { qrCanvas } from './qr.js';
import { canOpenNative, isOffice, openDocument, openNative, saveFile } from './native.js';

const root = document.getElementById('admin-root');
const fmtDT = (ts) => (ts ? new Date(ts).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'medium' }) : '—');
const fmtBytes = (n) => (n < 1048576 ? `${(n / 1024).toFixed(1)} КБ` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} МБ` : n < 1099511627776 ? `${(n / 1073741824).toFixed(n < 107374182400 ? 1 : 0)} ГБ` : `${(n / 1099511627776).toFixed(1)} ТБ`);
const fmtShort = (ts) => (ts ? new Date(ts).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—');
/** "Chrome · Windows" instead of the whole User-Agent line. */
function deviceName(ua) {
  const u = String(ua || '');
  if (!u) return '—';
  const os = /Windows/.test(u) ? 'Windows' : /iPhone|iPad|iPod/.test(u) ? 'iOS' : /Android/.test(u) ? 'Android' : /Mac OS X|Macintosh/.test(u) ? 'macOS' : /CrOS/.test(u) ? 'ChromeOS' : /Linux/.test(u) ? 'Linux' : '';
  const app = /SuhbatShell/.test(u) ? 'Приложение' : /Edg\//.test(u) ? 'Edge' : /OPR\//.test(u) ? 'Opera' : /Firefox\//.test(u) ? 'Firefox' : /Chrome\/|CriOS/.test(u) ? 'Chrome' : /Safari\//.test(u) ? 'Safari' : '';
  return [app, os].filter(Boolean).join(' · ') || u.slice(0, 30);
}

// ---- one sound at a time: starting a voice message or a video stops the one that was playing
document.addEventListener('play', (e) => {
  for (const m of document.querySelectorAll('audio, video')) if (m !== e.target && !m.paused) m.pause();
}, true);

// ---- dialogs and the Esc key: one rule everywhere, the nearest thing closes first
/** A confirmation as a dialog (Esc or the backdrop cancels, Enter confirms the focused button), instead of the browser's confirm())). */
function askConfirm(text, ok = 'Подтвердить', danger = true) {
  return new Promise((resolve) => {
    const done = (v) => { document.removeEventListener('keydown', key, true); box.remove(); resolve(v); };
    const key = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); }
      else if (e.key === 'Tab') {   // focus stays inside the dialog
        const bs = [...box.querySelectorAll('button')];
        const i = bs.indexOf(document.activeElement);
        e.preventDefault();
        bs[(i + (e.shiftKey ? -1 : 1) + bs.length) % bs.length].focus();
      }
    };
    const cancel = h('button', { class: 'btn secondary', type: 'button', onclick: () => done(false) }, 'Отмена');
    const yes = h('button', { class: `btn${danger ? ' danger' : ''}`, type: 'button', onclick: () => done(true) }, ok);
    const box = h('div', { class: 'adlg', role: 'alertdialog', 'aria-modal': 'true', onclick: (e) => { if (e.target === box) done(false); } },
      h('div', { class: 'adlg-card' }, h('p', { class: 'adlg-text' }, text), h('div', { class: 'adlg-btns' }, cancel, yes)));
    document.addEventListener('keydown', key, true);
    document.body.append(box);
    (danger ? cancel : yes).focus();   // a destructive question is answered "no" by a stray Enter
  });
}
/** A short message at the bottom instead of alert(). */
// Word and Excel on a phone in a browser (an iPhone offers Google Docs and Sheets nowhere in its share sheet): shown right here; "Save" hands the file to the system as before
const viewable = (f) => /.(docx|xlsx)$/i.test(f?.name || '') && !!window.matchMedia?.('(pointer: coarse)').matches && !canOpenNative();
function viewOffice(file) {
  const url = `/api/admin/files/${file.id}`;
  const share = (f) => openDocument({ url, name: f.name, mime: f.mime, id: f.id }, { toast: (x) => notify(x, 2500) });
  import('./docviewer.js').then((x) => x.openDocument({ id: file.id, name: file.name, mime: file.mime, size: file.size, url }, {
    onSave: share,
    getBlob: async () => { const r = await fetch(url, { credentials: 'same-origin' }); if (!r.ok) throw Object.assign(new Error('http'), { code: r.status === 403 ? 'forbidden' : 'failed' }); return r.blob(); },
  })).catch(() => share(file));
}
function notify(text, ms = 4500) {
  const t = h('div', { class: 'atoast', role: 'status' }, text);
  document.body.append(t);
  setTimeout(() => t.remove(), ms);
}
/** Esc outside a dialog: close an open menu, then clear/leave a field, then step back out of a detail page. */
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.defaultPrevented) return;
  const menu = document.querySelector('details.amenu[open]');
  if (menu) { menu.open = false; return; }
  const el = document.activeElement;
  if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) {
    if (el.value && el.type !== 'date' && el.tagName !== 'SELECT') { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); } else el.blur();
    return;
  }
  document.querySelector('.crumb a')?.click();   // "← Назад" of a user or a conversation
});

async function get(url) {
  const r = await fetch(url, { credentials: 'same-origin' });
  if (!r.ok) throw new Error(r.status);
  return r.json();
}

async function send(method, url, body) {
  const r = await fetch(url, {
    method, credentials: 'same-origin',
    headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || r.status);
  dirCache.at = 0;   // something may have changed: the lists of people and chats are fetched again next time
  return data;
}
const ERR = {
  no_permission: 'На это нет прав: их выдаёт главный администратор',
  cannot_self: 'Нельзя применить к самому себе', cannot_ban_admin: 'Нельзя применить к администратору', last_admin: 'Нельзя убрать последнего администратора',
  confirm_required: 'Нужно подтверждение',
  weak_password: 'Пароль: от 8 символов', invalid_username: 'Логин: латиница, цифры и _, от 5 символов, начинается с буквы', username_taken: 'Этот логин занят', no_login: 'У человека нет логина: введите его',
};
const errMsg = (e) => ERR[e.message] || ('Ошибка: ' + e.message);
const state = { tab: 'overview', users: new Map(), chats: new Map(), live: null, owner: false, perms: new Set(), catalog: [] };
/** What this administrator may do. The server checks every request as well: this only keeps the page from offering what would be refused. */
const may = (perm) => state.owner || state.perms.has(perm);

const uname = (id) => {
  if (id === null || id === undefined) return 'система';
  const u = state.users.get(Number(id));
  return u ? `${u.name}${u.username ? ` (@${u.username})` : ''}` : `#${id}`;
};
const chatName = (id) => {
  const c = state.chats.get(Number(id));
  return c ? c.title || `чат #${id}` : `чат #${id}`;
};
const userLink = (id) => h('a', { href: '#', onclick: (e) => { e.preventDefault(); openUser(Number(id)); } }, uname(id));
const chatLink = (id) => h('a', { href: '#', onclick: (e) => { e.preventDefault(); openChat(Number(id)); } }, chatName(id));

// ---------------------------------------------------------------- event wording
const LABELS = {
  'auth.login': 'вошёл в систему', 'auth.logout': 'вышел из системы', 'user.register': 'зарегистрировался',
  'profile.update': 'изменил профиль', 'profile.avatar_set': 'сменил фото профиля', 'profile.avatar_remove': 'удалил фото профиля',
  'user.block': 'заблокировал пользователя', 'user.unblock': 'разблокировал пользователя', 'session.revoke': 'завершил сессию',
  'chat.create': 'создал чат', 'chat.update': 'изменил чат', 'chat.member_add': 'добавил участника', 'chat.member_remove': 'удалил участника',
  'chat.member_update': 'изменил права участника', 'chat.leave': 'покинул чат', 'chat.invite_reset': 'сбросил ссылку-приглашение',
  'chat.join_by_link': 'вступил по ссылке', 'message.send': 'отправил сообщение', 'message.edit': 'изменил сообщение',
  'message.delete': 'удалил сообщение', 'chat.pin': 'закрепил сообщение', 'chat.unpin': 'открепил сообщение',
  'admin.view_user': 'открыл профиль пользователя (админ)', 'admin.view_chat': 'открыл переписку (админ)', 'admin.export_chat': 'выгрузил переписку (админ)', 'client.media_error': 'не удалась запись звука или видео', 'admin.search': 'искал в сообщениях (админ)', 'admin.integrity_run': 'запустил проверку записи данных (админ)', 'admin.export_data': 'выгрузил данные (админ)', 'admin.export_link': 'создал ссылку на выгрузку (админ)', 'admin.export_revoke': 'отозвал ссылку на выгрузку (админ)', 'export.download': 'скачали выгрузку по ссылке', 'export.view': 'открыли ссылку на выгрузку', 'admin.export_extend': 'продлил ссылку на выгрузку (админ)',
  'call.start': 'начал звонок', 'call.end': 'завершил звонок', 'call.quality': 'показатели качества звонка',
  'admin.reset_password': 'выдал новый пароль (админ)', 'admin.ban_user': 'заблокировал аккаунт (админ)', 'admin.unban_user': 'разблокировал аккаунт (админ)', 'admin.delete_user': 'удалил аккаунт (админ)',
  'admin.logout_user': 'завершил все сессии (админ)', 'admin.grant_admin': 'выдал права администратора', 'admin.revoke_admin': 'снял права администратора',
  'admin.settings': 'изменил настройки сервера', 'admin.invite_create': 'создал приглашение', 'admin.broadcast': 'сделал рассылку',
  'admin.backup_create': 'создал резервную копию', 'admin.backup_restore': 'восстановил из резервной копии', 'admin.backup_delete': 'удалил резервную копию',
  'admin.backup_download': 'скачал резервную копию', 'admin.backup_verify': 'проверил резервную копию',
  'bridge.chat': 'изменил чат моста (админ)', 'bridge.delete_chat': 'удалил чат и в Телеграме', 'bridge.restore': 'вернул исключённые чаты в мост (админ)',
  'net.switch': 'сеть NAS переключена между LAN1 и LAN2', 'net.action': 'действие в боте сети NAS', 'net.notice': 'сообщение сети NAS',
  'admin.view_file': 'открыл файл (админ)', 'admin.grant': 'выдано право администратора', 'admin.revoke': 'отозвано право администратора',
};
const FIELD = { name: 'имя', bio: 'о себе', status: 'статус', username: 'username', privacy_photo: 'приватность фото', privacy_status: 'приватность статуса', privacy_last_seen: 'приватность «был(а)»' };

const NETACT = { restart: 'перезапустил сервис', mode: 'выбрал режим порта', disable_port: 'отключил порт для проверки', enable_port: 'вернул порт после проверки', settings: 'изменил настройки сети', measure: 'запустил замер скорости', autorestart: 'перезапустил зависший контейнер', lanname: 'назвал устройство', adduser: 'добавил доступ к боту', removeuser: 'убрал доступ к боту' };

function diff(a, b) {
  return h('span', { class: 'diff' }, h('del', null, a === null || a === '' ? '∅' : String(a)), ' → ', h('ins', null, b === null || b === '' ? '∅' : String(b)));
}

function describe(ev) {
  const d = ev.details || {};
  const out = [];
  switch (ev.action) {
    case 'net.notice':
      out.push(h('div', null, `${d.level === 'crit' ? '🚨 ' : ''}${d.text}`));
      break;
    case 'net.action':
      out.push(h('div', null, `${d.who}: ${NETACT[d.action] || d.action}${d.detail ? ` — ${d.detail}` : ''}`));
      break;
    case 'net.switch':
      out.push(h('div', null, `${d.from} → ${d.to}: ${d.why || ''}`));
      break;
    case 'profile.update':
      for (const [k, [a, b]] of Object.entries(d.changed || {})) out.push(h('div', null, `${FIELD[k] || k}: `, diff(a, b)));
      break;
    case 'message.edit':
      out.push(h('div', null, diff(d.old, d.new)));
      break;
    case 'message.delete':
      out.push(h('div', null, h('span', { class: 'pill warn' }, d.deleted_by_author ? 'автором' : 'администратором чата'), ' ',
        'текст: ', h('b', null, d.text || (d.file ? `[файл ${d.file.name}]` : '[пусто]'))));
      break;
    case 'message.send':
      out.push(h('div', null, d.file ? `файл «${d.file.name}» (${fmtBytes(d.file.size)}) ` : '', d.kind && d.kind !== 'text' ? h('span', { class: 'pill' }, d.kind) : '',
        d.forwarded_from ? ` переслано от ${d.forwarded_from}` : '', d.length ? ` · ${d.length} симв.` : ''));
      break;
    case 'chat.create':
      out.push(h('div', null, `${d.type === 'direct' ? 'личный' : d.type === 'channel' ? 'канал' : 'группа'}${d.title ? ` «${d.title}»` : ''}`,
        d.with ? [' с ', userLink(d.with)] : ''));
      break;
    case 'chat.update':
      out.push(h('div', null, d.before?.title !== d.after?.title && d.after?.title !== undefined ? ['название: ', diff(d.before.title, d.after.title), ' '] : '',
        d.after?.description !== undefined && d.before?.description !== d.after.description ? ['описание: ', diff(d.before.description, d.after.description)] : ''));
      break;
    case 'chat.member_update':
      out.push(h('div', null, Object.entries(d).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${k}=${v} `)));
      break;
    case 'chat.member_remove':
      if (d.ban) out.push(h('span', { class: 'pill warn' }, 'с блокировкой'));
      break;
    case 'admin.view_file': out.push(h('div', null, d.name || '')); break;
    case 'call.quality':
      out.push(h('div', null, `RTT ${d.rtt_ms ?? '—'} мс (макс ${d.rtt_max_ms ?? '—'}) · потери ${d.loss_pct ?? '—'}% · джиттер ${d.jitter_ms ?? '—'} мс · ${d.width ?? '?'}×${d.height ?? '?'}@${d.fps ?? '?'} · ${d.kbps_in ?? '—'}/${d.kbps_out ?? '—'} кбит/с · ${d.codec || '?'}${d.relay ? ' · через TURN' : ' · напрямую'} · режим ${d.quality_mode || '—'} · переподключений ${d.reconnects ?? 0}`));
      break;
    case 'admin.search': out.push(h('div', null, `«${d.q || ''}» · ${d.mode === 'meaning' ? 'по смыслу' : 'по словам'}`)); break;
    case 'client.media_error': out.push(h('div', null, `${d.where || ''}: ${d.name || ''}${d.message ? ` — ${d.message}` : ''}${d.mime ? ` (${d.mime})` : ''}`), h('div', { class: 'muted' }, deviceName(d.ua))); break;
    case 'call.end': out.push(h('div', null, `${d.video ? 'видео' : 'аудио'} · ${d.status}${d.duration ? ` · ${d.duration} с` : ''}`)); break;
    default:
  }
  return out;
}

function targetOf(ev) {
  if (ev.target_type === 'user' && ev.target_id) return [' → ', userLink(ev.target_id)];
  return '';
}

function eventRow(ev, { showChat = true } = {}) {
  return h('tr', null,
    h('td', { class: 'ev-time' }, fmtDT(ev.ts)),
    h('td', null, ev.actor ? userLink(ev.actor.id) : 'система'),
    h('td', null, LABELS[ev.action] || ev.action, targetOf(ev)),
    h('td', null, showChat && ev.chat_id ? chatLink(ev.chat_id) : '', describe(ev)),
    h('td', { class: 'mono' }, ev.ip || ''));
}

function eventsTable(events, opts) {
  return h('div', { class: 'tablewrap' }, h('table', { class: 't' },
    h('thead', null, h('tr', null, ['Когда', 'Кто', 'Что сделал', 'Где / подробности', 'IP'].map((x) => h('th', null, x)))),
    h('tbody', null, events.length ? events.map((e) => eventRow(e, opts)) : h('tr', null, h('td', { colSpan: 5, class: 'muted' }, 'Событий нет')))));
}

// ---------------------------------------------------------------- views
function setView(...nodes) {
  stopLive();
  parkPlayer();   // what plays goes on while the page changes
  clear(view).append(...nodes.flat());
  placePlayer();
  window.scrollTo(0, 0);
}

// the lists of all people and all chats are big and every section wants them: they are fetched once and kept for half a minute (and not twice at the same time)
const dirCache = { at: 0, data: null, pending: null };
async function loadDirectories() {
  if (dirCache.data && Date.now() - dirCache.at < 30_000) return dirCache.data;
  if (dirCache.pending) return dirCache.pending;
  dirCache.pending = fetchDirectories().then((d) => { dirCache.data = d; dirCache.at = Date.now(); return d; }).finally(() => { dirCache.pending = null; });
  return dirCache.pending;
}
async function fetchDirectories() {
  // names and titles for the whole console; somebody without the right simply sees numbers
  const [u, c] = await Promise.all([may('users_view') ? get('/api/admin/users') : { users: [] }, may('chats_read') ? get('/api/admin/chats') : { chats: [] }]);
  state.users = new Map(u.users.map((x) => [x.id, x]));
  state.chats = new Map(c.chats.map((x) => [x.id, x]));
  return { users: u.users, chats: c.chats };
}

// ---- small SVG chart helpers (no libraries; presentation attributes only, so CSP stays strict)
const NS = 'http://www.w3.org/2000/svg';
function svgEl(name, attrs = {}, ...kids) {
  const el = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  for (const k of kids) if (k) el.append(k);
  return el;
}
const fmtDay = (ts) => new Date(ts).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });

function areaChart(days, values, label) {
  const W = 720, H = 240, L = 36, R = 14, T = 16, B = 28;
  const max = Math.max(4, ...values);
  const niceMax = Math.ceil(max / 4) * 4;
  const x = (i) => L + (i * (W - L - R)) / Math.max(1, values.length - 1);
  const y = (v) => T + (1 - v / niceMax) * (H - T - B);
  const pts = values.map((v, i) => [x(i), y(v)]);
  let line = `M${pts[0][0]},${pts[0][1]}`;
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1]; const [x1, y1] = pts[i]; const cx = (x0 + x1) / 2;
    line += ` C${cx},${y0} ${cx},${y1} ${x1},${y1}`;
  }
  const area = `${line} L${pts[pts.length - 1][0]},${H - B} L${pts[0][0]},${H - B} Z`;
  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img', 'aria-label': label });
  const grad = svgEl('linearGradient', { id: 'ag', x1: 0, y1: 0, x2: 0, y2: 1 },
    svgEl('stop', { offset: 0, 'stop-color': '#fbc700', 'stop-opacity': '.45' }), svgEl('stop', { offset: 1, 'stop-color': '#fbc700', 'stop-opacity': '0' }));
  svg.append(svgEl('defs', {}, grad));
  for (let i = 0; i <= 4; i++) {
    const gy = T + (i * (H - T - B)) / 4;
    svg.append(svgEl('line', { x1: L, x2: W - R, y1: gy, y2: gy, class: 'grid' }));
    const t = svgEl('text', { x: L - 8, y: gy + 4, class: 'axis', 'text-anchor': 'end' }); t.textContent = String(Math.round(niceMax - (i * niceMax) / 4));
    svg.append(t);
  }
  const step = Math.ceil(values.length / 7);
  days.forEach((d, i) => {
    if (i % step && i !== values.length - 1) return;
    const t = svgEl('text', { x: x(i), y: H - 8, class: 'axis', 'text-anchor': 'middle' }); t.textContent = fmtDay(d);
    svg.append(t);
  });
  svg.append(svgEl('path', { d: area, fill: 'url(#ag)' }), svgEl('path', { d: line, class: 'line', fill: 'none' }));
  const dot = svgEl('circle', { r: 5, class: 'dot', cx: pts[pts.length - 1][0], cy: pts[pts.length - 1][1] });
  const vline = svgEl('line', { class: 'vline', y1: T, y2: H - B, x1: -10, x2: -10 });
  svg.append(vline, dot);
  const wrap = h('div', { class: 'chart-wrap' }, svg);
  const tip = h('div', { class: 'chart-tip', hidden: true });
  wrap.append(tip);
  wrap.addEventListener('mousemove', (e) => {
    const r = svg.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W;
    let i = Math.round(((px - L) / (W - L - R)) * (values.length - 1));
    i = Math.max(0, Math.min(values.length - 1, i));
    vline.setAttribute('x1', String(pts[i][0])); vline.setAttribute('x2', String(pts[i][0]));
    dot.setAttribute('cx', String(pts[i][0])); dot.setAttribute('cy', String(pts[i][1]));
    tip.hidden = false; tip.textContent = `${fmtDay(days[i])} · ${values[i]}`;
    tip.style.left = `${(pts[i][0] / W) * r.width}px`; tip.style.top = `${(pts[i][1] / H) * r.height - 34}px`;
  });
  wrap.addEventListener('mouseleave', () => { tip.hidden = true; });
  return wrap;
}

function donut(parts, centerBig, centerSmall) {
  const total = parts.reduce((a, p) => a + p.v, 0) || 1;
  const R = 52, C = 2 * Math.PI * R;
  const svg = svgEl('svg', { viewBox: '0 0 140 140', class: 'donut', role: 'img' });
  svg.append(svgEl('circle', { cx: 70, cy: 70, r: R, fill: 'none', class: 'donut-bg', 'stroke-width': 18 }));
  let off = 0;
  for (const p of parts) {
    const len = (p.v / total) * C;
    const dash = Math.max(0, len - 2);
    if (len > 0) svg.append(svgEl('circle', {
      cx: 70, cy: 70, r: R, fill: 'none', stroke: p.c, 'stroke-width': 18, 'stroke-dasharray': `${dash} ${C - dash}`,
      'stroke-dashoffset': -off, transform: 'rotate(-90 70 70)',
    }));
    off += len;
  }
  const t1 = svgEl('text', { x: 70, y: 68, 'text-anchor': 'middle', class: 'donut-big' }); t1.textContent = centerBig;
  const t2 = svgEl('text', { x: 70, y: 86, 'text-anchor': 'middle', class: 'donut-small' }); t2.textContent = centerSmall;
  svg.append(t1, t2);
  return svg;
}

const KIND_NAMES = { text: 'Текст', image: 'Фото', video: 'Видео', audio: 'Аудио', voice: 'Голосовые', file: 'Файлы', call: 'Звонки', system: 'Служебные' };
const KIND_COLORS = ['#fbc700', '#2b2b2e', '#22b573', '#3b82f6', '#f97316', '#a855f7', '#ef4444', '#94a3b8'];
const SERIES = [
  ['messages', 'Сообщения'], ['events', 'Все события'], ['logins', 'Входы'], ['calls', 'Звонки'], ['users', 'Новые пользователи'],
];

function kpi(ico, tone, value, label, hint, go) {
  return h('button', { class: 'kpi', type: 'button', onclick: go, 'aria-label': `${label}: ${value}` },
    h('span', { class: `kpi-ico ${tone}` }, icon(ico, 22)),
    h('div', { class: 'kpi-body' }, h('span', { class: 'kpi-label' }, label), h('b', { class: 'kpi-val' }, String(value)),
      hint ? h('span', { class: 'kpi-hint' }, hint) : null));
}

const sum = (a) => a.reduce((x, y) => x + y, 0);
function initials(name) { return (name || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() || '').join(''); }

// CSP forbids style attributes in markup, so widths/colours are applied through the CSSOM after rendering.
function applyDynamicStyles() {
  document.querySelectorAll('[data-w]').forEach((el) => { el.style.width = `${el.dataset.w}%`; });
  document.querySelectorAll('.sw[data-c]').forEach((el) => { el.style.background = el.dataset.c; });
}

const ago = (ts) => {
  const m = Math.round((Date.now() - ts) / 60000);
  return m < 60 ? `${m} мин назад` : m < 2880 ? `${Math.round(m / 60)} ч назад` : `${Math.round(m / 1440)} дн. назад`;
};
const upFor = (sec) => (sec < 3600 ? `${Math.round(sec / 60)} мин` : sec < 172800 ? `${Math.round(sec / 3600)} ч` : `${Math.round(sec / 86400)} дн.`);

/** The dark top card: greeting, the three numbers that matter now, and the date. */
function heroCard(o, st) {
  const hr = new Date().getHours();
  const hello = hr < 5 ? 'Доброй ночи' : hr < 12 ? 'Доброе утро' : hr < 18 ? 'Добрый день' : 'Добрый вечер';
  const big = (v, l) => h('div', { class: 'hero-num' }, h('b', null, String(v)), h('span', null, l));
  return h('section', { class: 'adm-hero' },
    h('div', { class: 'hero-text' }, h('span', { class: 'hero-hi' }, hello), h('h2', null, 'Вот что происходит на сервере'),
      h('span', { class: 'hero-date' }, new Date().toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' }))),
    h('div', { class: 'hero-nums' }, big(st.online, 'в сети сейчас'), big(o.messages_24h, 'сообщений за сутки'), big(`+${o.new_users_7d}`, 'новых за неделю')));
}

/** What needs a look (only real problems are highlighted) and which parts of the server are running. */
function attentionPanels(o) {
  const a = o.attention;
  const items = [];
  const add = (tone, ico, text, hint, go) => items.push(h('button', { class: `att-row ${tone}`, type: 'button', onclick: go }, h('span', { class: 'att-ico' }, icon(ico, 18)), h('span', { class: 'att-text' }, h('b', null, text), hint ? h('small', null, hint) : null), icon('chevron', 16)));
  if (a.reports_open) add('warn', 'shield', `Жалоб без ответа: ${a.reports_open}`, 'Нужно посмотреть и решить', () => setTab('reports'));
  const diskPct = a.disk_total ? Math.round((a.disk_free / a.disk_total) * 100) : 100;
  if (diskPct < 15) add('bad', 'disk', `Мало места: свободно ${diskPct}%`, `${fmtBytes(a.disk_free)} из ${fmtBytes(a.disk_total)}`, () => setTab('server'));
  if (!a.last_backup_at) add('bad', 'disk', 'Резервных копий нет', 'Сделайте первую копию', () => setTab('server'));
  else if (Date.now() - a.last_backup_at > 2 * 86400_000) add('warn', 'disk', 'Давно не было резервной копии', ago(a.last_backup_at), () => setTab('server'));
  if (a.last_backup_at && !a.offsite) add('warn', 'disk', 'Копии лежат на том же диске', 'Если диск выйдет из строя, пропадёт всё. Задайте внешнюю папку или облако', () => setTab('server'));
  else if (a.offsite_ok === false) add('bad', 'disk', 'Копия не дошла до внешнего хранилища', 'Подробности на вкладке «Сервер»', () => setTab('server'));
  if (a.files_mirror_error) add('warn', 'disk', 'Вторая копия файлов не пишется', a.files_mirror_error, () => setTab('server'));
  if (a.backup_verify && !a.backup_verify.ok) add('bad', 'disk', 'Проверка резервной копии не прошла', (a.backup_verify.problems || []).join('; '), () => setTab('server'));
  if (a.integrity && !a.integrity.ok) add('bad', 'shield', 'Проверка записи данных нашла проблемы', (a.integrity.problems || []).join('; ').slice(0, 140), () => setTab('server'));
  if (a.failed_logins_24h >= 10) add('warn', 'lock', `Неудачных входов за сутки: ${a.failed_logins_24h}`, 'Возможен подбор пароля', () => { state.preset = { action: 'auth.login_failed' }; setTab('journal'); });
  if (a.banned) add('info', 'block', `Заблокировано аккаунтов: ${a.banned}`, null, () => setTab('users'));
  if (o.registration === 'open') add('info', 'users', 'Регистрация открыта для всех', 'Можно ограничить по приглашениям', () => setTab('access'));
  const ok = !items.some((x) => /warn|bad/.test(x.className));
  const svc = (name, on, hint) => h('div', { class: 'svc' }, h('span', { class: `svc-dot ${on ? 'on' : 'off'}` }), h('span', null, name), h('small', { class: 'muted' }, on ? 'работает' : hint));
  const bar = (label, v) => h('div', { class: 'mtr' }, h('span', null, label), h('i', null, h('u', { dataset: { w: String(Math.min(100, Math.round(v))) } })), h('b', null, `${Math.round(v)}%`));
  return h('div', { class: 'row-2 even' },
    h('section', { class: 'panel' },
      h('div', { class: 'panel-head' }, h('h2', null, 'Требует внимания'), h('span', { class: `att-badge ${ok ? 'ok' : 'warn'}` }, ok ? 'всё в порядке' : 'есть что проверить')),
      items.length ? h('div', { class: 'att-list' }, items) : h('p', { class: 'muted' }, 'Жалоб, проблем с диском и копиями нет.')),
    h('section', { class: 'panel' },
      h('div', { class: 'panel-head' }, h('h2', null, 'Службы и нагрузка'), h('span', { class: 'muted' }, `работает ${upFor(a.uptime)}`)),
      h('div', { class: 'svc-grid' },
        svc('Звонки (TURN)', a.services.calls, 'не настроено'), svc('Расшифровка речи', a.services.speech, 'выключена'),
        svc('Перевод', a.services.translate, 'выключен'), svc('Поиск по смыслу', a.services.search, 'выключен')),
      h('div', { class: 'mtrs' }, bar('Процессор', a.cpu), bar('Память', a.mem), bar('Диск занят', 100 - diskPct))));
}

async function viewOverview() {
  const tz = -new Date().getTimezoneOffset();
  const [o, st, , ev] = await Promise.all([get('/api/admin/overview'), get(`/api/admin/stats?tz=${tz}&days=14`), loadDirectories(), may('journal') ? get('/api/admin/audit?limit=12') : { events: [] }]);
  let series = 'messages';
  const chartHolder = h('div');
  const totalLabel = h('span', { class: 'muted' });
  const tabs = h('div', { class: 'chips' }, SERIES.map(([k, l]) => h('button', {
    class: 'chip', type: 'button', 'aria-pressed': String(k === series),
    onclick: (e) => { series = k; tabs.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b === e.currentTarget))); drawChart(); },
  }, l)));
  function drawChart() {
    const vals = st.series[series];
    clear(chartHolder).append(areaChart(st.days, vals, SERIES.find((x) => x[0] === series)[1]));
    totalLabel.textContent = `за 14 дней: ${sum(vals)}`;
  }
  drawChart();

  const kinds = Object.entries(st.kinds).sort((a, b) => b[1] - a[1]);
  const parts = kinds.map(([k, v], i) => ({ k, v, c: KIND_COLORS[i % KIND_COLORS.length] }));
  const totalWeek = sum(parts.map((p) => p.v));
  const maxTop = Math.max(1, ...st.top_users.map((u) => u.n));
  const feed = h('div', { class: 'feed' });
  const drawFeed = (events) => clear(feed).append(...(events.length ? events.map((e) => h('div', { class: 'feed-row' },
    h('span', { class: 'feed-dot' }),
    h('div', { class: 'feed-body' },
      h('div', null, h('b', null, e.actor ? userLink(e.actor.id) : 'система'), ' ', LABELS[e.action] || e.action, targetOf(e), e.chat_id ? [' · ', chatLink(e.chat_id)] : ''),
      h('span', { class: 'muted' }, fmtDT(e.ts))))) : [h('p', { class: 'muted' }, 'Событий пока нет')]));
  drawFeed(ev.events);

  const today = st.series.messages[st.series.messages.length - 1];
  setView(
    heroCard(o, st),
    h('div', { class: 'kpis' },
      kpi('users', 'tone-gold', o.users, 'Пользователи', `+${o.new_users_7d} за 7 дней`, () => setTab('users')),
      kpi('bolt', 'tone-green', st.online, 'В сети сейчас', `${o.active_sessions} активных сессий`, () => { state.preset = { onlineOnly: true }; setTab('users'); }),
      kpi('chat', 'tone-blue', o.messages, 'Сообщений всего', `сегодня ${today} · за 24 ч ${o.messages_24h}`, () => { state.preset = { action: 'message' }; setTab('journal'); }),
      kpi('grid', 'tone-violet', o.chats, 'Чатов', `${st.chat_types.direct || 0} личных · ${st.chat_types.group || 0} групп · ${st.chat_types.channel || 0} каналов`, () => setTab('chats')),
      kpi('disk', 'tone-orange', fmtBytes(o.storage_bytes), 'Хранилище', `${o.files} файлов · открыть чаты`, () => setTab('chats')),
      kpi('shield', 'tone-red', o.events_24h, 'Событий за 24 ч', `${o.admins} админ${o.admins === 1 ? '' : 'ов'}`, () => { state.preset = {}; setTab('journal'); })),
    h('div', { class: 'row-2' },
      h('section', { class: 'panel wide' },
        h('div', { class: 'panel-head' }, h('h2', null, icon('trend', 18), 'Активность'), totalLabel), tabs, chartHolder),
      h('section', { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', null, 'Состав сообщений'), h('span', { class: 'muted' }, '7 дней')),
        totalWeek ? h('div', { class: 'donut-box' }, donut(parts, String(totalWeek), 'сообщений'),
          h('ul', { class: 'legend' }, parts.map((p) => h('li', null, h('span', { class: 'sw', dataset: { c: p.c } }), h('span', null, KIND_NAMES[p.k] || p.k), h('b', null, String(p.v)))))) :
          h('p', { class: 'muted' }, 'За неделю сообщений ещё не было'))),
    h('div', { class: 'row-3' },
      h('section', { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', null, 'Самые активные'), h('span', { class: 'muted' }, '7 дней')),
        st.top_users.length ? h('div', { class: 'toplist' }, st.top_users.map((u, i) => h('a', { class: 'top-row', href: '#', onclick: (e) => { e.preventDefault(); openUser(u.id); } },
          h('span', { class: 'rank' }, String(i + 1)),
          h('span', { class: 'av' }, u.avatar ? h('img', { src: u.avatar, alt: '' }) : initials(u.name)),
          h('span', { class: 'top-main' }, h('b', null, u.name), h('span', { class: 'bar' }, h('i', { dataset: { w: String(Math.round((u.n / maxTop) * 100)) } }))),
          h('b', { class: 'top-n' }, String(u.n))))) : h('p', { class: 'muted' }, 'Нет данных')),
      h('section', { class: 'panel span-2' },
        h('div', { class: 'panel-head' }, h('h2', null, icon('list', 18), 'Последние события'),
          h('a', { href: '#', class: 'link-more', onclick: (e) => { e.preventDefault(); setTab('journal'); } }, 'Весь журнал →')),
        feed)),
    attentionPanels(o),
    h('div', { class: 'note' }, icon('shield', 18), h('span', null, 'Журнал фиксирует вход и выход, изменения профилей и чатов, отправку, правку и удаление сообщений (с прежним текстом). Просмотр переписки администратором тоже записывается.')),
  );
  applyDynamicStyles();
  if (may('journal')) startLive(async () => { drawFeed((await get('/api/admin/audit?limit=12')).events); }, 8000);
}

async function viewUsers() {
  let { users } = await loadDirectories();
  const body = h('tbody');
  const search = h('input', { class: 'input', type: 'search', placeholder: 'Имя, @username или телефон' });
  let onlineOnly = !!state.preset?.onlineOnly;
  state.preset = null;
  // on a wide screen a click opens the person at the side (list stays, no new page); on a phone it is the full page as before
  const wide = window.matchMedia('(min-width: 1180px)');
  let picked = null;
  const side = h('aside', { class: 'pp-side', 'aria-label': 'Пользователь' });
  const split = h('div', { class: 'pp-split' });
  const onlineChip = h('button', { class: 'chip', type: 'button', 'aria-pressed': String(onlineOnly), onclick: () => { onlineOnly = !onlineOnly; onlineChip.setAttribute('aria-pressed', String(onlineOnly)); draw(); } }, 'Только в сети');
  const pick = (id) => { if (!wide.matches) { openUser(id); return; } picked = id; draw(); drawSide(); };
  const draw = () => {
    const t = search.value.trim().toLowerCase();
    clear(body).append(...users.filter((u) => (!onlineOnly || u.online) && (!t || [u.name, u.username, u.phone].some((x) => (x || '').toLowerCase().includes(t)))).map((u) =>
      h('tr', { class: `click${u.id === picked ? ' sel' : ''}`, onclick: () => pick(u.id) },
        h('td', null, h('b', null, u.name), u.is_admin ? [' ', h('span', { class: 'pill ok' }, 'админ')] : '', u.is_bot ? [' ', h('span', { class: 'pill' }, 'бот')] : '', u.banned ? [' ', h('span', { class: 'pill warn' }, 'заблокирован')] : ''),
        h('td', null, u.username ? `@${u.username}` : ''), h('td', { class: 'mono' }, u.phone),
        h('td', null, u.online ? h('span', { class: 'pill ok' }, 'в сети') : fmtDT(u.last_seen)),
        h('td', null, String(u.messages)), h('td', null, String(u.chats)), h('td', null, String(u.sessions)), h('td', { class: 'ev-time' }, u.quota ? `${fmtBytes(u.storage || 0)} / ${fmtBytes(u.quota)}` : fmtBytes(u.storage || 0)), h('td', { class: 'ev-time' }, fmtDT(u.created_at)))));
  };
  const reload = async () => { dirCache.at = 0; ({ users } = await loadDirectories()); draw(); drawSide(); };
  const drawSide = () => {
    const u = users.find((x) => x.id === picked);
    split.classList.toggle('open', !!u && wide.matches);
    if (!u) { clear(side); return; }
    const act = async (fn) => { try { await fn(); await reload(); } catch (e) { notify(errMsg(e)); } };
    const qIn = h('input', { class: 'input', type: 'number', min: 0, placeholder: 'МБ: пусто — как у всех, 0 — без лимита', 'aria-label': 'Лимит хранилища, МБ', value: u.quota ? Math.round(u.quota / 1048576) : '' });
    const stat = (n, label) => h('div', { class: 'pp-stat' }, h('b', null, String(n)), h('small', null, label));
    const bar = u.quota ? h('div', { class: 'pp-bar', title: `${fmtBytes(u.storage || 0)} из ${fmtBytes(u.quota)}` }, h('i', { dataset: { w: String(Math.min(100, Math.round(((u.storage || 0) / u.quota) * 100))) } })) : null;
    clear(side).append(
      h('div', { class: 'pp-head' },
        u.avatar ? h('img', { class: 'ud-ava', src: u.avatar, alt: '' }) : h('span', { class: 'ud-ava ph', 'aria-hidden': 'true' }, (u.name || '?').slice(0, 1).toUpperCase()),
        h('div', { class: 'pp-who' }, h('b', { class: 'ellipsis' }, u.name), h('small', { class: 'muted ellipsis' }, [u.username ? `@${u.username}` : '', u.phone].filter(Boolean).join(' · '))),
        h('button', { class: 'ash-x', type: 'button', 'aria-label': 'Закрыть', onclick: () => { picked = null; draw(); drawSide(); } }, icon('close', 18))),
      h('div', { class: 'ud-pills' }, u.online ? h('span', { class: 'pill ok' }, 'в сети') : h('span', { class: 'pill' }, `был(а) ${fmtShort(u.last_seen)}`), u.is_admin ? h('span', { class: 'pill ok' }, 'админ') : null, u.banned ? h('span', { class: 'pill warn' }, 'заблокирован') : null),
      h('div', { class: 'pp-stats' }, stat(u.messages, 'сообщений'), stat(u.chats, 'чатов'), stat(u.sessions, 'сессий')),
      h('div', { class: 'pp-f' }, h('span', null, `Хранилище: ${fmtBytes(u.storage || 0)}${u.quota ? ` из ${fmtBytes(u.quota)}` : u.is_admin ? ' (админ без лимита)' : ''}`), bar,
        may('users_quota') ? h('div', { class: 'toolbar' }, qIn, h('button', { class: 'btn small', type: 'button', onclick: () => act(() => send('PUT', `/api/admin/users/${u.id}/quota`, { mb: qIn.value === '' ? null : Number(qIn.value) })) }, 'Сохранить')) : null),
      h('div', { class: 'pp-acts' },
        h('button', { class: 'btn', type: 'button', onclick: () => openUser(u.id) }, 'Открыть полностью'),
        !may('journal') ? null : h('button', { class: 'btn secondary', type: 'button', onclick: () => { state.preset = { actor: u.id }; setTab('journal'); } }, 'Журнал'),
        !may('users_manage') ? null : h('button', { class: 'btn secondary', type: 'button', onclick: async () => { if (!(await askConfirm('Завершить все сессии пользователя?'))) return; act(() => send('POST', `/api/admin/users/${u.id}/logout`)); } }, 'Завершить сессии'),
        !may('users_block') || u.is_admin ? null : u.banned
          ? h('button', { class: 'btn secondary', type: 'button', onclick: () => act(() => send('POST', `/api/admin/users/${u.id}/ban`, { banned: false })) }, 'Разблокировать')
          : h('button', { class: 'btn danger-o', type: 'button', onclick: async () => {
            const reason = await askText('Заблокировать аккаунт? Все сессии будут завершены.', 'Причина (необязательно)', 'Заблокировать');
            if (reason === null) return;
            act(() => send('POST', `/api/admin/users/${u.id}/ban`, { banned: true, reason }));
          } }, 'Заблокировать')));
    applyDynamicStyles();
  };
  search.addEventListener('input', draw);
  wide.addEventListener?.('change', () => { drawSide(); });
  draw();
  split.append(
    h('div', { class: 'pp-main' }, h('div', { class: 'toolbar' }, search, onlineChip),
      h('div', { class: 'panel tablewrap' }, h('table', { class: 't' },
        h('thead', null, h('tr', null, ['Имя', 'Username', 'Телефон', 'Был(а) / в сети', 'Сообщений', 'Чатов', 'Сессий', 'Файлы', 'Регистрация'].map((x) => h('th', null, x)))), body))),
    side);
  setView(split);
}

// ---------------------------------------------------------------- exports of messages: download at once or hand out a link with limits
const FORMAT_CHOICES = [['zip-media', 'Архив ZIP с файлами', { format: 'zip', media: true }], ['zip', 'Архив ZIP (только переписка)', { format: 'zip', media: false }], ['html', 'Страница (.html)', { format: 'html' }], ['txt', 'Текст (.txt)', { format: 'txt' }], ['json', 'Данные (.json)', { format: 'json' }]];
const TTL_CHOICES = [['1', '1 час'], ['24', '1 день'], ['168', '7 дней'], ['720', '30 дней'], ['2160', '90 дней']];
const COUNT_CHOICES = [['1', 'один раз'], ['3', '3 раза'], ['10', '10 раз'], ['', 'без ограничения']];
const VIEW_CHOICES = [['', 'без ограничения'], ['1', 'один раз'], ['3', '3 раза'], ['10', '10 раз']];
const linkUrl = (token) => `${location.origin}/x/${token}`;
const LINK_STATUS = { active: ['ok', 'действует'], expired: ['', 'срок вышел'], used: ['', 'использована'], revoked: ['warn', 'отозвана'] };

/** The window of an export: what to give, in which form, and for how long/how many times/with which password. `scope`: 'chat' or 'user'. */
function openExportDialog({ scope, id, title }) {
  const done = () => { document.removeEventListener('keydown', key, true); box.remove(); };
  const key = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(); } };
  const sel = (label, choices, value) => h('label', { class: 'xd-f' }, h('span', null, label), h('select', { class: 'as-select' }, choices.map(([v, l]) => h('option', { value: v, selected: v === value }, l))));
  const fmt = sel('Как скачать', FORMAT_CHOICES.map(([v, l]) => [v, l]), scope === 'message' ? 'zip-media' : 'zip-media');
  const ttl = sel('Ссылка действует', TTL_CHOICES, '24');
  const cnt = sel('Скачать можно', COUNT_CHOICES, '');
  const opens = sel('Открыть можно', VIEW_CHOICES, '');
  const box1 = (label, on, hint) => { const i = h('input', { type: 'checkbox', checked: on }); return { i, node: h('label', { class: 'xd-chk' }, i, h('span', null, label, hint ? h('small', { class: 'muted' }, hint) : null)) }; };
  const cView = box1('Показать на странице сразу', true, 'фото, видео, голосовое, текст: получатель видит то, что ждал');
  const cDl = box1('Разрешить скачивание', true, 'выключите, если нужно только посмотреть');
  const cHide = box1('Скрыть имена и название чата', false);
  const cNotify = box1('Сообщить мне, когда откроют', false);
  const syncDl = () => { fmt.querySelector('select').disabled = !cDl.i.checked; cnt.querySelector('select').disabled = !cDl.i.checked; };
  cDl.i.addEventListener('change', syncDl);
  const since = h('input', { class: 'as-date', type: 'date', 'aria-label': 'С даты' });
  const until = h('input', { class: 'as-date', type: 'date', 'aria-label': 'По дату' });
  const pass = h('input', { class: 'input', type: 'text', placeholder: 'Пароль (необязательно)', autocomplete: 'off', maxLength: 100, 'aria-label': 'Пароль' });
  const note = h('input', { class: 'input', placeholder: 'Заметка для себя (необязательно)', maxLength: 200, 'aria-label': 'Заметка' });
  const val = (label) => label.querySelector('select').value;
  const spec = () => {
    const c = FORMAT_CHOICES.find((x) => x[0] === val(fmt))[2];
    const day = (v, end) => (v ? String(new Date(`${v}T${end ? '23:59:59.999' : '00:00:00'}`).getTime()) : '');
    return { scope, scope_id: id, format: c.format, media: !!c.media, since: day(since.value, false), until: day(until.value, true) };
  };
  const options = () => {
    const dl = cDl.i.checked;
    return { view: cView.i.checked, allow_download: dl, hide_names: cHide.i.checked, notify: cNotify.i.checked, max_views: val(opens) === '' ? null : Number(val(opens)), max_downloads: !dl || val(cnt) === '' ? null : Number(val(cnt)) };
  };
  const body = h('div', { class: 'xd-body' });
  const err = h('div', { class: 'err', role: 'alert' });
  const form = () => {
    clear(body).append(
      h('h3', null, 'Ссылка и выгрузка'), h('p', { class: 'muted' }, title),
      h('div', { class: 'xd-checks' }, cView.node, cDl.node, cHide.node, cNotify.node),
      fmt,
      scope === 'message' ? h('span', { hidden: true }) : h('div', { class: 'xd-f' }, h('span', null, 'За период (необязательно)'), h('div', { class: 'row' }, since, h('span', { class: 'at-lab' }, '—'), until)),
      h('div', { class: 'xd-split' }, ttl, opens), cnt, pass, note, err,
      h('div', { class: 'adlg-btns xd-btns' },
        h('button', { class: 'btn secondary', type: 'button', onclick: done }, 'Закрыть'),
        h('a', { class: 'btn secondary', href: '#', title: 'Скачать себе, без ссылки', onclick: (e) => { e.currentTarget.href = `/api/admin/exports/now?${new URLSearchParams(spec())}`; } }, 'Скачать себе'),
        h('button', { class: 'btn', type: 'button', onclick: async (e) => {
          const btn = e.currentTarget; btn.disabled = true; err.textContent = '';
          if (!cView.i.checked && !cDl.i.checked) { err.textContent = 'Включите хотя бы одно: показать на странице или разрешить скачивание'; btn.disabled = false; return; }
          try { const r = await send('POST', '/api/admin/exports', { ...spec(), ...options(), hours: Number(val(ttl)), password: pass.value, note: note.value }); created(r.link); } catch (x) { err.textContent = errMsg(x); btn.disabled = false; }
        } }, 'Создать ссылку')));
  };
  const created = (l) => {
    const url = linkUrl(l.token);
    const field = h('input', { class: 'input xd-url', readOnly: true, value: url, 'aria-label': 'Ссылка', onfocus: (e) => e.target.select() });
    const copy = h('button', { class: 'btn', type: 'button', onclick: async (e) => { try { await navigator.clipboard.writeText(url); e.currentTarget.textContent = 'Скопировано ✓'; } catch { field.select(); } } }, 'Копировать');
    clear(body).append(
      h('h3', null, 'Ссылка готова'), h('p', { class: 'muted' }, l.title),
      h('div', { class: 'row xd-row' }, field, copy),
      h('div', { class: 'xd-qr' }, qrCanvas(url, 150, { logo: false, animate: false })),
      h('p', { class: 'muted' }, `${l.view ? 'Откроется страница с содержимым' : 'Страница с кнопкой «Скачать»'}${l.view && l.max_views ? ` (открыть можно ${l.max_views} ${l.max_views === 1 ? 'раз' : 'раза'})` : ''}. ${l.allow_download ? `Скачать ${l.max_downloads === null ? 'можно сколько угодно раз' : `можно ${l.max_downloads} ${l.max_downloads === 1 ? 'раз' : 'раза'}`}` : 'Скачивание отключено'}${l.password ? ' · нужен пароль' : ''}${l.hide_names ? ' · имена скрыты' : ''}. Действует до ${fmtDT(l.expires_at)}. Ссылку можно отозвать в разделе «Доступ и рассылка».`),
      h('div', { class: 'adlg-btns' }, h('button', { class: 'btn', type: 'button', onclick: () => { done(); if (state.tab === 'access') setTab('access'); } }, 'Готово')));
    field.select();
  };
  const box = h('div', { class: 'adlg', role: 'dialog', 'aria-modal': 'true', onclick: (e) => { if (e.target === box) done(); } }, h('div', { class: 'adlg-card xd' }, body));
  document.addEventListener('keydown', key, true);
  document.body.append(box);
  form();
}

// ---------------------------------------------------------------- one message: save its file as it is, or hand out a link to exactly this message
const KIND_NAME = { image: 'Фото', video: 'Видео', voice: 'Голосовое сообщение', audio: 'Аудио', file: 'Файл', text: 'Сообщение' };
const iosDevice = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
/** The file of a message goes to the device exactly as it was sent (the same bytes, the same name): no conversion, no archive. */
async function saveAsIs(file) {
  const url = `/api/admin/files/${file.id}?download=1`;
  if (iosDevice() && navigator.share) { await saveFile({ url, name: file.name, mime: file.mime }, { toast: (x) => notify(x, 2500) }); return; }
  const a = h('a', { href: url, download: file.name || '' });
  document.body.append(a); a.click(); a.remove();
  notify(`Скачивается: ${file.name || 'файл'}`, 2500);
}
/** A pretty window: what is shared, for how long, and the finished link with Copy / Share / Open. */
function openShareSheet({ mid, title, kind, file, text }) {
  let hours = 168; let allowDl = true; let link = null;
  const done = () => { document.removeEventListener('keydown', key, true); box.remove(); };
  const key = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(); } };
  const body = h('div', { class: 'ash' });
  const preview = () => h('div', { class: 'ash-pre' },
    h('span', { class: 'ash-ico' }, icon(file ? (kind === 'image' ? 'image' : kind === 'video' ? 'video' : kind === 'voice' || kind === 'audio' ? 'mic' : 'file') : 'chat', 22)),
    h('span', { class: 'ash-pre-t' }, h('b', null, file ? (file.name || KIND_NAME[kind] || 'Файл') : (String(text || '').slice(0, 90) || 'Сообщение')), h('small', null, file ? `${KIND_NAME[kind] || 'Файл'}${file.size ? ` · ${fmtBytes(file.size)}` : ''}` : title)));
  const seg = (items, value, pick) => h('div', { class: 'ash-seg', role: 'group' }, items.map(([v, label]) => h('button', { type: 'button', class: v === value ? 'on' : '', 'aria-pressed': String(v === value), onclick: () => pick(v) }, label)));
  const form = () => {
    clear(body).append(
      h('div', { class: 'ash-head' }, h('h3', null, 'Поделиться сообщением'), h('button', { class: 'ash-x', type: 'button', 'aria-label': 'Закрыть', onclick: done }, icon('close', 20))),
      preview(),
      h('div', { class: 'ash-f' }, h('span', null, 'Ссылка действует'), seg([[24, '1 день'], [168, '7 дней'], [720, '30 дней']], hours, (v) => { hours = v; form(); })),
      file ? h('button', { class: `ash-sw${allowDl ? ' on' : ''}`, type: 'button', role: 'switch', 'aria-checked': String(allowDl), onclick: () => { allowDl = !allowDl; form(); } }, h('i'), h('span', null, h('b', null, 'Можно скачать'), h('small', null, allowDl ? 'получатель сможет сохранить файл как есть' : 'только посмотреть на странице'))) : null,
      h('p', { class: 'ash-note' }, 'Откроется только это сообщение. Ссылку можно отозвать в разделе «Доступ и рассылка».'),
      h('button', { class: 'btn ash-go', type: 'button', onclick: async (e) => {
        e.currentTarget.disabled = true; e.currentTarget.textContent = 'Создаю…';
        try { link = (await send('POST', '/api/admin/exports', { scope: 'message', scope_id: mid, format: 'zip', media: !!file, view: true, allow_download: !file || allowDl, hide_names: false, notify: false, max_views: null, max_downloads: null, hours, password: '', note: '' })).link; ready(); } catch (x) { notify(errMsg(x)); form(); }
      } }, 'Создать ссылку'));
  };
  const ready = () => {
    const url = linkUrl(link.token);
    const field = h('input', { class: 'input ash-url', readOnly: true, value: url, 'aria-label': 'Ссылка', onfocus: (e) => e.target.select() });
    const copyBtn = h('button', { class: 'btn ash-go', type: 'button', onclick: async (e) => { try { await navigator.clipboard.writeText(url); e.currentTarget.textContent = 'Скопировано ✓'; } catch { field.select(); notify('Выделите ссылку и скопируйте'); } } }, icon('copy', 18), 'Копировать');
    clear(body).append(
      h('div', { class: 'ash-head' }, h('h3', null, 'Ссылка готова'), h('button', { class: 'ash-x', type: 'button', 'aria-label': 'Закрыть', onclick: done }, icon('close', 20))),
      preview(), field,
      h('div', { class: 'ash-acts' }, copyBtn,
        navigator.share ? h('button', { class: 'btn secondary', type: 'button', onclick: async () => { try { await navigator.share({ title: 'Suhbat-dosh', url }); } catch { /* closed */ } } }, icon('forward', 18), 'Поделиться') : null,
        h('a', { class: 'btn secondary', href: url, target: '_blank', rel: 'noopener' }, 'Открыть')),
      h('div', { class: 'ash-qr' }, qrCanvas(url, 132, { logo: false, animate: false })),
      h('p', { class: 'ash-note' }, `Действует ${hours === 24 ? '1 день' : hours === 168 ? '7 дней' : '30 дней'}${file && !allowDl ? ', только просмотр' : ''}.`));
    field.select();
  };
  const box = h('div', { class: 'adlg ash-box', role: 'dialog', 'aria-modal': 'true', onclick: (e) => { if (e.target === box) done(); } }, h('div', { class: 'adlg-card ash-card' }, body));
  document.addEventListener('keydown', key, true);
  document.body.append(box);
  form();
}

/** The links that were handed out: what, until when, how many times used; copy the address, revoke. */
async function exportsPanel() {
  const box = h('section', { class: 'panel' });
  async function paint() {
    let d;
    try { d = await get('/api/admin/exports'); } catch { clear(box).append(h('p', { class: 'muted' }, 'Не удалось получить список')); return; }
    clear(box).append(h('h2', null, icon('download', 18), 'Ссылки на выгрузки'),
      h('p', { class: 'muted' }, 'Выгрузка одного сообщения, сообщений чата или всего, что написал пользователь, отдаётся ссылкой с ограничениями: сколько действует, сколько раз можно скачать, пароль. Создаётся там, где вы смотрите переписку: у сообщения кнопка ⇪, на странице чата меню «Скачать», на странице пользователя «Выгрузить».'),
      d.links.length ? h('div', { class: 'tablewrap' }, h('table', { class: 't compact' },
        h('thead', null, h('tr', null, ['Что', 'Вид', 'Открыто', 'Скачано', 'До', 'Статус', ''].map((x) => h('th', null, x)))),
        h('tbody', null, d.links.map((l) => h('tr', null,
          h('td', null, h('b', null, l.title), l.note ? h('small', { class: 'muted' }, ` · ${l.note}`) : null),
          h('td', null, [l.view ? '👁 ' : '', l.allow_download ? `⬇ ${l.format.toUpperCase()}${l.media ? '+файлы' : ''}` : 'без скачивания', l.password ? ' 🔒' : '', l.hide_names ? ' 🎭' : ''].join('')),
          h('td', { title: l.last_view_at ? `последний раз ${fmtDT(l.last_view_at)}` : '' }, l.view ? `${l.views}${l.max_views === null ? '' : ` из ${l.max_views}`}` : '—'),
          h('td', null, l.allow_download ? `${l.downloads}${l.max_downloads === null ? '' : ` из ${l.max_downloads}`}` : '—'),
          h('td', { class: 'ev-time' }, fmtShort(l.expires_at)),
          h('td', null, h('span', { class: `pill ${LINK_STATUS[l.status][0]}` }, LINK_STATUS[l.status][1])),
          h('td', { class: 'br-actions' },
            l.status === 'active' ? h('button', { class: 'btn small secondary', type: 'button', onclick: async (e) => { try { await navigator.clipboard.writeText(linkUrl(l.token)); e.currentTarget.textContent = '✓'; } catch { notify(linkUrl(l.token), 9000); } } }, 'Копировать') : null,
            l.status !== 'revoked' ? h('button', { class: 'btn small secondary', type: 'button', title: 'Продлить на сутки', onclick: async () => { try { await send('PATCH', `/api/admin/exports/${l.id}`, { extend_hours: 24 }); } catch (e) { notify(errMsg(e)); } paint(); } }, '+1 день') : null,
            l.status === 'active' ? h('button', { class: 'btn small danger-o', type: 'button', onclick: async () => { if (!(await askConfirm(`Отозвать ссылку «${l.title}»? Она сразу перестанет работать.`, 'Отозвать'))) return; try { await send('DELETE', `/api/admin/exports/${l.id}`); } catch (e) { notify(errMsg(e)); } paint(); } }, 'Отозвать') : null)))))) : h('p', { class: 'muted' }, 'Ссылок пока нет.'));
  }
  await paint();
  return box;
}

/** The new password for a person: typed here (or made up with one press); a login is asked for only when the account has none. Resolves to { username, password } (password '' = make one up) or null. */
function askPassword(text, needLogin) {
  return new Promise((resolve) => {
    const done = (v) => { document.removeEventListener('keydown', key, true); box.remove(); resolve(v); };
    const login = needLogin ? h('input', { class: 'input', placeholder: 'Логин (латиница, от 5 символов)', maxLength: 32, autocapitalize: 'none', autocomplete: 'off', 'aria-label': 'Логин' }) : null;
    const pass = h('input', { class: 'input', type: 'text', placeholder: 'Новый пароль (от 8 символов)', maxLength: 200, autocomplete: 'off', spellcheck: false, 'aria-label': 'Новый пароль' });
    const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
    const make = () => { const a = new Uint32Array(12); crypto.getRandomValues(a); pass.value = Array.from(a, (n) => abc[n % abc.length]).join(''); };
    const ok = () => done({ username: login ? login.value.trim() : '', password: pass.value });
    const key = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(null); }
      else if (e.key === 'Enter' && (e.target === pass || e.target === login)) { e.preventDefault(); ok(); }
    };
    const box = h('div', { class: 'adlg', role: 'dialog', 'aria-modal': 'true', onclick: (e) => { if (e.target === box) done(null); } },
      h('div', { class: 'adlg-card' }, h('p', { class: 'adlg-text' }, text), login, pass,
        h('div', { class: 'adlg-btns' }, h('button', { class: 'btn secondary', type: 'button', onclick: () => done(null) }, 'Отмена'), h('button', { class: 'btn secondary', type: 'button', onclick: make }, 'Придумать'), h('button', { class: 'btn', type: 'button', onclick: ok }, 'Задать'))));
    document.addEventListener('keydown', key, true);
    document.body.append(box);
    (login || pass).focus();
  });
}

/** A question with a text field (a reason): resolves to the text ('' if left empty) or null when cancelled. Esc cancels, Enter confirms. */
function askText(text, label, ok = 'Подтвердить', value = '') {
  return new Promise((resolve) => {
    const done = (v) => { document.removeEventListener('keydown', key, true); box.remove(); resolve(v); };
    const input = h('input', { class: 'input', placeholder: label, maxLength: 200, value, 'aria-label': label });
    const key = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(null); }
      else if (e.key === 'Enter' && e.target === input) { e.preventDefault(); done(input.value.trim()); }
    };
    const box = h('div', { class: 'adlg', role: 'dialog', 'aria-modal': 'true', onclick: (e) => { if (e.target === box) done(null); } },
      h('div', { class: 'adlg-card' }, h('p', { class: 'adlg-text' }, text), input,
        h('div', { class: 'adlg-btns' }, h('button', { class: 'btn secondary', type: 'button', onclick: () => done(null) }, 'Отмена'), h('button', { class: 'btn danger', type: 'button', onclick: () => done(input.value.trim()) }, ok))));
    document.addEventListener('keydown', key, true);
    document.body.append(box);
    input.focus();
  });
}

/** A block that is closed until the administrator opens it. */
const fold = (title, count, ...body) => h('details', { class: 'panel fold' },
  h('summary', null, h('span', { class: 'fold-t' }, title), count !== null && count !== undefined ? h('span', { class: 'fold-n' }, String(count)) : null, h('span', { class: 'fold-go', 'aria-hidden': 'true' }, icon('chevron', 18))),
  h('div', { class: 'fold-body' }, ...body));

async function showUser(id) {
  showTab('users', false);
  const d = await get(`/api/admin/users/${id}`);
  const u = d.user;
  const run = (label, fn, after) => async () => {
    if (label && !(await askConfirm(label))) return;
    try { await fn(); await (after ? after() : openUser(id)); } catch (e) { notify(errMsg(e)); }
  };
  const act = (ico, label, cls, onclick, title) => h('button', { class: `btn small ud-act ${cls}`.trim(), type: 'button', title: title || label, 'aria-label': label, onclick }, icon(ico, 16), h('span', null, label));

  // the top: who this is, and what can be done with the account
  const head = h('section', { class: 'panel ud-head' },
    h('div', { class: 'ud-who' },
      u.avatar ? h('img', { class: 'ud-ava', src: u.avatar, alt: '' }) : h('span', { class: 'ud-ava ph', 'aria-hidden': 'true' }, (u.name || '?').slice(0, 1).toUpperCase()),
      h('div', { class: 'ud-name' },
        h('h2', null, u.name),
        h('div', { class: 'ud-pills' },
          u.username ? h('span', { class: 'muted' }, `@${u.username}`) : null,
          u.is_admin ? h('span', { class: 'pill ok' }, 'админ') : null,
          u.online ? h('span', { class: 'pill ok' }, 'в сети') : h('span', { class: 'pill' }, `был(а) ${fmtShort(u.last_seen)}`),
          u.banned_at ? h('span', { class: 'pill warn', title: u.ban_reason || '' }, 'заблокирован') : null))),
    h('div', { class: 'ud-actions' },
      !may('journal') ? null : act('list', 'Журнал', 'secondary', () => { state.preset = { actor: id }; setTab('journal'); }, 'Действия этого пользователя в журнале'),
      !may('chats_export') ? null : act('download', 'Выгрузить', 'secondary', () => openExportDialog({ scope: 'user', id, title: `Всё, что написал ${u.name}: в личных чатах, группах и каналах` }), 'Скачать сообщения пользователя или дать ссылку на них'),
      !may('users_manage') ? null : act('logout', 'Завершить сессии', 'secondary', run('Завершить все сессии пользователя?', () => send('POST', `/api/admin/users/${id}/logout`))),
      u.is_bot || !state.owner || u.id === state.meId ? null : act('key', 'Задать пароль', 'secondary', async () => {
        const v = await askPassword(`Новый пароль для «${u.name}». Старый перестанет работать, все сессии будут завершены. Оставьте поле пустым, чтобы пароль придумал сервер.`, !u.username);
        if (!v) return;
        try {
          const r = await send('POST', `/api/admin/users/${id}/password`, { ...(v.password ? { password: v.password } : {}), ...(v.username ? { username: v.username } : {}) });
          await askConfirm(`Передайте человеку. Пароль показывается один раз.\nЛогин: ${r.login}\nПароль: ${r.password}`, 'Готово', false);
          await openUser(id);
        } catch (e) { notify(e.message === 'admin_account' ? 'Это администратор: у него свой пароль админки' : errMsg(e)); }
      }, 'Пароль даёт только администратор'),
      u.is_bot || !state.owner ? null : act('shield', u.is_admin ? 'Снять админа' : 'Сделать админом', 'secondary', run(u.is_admin ? 'Снять права администратора?' : 'Выдать права администратора?', () => send('POST', `/api/admin/users/${id}/admin`, { is_admin: !u.is_admin }))),
      h('span', { class: 'ud-sp' }),
      !may('users_block') ? null : u.banned_at
        ? act('block', 'Разблокировать', '', run(null, () => send('POST', `/api/admin/users/${id}/ban`, { banned: false })))
        : act('block', 'Заблокировать', 'danger-o', async () => {
          const reason = await askText('Заблокировать аккаунт? Все сессии будут завершены.', 'Причина (необязательно)', 'Заблокировать');
          if (reason === null) return;
          try { await send('POST', `/api/admin/users/${id}/ban`, { banned: true, reason }); await openUser(id); } catch (e) { notify(errMsg(e)); }
        }),
      !may('users_delete') ? null : act('trash', 'Удалить', 'danger-o', run('Удалить аккаунт навсегда? Личные чаты будут удалены, сообщения в группах останутся.', () => send('DELETE', `/api/admin/users/${id}`), () => setTab('users')))));

  // chats: the most useful part, right under the top
  const typeName = { direct: 'личный', group: 'группа', channel: 'канал' };
  const chatRow = (c) => h('button', { class: 'ud-chat', type: 'button', disabled: !may('chats_read'), onclick: () => openChat(c.id) },
    h('span', { class: `ud-ci ${c.type}`, 'aria-hidden': 'true' }, (c.title || '#').slice(0, 1).toUpperCase()),
    h('span', { class: 'ud-cm' }, h('b', { class: 'ellipsis' }, c.title || `#${c.id}`),
      h('small', { class: 'muted ellipsis' }, `${typeName[c.type] || c.type}${c.role && c.role !== 'member' ? ` · ${c.role}` : ''} · с ${fmtShort(c.joined_at)}`)),
    c.banned ? h('span', { class: 'pill warn' }, 'заблокирован') : null,
    h('span', { class: 'ud-cn', title: 'написал сообщений' }, String(c.sent)),
    h('span', { class: 'ud-go', 'aria-hidden': 'true' }, icon('chevron', 16)));
  // search among the chats of this person: by name, and by kind (personal, groups, channels)
  const chatList = h('div', { class: 'ud-chats' });
  const chatHead = h('h2', null, `Чаты · ${d.chats.length}`);
  const chatFind = h('input', { class: 'input', type: 'search', placeholder: 'Найти чат, группу или канал…', 'aria-label': 'Поиск по чатам пользователя', autocomplete: 'off' });
  let chatKind = '';
  const kindBtns = [['', 'Все'], ['direct', 'Личные'], ['group', 'Группы'], ['channel', 'Каналы']].map(([k, label]) => {
    const n = k ? d.chats.filter((c) => c.type === k).length : d.chats.length;
    const b = h('button', { class: 'ud-kind', type: 'button', 'aria-pressed': 'false', onclick: () => { chatKind = k; paintChats(); } }, label, h('small', null, String(n)));
    b.dataset.k = k;
    return b;
  });
  const paintChats = () => {
    const term = chatFind.value.trim().toLowerCase();
    const list = d.chats.filter((c) => (!chatKind || c.type === chatKind) && (!term || String(c.title || '').toLowerCase().includes(term)));
    clear(chatList).append(...(list.length ? list.map(chatRow) : [h('p', { class: 'muted' }, 'Ничего не найдено')]));
    chatHead.textContent = term || chatKind ? `Чаты · ${list.length} из ${d.chats.length}` : `Чаты · ${d.chats.length}`;
    for (const b of kindBtns) b.setAttribute('aria-pressed', String(b.dataset.k === chatKind));
  };
  chatFind.addEventListener('input', paintChats);
  paintChats();
  const chatsPanel = h('section', { class: 'panel' }, chatHead,
    d.chats.length ? [h('div', { class: 'ud-chatbar' }, chatFind, h('div', { class: 'ud-kinds' }, kindBtns)), chatList] : h('p', { class: 'muted' }, 'Чатов нет'));

  const dir = state.users.get(id) || {};
  const qIn = h('input', { class: 'input', type: 'number', min: 0, placeholder: 'МБ (пусто — как у всех, 0 — без лимита)', 'aria-label': 'Лимит хранилища, МБ', value: dir.quota ? Math.round(dir.quota / 1048576) : '' });
  // free the disk: the files of this person go, the messages stay (a mirrored one is not downloaded again)
  const PK = [['image', 'Фото'], ['video', 'Видео'], ['audio', 'Аудио и голосовые'], ['file', 'Другие файлы']];
  const picks = new Map(PK.map(([k]) => [k, h('input', { type: 'checkbox', checked: k !== 'image' })]));
  const olderSel = h('select', { class: 'input', 'aria-label': 'Возраст файлов' }, [['', 'любые по возрасту'], ['30', 'старше 30 дней'], ['90', 'старше 90 дней'], ['365', 'старше года']].map(([v, t]) => h('option', { value: v }, t)));
  const purgeInfo = h('p', { class: 'muted' }, '…');
  const TK = [['direct', 'Личные'], ['group', 'Группы'], ['channel', 'Каналы']];
  const tpicks = new Map(TK.map(([k]) => [k, h('input', { type: 'checkbox', checked: true })]));
  const tcount = new Map(TK.map(([k]) => [k, h('small', { class: 'muted' }, '')]));
  const purgeQs = () => new URLSearchParams({ kinds: PK.filter(([k]) => picks.get(k).checked).map(([k]) => k).join(','), chat_types: TK.filter(([k]) => tpicks.get(k).checked).map(([k]) => k).join(',') || 'none', ...(olderSel.value ? { older_days: olderSel.value } : {}) });
  const recount = async () => {
    try {
      const r = await get(`/api/admin/users/${id}/purge?${purgeQs()}`);
      purgeInfo.textContent = r.files ? `Будет удалено: ${r.files} файлов, ${fmtBytes(r.bytes)}. Сообщения останутся.` : 'Под выбранное ничего не подходит';
      purgeBtn.disabled = !r.files;
      for (const [k] of TK) tcount.get(k).textContent = r.types?.[k]?.files ? ` ${r.types[k].files} · ${fmtBytes(r.types[k].bytes)}` : '';
    } catch (e) { purgeInfo.textContent = errMsg(e); }
  };
  const purgeBtn = h('button', { class: 'btn danger', type: 'button', onclick: async () => {
    if (!(await askConfirm('Удалить файлы этого пользователя с диска? Это нельзя отменить. Сами сообщения останутся, но без вложений.'))) return;
    try { const r = await send('POST', `/api/admin/users/${id}/purge`, { confirm: true, kinds: purgeQs().get('kinds'), chat_types: purgeQs().get('chat_types'), older_days: olderSel.value || undefined }); notify(`Удалено ${r.files} файлов, освобождено ${fmtBytes(r.bytes)}`); await openUser(id); } catch (e) { notify(errMsg(e)); }
  } }, 'Удалить файлы');
  for (const el of [...picks.values(), ...tpicks.values(), olderSel]) el.addEventListener('change', recount);
  const purge = !may('users_delete') ? null : h('div', { class: 'ud-purge' },
    h('h3', null, 'Освободить место'),
    h('p', { class: 'muted' }, 'Где удалять:'),
    h('div', { class: 'ud-purge-kinds' }, TK.map(([k, t]) => h('label', { class: 'chk' }, tpicks.get(k), ` ${t}`, tcount.get(k)))),
    h('p', { class: 'muted' }, 'Что удалять:'),
    h('div', { class: 'ud-purge-kinds' }, PK.map(([k, t]) => h('label', { class: 'chk' }, picks.get(k), ` ${t}`))),
    olderSel, purgeInfo, purgeBtn);
  const storage = fold('Хранилище', fmtBytes(dir.storage || 0),
    h('p', { class: 'muted' }, `Занято файлами в чатах: ${fmtBytes(dir.storage || 0)}${dir.quota ? ` из ${fmtBytes(dir.quota)}` : ' (без лимита)'}`),
    h('div', { class: 'toolbar' }, qIn, h('button', { class: 'btn', type: 'button', onclick: run(null, () => send('PUT', `/api/admin/users/${id}/quota`, { mb: qIn.value === '' ? null : Number(qIn.value) })) }, 'Сохранить лимит')),
    purge);
  if (purge) recount();

  // how this person signs in: always in view (not folded)
  const access = h('section', { class: 'panel ud-access' }, h('h2', null, icon('key', 18), 'Вход в аккаунт'),
    h('dl', { class: 'dl' },
      h('dt', null, 'Логин'), h('dd', { class: 'mono' }, u.username ? `@${u.username}` : 'нет'),
      h('dt', null, 'Телефон'), h('dd', { class: 'mono' }, u.phone || '—'),
      h('dt', null, 'E-mail'), h('dd', null, u.email || '—'),
      h('dt', null, 'Пароль'), h('dd', null, u.has_password ? 'задан' : 'не задан (вход по коду)'),
      u.admin_login ? [h('dt', null, 'Логин админки'), h('dd', { class: 'mono' }, u.admin_login)] : ''));

  const profile = fold('Профиль', null,
    h('dl', { class: 'dl' },
      h('dt', null, 'Телефон'), h('dd', { class: 'mono' }, u.phone || '—'), h('dt', null, 'Username'), h('dd', null, u.username ? `@${u.username}` : '—'),
      h('dt', null, 'Статус'), h('dd', null, u.status || '—'), h('dt', null, 'О себе'), h('dd', null, u.bio || '—'),
      h('dt', null, 'Регистрация'), h('dd', null, fmtDT(u.created_at)), h('dt', null, 'Последний визит'), h('dd', null, u.online ? 'в сети' : fmtDT(u.last_seen)),
      u.banned_at ? [h('dt', null, 'Блокировка'), h('dd', null, `${fmtDT(u.banned_at)}${u.ban_reason ? ` · ${u.ban_reason}` : ''}`)] : '',
      h('dt', null, 'Приватность'), h('dd', { class: 'muted' }, `фото — ${u.privacy.photo}, статус — ${u.privacy.status}, был(а) — ${u.privacy.last_seen}`),
      d.blocks.length ? [h('dt', null, 'Заблокировал'), h('dd', null, d.blocks.map((b) => b.name).join(', '))] : ''));

  const sessions = fold('Сессии', d.sessions.length,
    h('div', { class: 'tablewrap ud-sessions' }, h('table', { class: 't compact' },
      h('thead', null, h('tr', null, ['Устройство', 'IP', 'Активность', ''].map((x) => h('th', null, x)))),
      h('tbody', null, d.sessions.map((s) => h('tr', null, h('td', { title: s.device }, deviceName(s.device)), h('td', { class: 'mono' }, s.ip),
        h('td', { class: 'ev-time', title: `создана ${fmtDT(s.created_at)}` }, fmtShort(s.last_active)),
        h('td', null, s.revoked ? h('span', { class: 'pill' }, 'завершена') : h('span', { class: 'pill ok' }, 'активна'))))))));

  setView(
    backCrumb('#/users', '← Пользователи'),
    head, access, chatsPanel, profile, sessions, storage,
  );
}

/** One chat as a line of the list: a round mark, the title, the last line, the time and the numbers. */
function chatLine(c) {
  const title = c.title || `#${c.id}`;
  const lastLine = c.last ? `${c.last.author ? `${c.last.author}: ` : ''}${c.last.text}` : 'Сообщений нет';
  return h('button', { class: 'achat', type: 'button', onclick: () => openChat(c.id) },
    h('span', { class: 'achat-ava', 'aria-hidden': 'true' }, initials(title)),
    h('span', { class: 'achat-main' }, h('b', { class: 'ellipsis' }, title), h('small', { class: 'muted ellipsis' }, lastLine)),
    h('span', { class: 'achat-side' },
      h('small', { class: 'muted' }, c.last_message_at ? fmtShort(c.last_message_at) : ''),
      h('small', { class: 'muted' }, `${c.messages} сообщ.${c.type === 'direct' ? '' : ` · ${c.members} уч.`}`)));
}

/** The chats of one person: personal, groups, channels. */
async function showChatsOf(uid) {
  showTab('chats', false);
  const { chats } = await get(`/api/admin/chats/of/${uid}`);
  await loadDirectories();
  const kinds = [['direct', 'Личные'], ['group', 'Группы'], ['channel', 'Каналы']];
  const count = (k) => chats.filter((c) => c.type === k).length;
  let kind = kinds.find(([k]) => count(k))?.[0] || 'direct';
  const search = h('input', { class: 'as-input', type: 'search', placeholder: 'Название чата', 'aria-label': 'Поиск по чатам этого человека' });
  const body = h('div', { class: 'achats' });
  const chips = kinds.map(([k, l]) => h('button', { class: 'chip', type: 'button', onclick: () => { kind = k; draw(); } }, `${l} ${count(k)}`));
  const draw = () => {
    chips.forEach((b, i) => b.setAttribute('aria-pressed', String(kinds[i][0] === kind)));
    const t = search.value.trim().toLowerCase();
    const shown = chats.filter((c) => c.type === kind && (!t || (c.title || '').toLowerCase().includes(t)));
    clear(body).append(...(shown.length ? shown.map(chatLine) : [h('p', { class: 'muted' }, 'Здесь ничего нет')]));
  };
  search.addEventListener('input', draw);
  draw();
  const who = state.users.get(uid);
  setView(backCrumb('#/chats', '← Все люди'),
    h('h2', null, who ? who.name : `Пользователь #${uid}`),
    h('div', { class: 'achat-tools' }, h('div', { class: 'at-row' }, h('label', { class: 'as-search' }, h('span', { class: 'as-ico', 'aria-hidden': 'true' }, '⌕'), search)), h('div', { class: 'chips' }, chips)),
    h('div', { class: 'panel' }, body));
}

async function viewChats() {
  const { people } = await get('/api/admin/chats/people');
  await loadDirectories();
  const body = h('div', { class: 'achats' });
  const search = h('input', { class: 'as-input', type: 'search', placeholder: 'Имя человека или слова из сообщений', 'aria-label': 'Поиск' });
  let mode = 'text';
  const modeChips = [['text', 'По словам'], ['meaning', '✨ По смыслу']].map(([k, l]) => h('button', { class: 'chip', type: 'button', 'aria-pressed': String(k === mode), onclick: () => { mode = k; modeChips.forEach((b, i) => b.setAttribute('aria-pressed', String(i === (k === 'text' ? 0 : 1)))); findMessages(); } }, l));
  const found = h('section', { class: 'panel', hidden: true });
  // filters of the search in messages: what kind, whose, when, in which chats
  const fKind = h('select', { class: 'input', 'aria-label': 'Что искать' }, [['', 'любые сообщения'], ['photo', 'фото'], ['video', 'видео'], ['voicemsg', 'голосовые'], ['audio', 'аудио'], ['file', 'файлы'], ['link', 'ссылки'], ['gif', 'GIF']].map(([v, t]) => h('option', { value: v }, t)));
  const fType = h('select', { class: 'input', 'aria-label': 'Где искать' }, [['', 'везде'], ['direct', 'личные чаты'], ['group', 'группы'], ['channel', 'каналы']].map(([v, t]) => h('option', { value: v }, t)));
  const fAuthor = h('input', { class: 'input', type: 'search', placeholder: 'Чьи (имя)', 'aria-label': 'Автор' });
  const fSince = h('input', { class: 'input', type: 'date', 'aria-label': 'С даты' });
  const fUntil = h('input', { class: 'input', type: 'date', 'aria-label': 'По дату' });
  const filtersOn = () => !!(fKind.value || fType.value || fAuthor.value.trim() || fSince.value || fUntil.value);
  const filterQs = () => {
    const p = new URLSearchParams();
    if (fKind.value) p.set('kind', fKind.value);
    if (fType.value) p.set('chat_type', fType.value);
    if (fAuthor.value.trim()) p.set('author', fAuthor.value.trim());
    if (fSince.value) p.set('since', String(new Date(`${fSince.value}T00:00:00`).getTime()));
    if (fUntil.value) p.set('until', String(new Date(`${fUntil.value}T23:59:59`).getTime()));
    return p.toString();
  };
  const filterBox = h('details', { class: 'afilters' }, h('summary', null, icon('filter', 16), ' Фильтры'),
    h('div', { class: 'afilters-grid' }, fKind, fType, fAuthor, h('label', { class: 'afilters-d' }, 'С ', fSince), h('label', { class: 'afilters-d' }, 'По ', fUntil)));
  // every person is a category of their own: the numbers of personal chats, groups and channels, and a tap opens them
  const draw = () => {
    const t = search.value.trim().toLowerCase();
    const shown = people.filter((p) => !t || (p.name || '').toLowerCase().includes(t) || (p.username || '').toLowerCase().includes(t));
    clear(body).append(...(shown.length ? shown.map((p) => h('button', { class: 'achat', type: 'button', onclick: () => go(`#/chats/user/${p.id}`) },
      h('span', { class: 'achat-ava', 'aria-hidden': 'true' }, initials(p.name)),
      h('span', { class: 'achat-main' }, h('b', { class: 'ellipsis' }, p.name || `#${p.id}`, p.username ? h('small', { class: 'muted' }, ` @${p.username}`) : null),
        h('span', { class: 'acounts' }, h('span', { class: 'acount' }, `Личные ${p.direct}`), h('span', { class: 'acount' }, `Группы ${p.group}`), h('span', { class: 'acount' }, `Каналы ${p.channel}`))),
      h('span', { class: 'achat-side' }, h('small', { class: 'muted' }, p.last_at ? fmtShort(p.last_at) : ''), h('span', { class: 'ud-go', 'aria-hidden': 'true' }, icon('chevron', 16)))))
      : [h('p', { class: 'muted' }, 'Никого не найдено')]));
  };
  // messages: by the words, or by meaning
  let seq = 0;
  async function findMessages() {
    const term = search.value.trim();
    const mine = ++seq;
    const narrowed = mode === 'text' && filtersOn();   // with a filter the words may be left out: "all voice messages of this person"
    if (term.length < (mode === 'meaning' ? 3 : 2) && !(narrowed && term.length === 0)) { found.hidden = true; return; }
    found.hidden = false;
    clear(found).append(h('p', { class: 'muted' }, 'Ищу…'));
    let r;
    try { r = await get(`/api/admin/search?mode=${mode}&q=${encodeURIComponent(term)}${mode === 'text' && filtersOn() ? `&${filterQs()}` : ''}`); } catch (e) {
      if (mine !== seq) return;
      clear(found).append(h('p', { class: 'muted' }, e.status === 503 || /503|semantic_unavailable/.test(String(e.message)) ? 'Поиск по смыслу сейчас недоступен: служба не запущена. Работает поиск по словам.' : errMsg(e)));
      return;
    }
    if (mine !== seq) return;
    clear(found).append(h('h2', null, `Сообщения · ${r.results.length}`),
      r.results.length ? h('div', { class: 'ud-chats' }, r.results.map((m) => h('button', { class: 'ud-chat find', type: 'button', onclick: () => openChat(m.chat_id, m.id) },
        h('span', { class: 'ud-cm' },
          h('b', { class: 'ellipsis' }, state.chats.get(m.chat_id)?.title || `#${m.chat_id}`),
          h('small', { class: 'ellipsis' }, m.text),
          h('small', { class: 'muted ellipsis' }, `${authorOf(m)} · ${fmtShort(m.created_at)}`)),
        m.score != null ? h('span', { class: 'ud-cn', title: 'насколько близко по смыслу' }, `${Math.round(m.score * 100)}%`) : null,
        h('span', { class: 'ud-go', 'aria-hidden': 'true' }, icon('chevron', 16))))) : h('p', { class: 'muted' }, 'Ничего не найдено'));
  }
  let timer = 0;
  search.addEventListener('input', () => { draw(); clearTimeout(timer); timer = setTimeout(findMessages, 450); });
  for (const el of [fKind, fType, fSince, fUntil]) el.addEventListener('change', findMessages);
  fAuthor.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(findMessages, 450); });
  draw();
  setView(state.readLimited ? h('p', { class: 'muted' }, 'Вам открыта только часть переписки: это решает главный администратор.') : '',
    h('div', { class: 'achat-tools' }, h('div', { class: 'at-row' }, h('label', { class: 'as-search' }, h('span', { class: 'as-ico', 'aria-hidden': 'true' }, '⌕'), search), h('div', { class: 'chips' }, modeChips)), filterBox),
    found,
    h('div', { class: 'panel' }, body));
  search.focus();
}

const DAY_FMT = new Intl.DateTimeFormat('ru-RU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const dayOf = (ts) => new Date(ts).toDateString();
const clock = (ts) => new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

/** Who wrote a message: the Telegram name for copied chats, else the account. */
const authorOf = (m) => m.import_author || m.sender?.name || '—';

/** Text with working links, and the words searched for marked. */
function richText(text, term) {
  const parts = linkify(String(text ?? ''));
  if (!term) return parts;
  const low = term.toLowerCase();
  return parts.flatMap((p) => {
    if (typeof p !== 'string') return [p];
    const out = [];
    let at = 0;
    const lower = p.toLowerCase();
    for (let i = lower.indexOf(low); i >= 0; i = lower.indexOf(low, at)) {
      if (i > at) out.push(p.slice(at, i));
      out.push(h('mark', null, p.slice(i, i + term.length)));
      at = i + term.length;
    }
    if (at < p.length) out.push(p.slice(at));
    return out;
  });
}
// in a conversation: @name opens the person here when there is such a person, otherwise in Telegram; a number is copied
document.addEventListener('suhbat:mention', (e) => {
  const name = String(e.detail?.username || '').toLowerCase();
  const u = [...state.users.values()].find((x) => (x.username || '').toLowerCase() === name);
  if (u) openUser(u.id); else window.open(`https://t.me/${encodeURIComponent(e.detail.username)}`, '_blank', 'noopener');
});
document.addEventListener('suhbat:phone', async (e) => {
  try { await navigator.clipboard.writeText(e.detail.phone); notify(`Номер ${e.detail.phone} скопирован`, 2500); } catch { notify(e.detail.phone); }
});

/** A player with the speed under it (the video of a message keeps its own controls). */
const isMotion = (f) => /^(gif|sticker)[.]/.test(f.name || '') || f.mime === 'video/webm';
const isSticker = (f) => /^sticker[.]/.test(f.name || '') || f.mime === 'video/webm' || f.mime === 'image/webp';

/** The place of a picture is kept before it arrives (its size is known), so the conversation does not jump while the pictures load. */
function sized(img, f) {
  const w = Number(f?.width); const hh = Number(f?.height);
  const known = w > 0 && hh > 0;
  if (isSticker(f) || isMotion(f)) {
    // a sticker is at most 200 x 200: its box is kept from its shape (a square while the shape is not known)
    const ratio = known ? w / hh : 1;
    img.style.aspectRatio = String(ratio);
    img.style.width = `${Math.round(Math.min(200, 200 * ratio))}px`;
  } else if (known) {
    img.style.aspectRatio = `${w} / ${hh}`;
    img.style.width = `${Math.round(Math.min(w, (320 * w) / hh, 340))}px`;
  } else {
    img.style.aspectRatio = '4 / 3';   // the shape is not known: a usual one, so that the correction later is small
    img.style.width = '240px';
  }
  return img;
}

/** A video keeps its box before it loads (its real shape when known, else 16:9 with black bars), so the conversation does not jump. */
function sizedVideo(v, f) {
  const w = Number(f?.width); const hh = Number(f?.height);
  const ratio = w > 0 && hh > 0 ? w / hh : 16 / 9;
  v.style.aspectRatio = String(ratio);
  v.style.width = `${Math.round(Math.min(320, 360 * ratio))}px`;
  return v;
}

function player(media) {
  media.addEventListener('loadedmetadata', () => { media.playbackRate = currentSpeed(); });
  return h('div', { class: 'abub-player' }, media, media.tagName === 'VIDEO' ? h('button', { class: 'abub-expand', type: 'button', title: 'Открыть крупно', 'aria-label': 'Открыть крупно' }, '⤢') : null);
}

// Videos are loaded, and the short looping ones (stickers, GIFs) are played, only while they are near the screen: a conversation with hundreds of them
// must not start hundreds of downloads and decoders at once (this was what made the page freeze).
const nearScreen = typeof IntersectionObserver === 'function' ? new IntersectionObserver((entries) => {
  for (const e of entries) {
    const v = e.target;
    if (v.classList.contains('abub-motion')) {
      if (e.isIntersecting) { const p = v.play?.(); if (p?.catch) p.catch(() => { /* the browser wants a touch first */ }); } else v.pause?.();
    } else if (e.isIntersecting) {
      if (v.preload === 'none' && v.paused && !v.currentTime && v.readyState === 0) { v.preload = 'metadata'; try { v.load(); } catch { /* it loads when played */ } }
      nearScreen.unobserve(v);
    }
  }
}, { rootMargin: '400px 0px' }) : null;
function lazyVideo(v) {
  if (nearScreen) { v.preload = 'none'; nearScreen.observe(v); }
  return v;
}

// ---------------------------------------------------------------- the one player of the console
// A voice message or a piece of music is drawn the way Telegram draws it (a round button, a waveform that fills as it plays, the time) and is played by
// ONE sound object that lives outside of any page: going to another conversation, another section or reloading the list does not stop it.
// The bar (previous, play, next, who, time, volume, speed) follows the sound; when a message ends the next one of that conversation starts.
const BARS = 38;
const wave = (seed) => {
  let x = 0;
  for (const ch of String(seed)) x = (x * 31 + ch.charCodeAt(0)) >>> 0;
  return Array.from({ length: BARS }, (_, i) => { x = (x * 1664525 + 1013904223) >>> 0; const v = (x >>> 24) / 255; return Math.round(20 + 80 * (Math.abs(Math.sin(i * 0.6 + v * 2.2)) * 0.55 + v * 0.45)); });
};
const mmss = (t) => { const x = Math.max(0, Math.floor(t || 0)); return `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`; };

function voiceBubble(m) {
  const f = m.file;
  return h('div', { class: `avm${m.kind === 'audio' ? ' avm-music' : ''}`, dataset: { fid: f.id, src: `/api/admin/files/${f.id}`, dur: String(m.duration || 0) } },
    h('button', { class: 'avm-play', type: 'button', 'aria-label': 'Играть / пауза' }, '▶'),
    h('div', { class: 'avm-body' },
      m.kind === 'audio' ? h('div', { class: 'avm-name ellipsis', title: f.name }, f.name) : '',
      h('div', { class: 'avm-wave', role: 'slider', 'aria-label': 'Перемотка', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': 0 }, wave(f.id).map((p) => h('i', { style: { height: `${p}%` } }))),
      h('span', { class: 'avm-time' }, mmss(m.duration || 0))));
}

const AUD = new Audio();
AUD.preload = 'auto';
const PL = { item: null, queue: [], list: null, whoWhen: null, bar: null, src: '', ui: null };
const PL_SEL = '.avm, video.abub-vid:not(.abub-motion)';
const sameItem = (a, b) => !!a && !!b && a.fid === b.fid;
// "who" (the author and the time) is worked out only when it is shown: working it out for every message of a long conversation each time the list
// of the player is taken searched all the messages once for each voice message, which froze the page
const itemOf = (el) => (el.matches('.avm')
  ? { kind: 'a', fid: el.dataset.fid, src: el.dataset.src, dur: Number(el.dataset.dur) || 0, el, get who() { return PL.whoWhen?.(el) || ''; } }
  : { kind: 'v', fid: `v:${el.currentSrc || el.src}`, el, get who() { return PL.whoWhen?.(el) || ''; } });
const listItems = () => (PL.list?.isConnected ? [...PL.list.querySelectorAll(PL_SEL)].map(itemOf) : []);
const curMedia = () => (PL.item ? (PL.item.kind === 'a' ? AUD : PL.item.el) : null);
const queueNow = () => {
  const l = listItems();
  if (!PL.item || l.some((x) => sameItem(x, PL.item))) PL.queue = l;   // the queue of the conversation that is open, or the one the sound came from
  return PL.queue;
};
const keepHost = () => {
  let k = document.getElementById('apl-keep');
  if (!k) { k = h('div', { id: 'apl-keep', 'aria-hidden': 'true', style: { position: 'fixed', left: '-9999px', top: '0', width: '1px', height: '1px', overflow: 'hidden' } }); document.body.append(k); }
  return k;
};
const floatHost = () => {
  let k = document.getElementById('apl-float');
  if (!k) { k = h('div', { id: 'apl-float', class: 'apl-float' }); document.body.append(k); }
  return k;
};
/** A video that plays is moved out of the page before the page is rebuilt (taking a playing video out of the page would stop it). */
function keepVideos() {
  if (!PL.item) return;
  queueNow();
  const host = keepHost();
  for (const it of PL.queue) if (it.kind === 'v' && it.el.isConnected && !host.contains(it.el)) host.append(it.el);
  if (PL.item.kind === 'v' && !host.contains(PL.item.el)) host.append(PL.item.el);
  for (const v of [...host.children]) if (!PL.queue.some((it) => it.el === v) && v !== PL.item?.el) v.remove();
}
/** A section or a conversation is about to be replaced: what plays goes on, the bar stays in view. */
function parkPlayer() {
  if (!PL.bar) return;
  keepVideos();
  if (PL.item && PL.bar.parentElement?.className !== 'adm-side') floatHost().append(PL.bar);
}
function placePlayer() {
  const bar = PL.bar;
  if (!bar) return;
  const side = document.querySelector('.adm-side');
  const stick = document.querySelector('.achat-stick');
  const to = stick || (matchMedia('(max-width: 860px)').matches && side ? side : floatHost());   // inside a conversation the bar is in the conversation (under its header), on a phone too
  if (bar.parentElement !== to) to.append(bar);
}
window.addEventListener('resize', () => { if (PL.bar?.isConnected) placePlayer(); });

const lit = new Set();   // the voice messages that are drawn as playing or chosen: only these are touched when the sound moves
function paintAvm(el, act) {
  const playing = act && !AUD.paused;
  el.classList.toggle('act', act);
  el.classList.toggle('playing', playing);
  el.querySelector('.avm-play').textContent = playing ? '⏸' : '▶';
  const total = act && Number.isFinite(AUD.duration) && AUD.duration > 0 ? AUD.duration : Number(el.dataset.dur) || 0;
  const frac = act && total ? Math.min(1, AUD.currentTime / total) : 0;
  const bars = el.querySelectorAll('.avm-wave i');
  const on = Math.round(frac * bars.length);
  bars.forEach((b, i) => b.classList.toggle('on', i < on));
  el.querySelector('.avm-wave').setAttribute('aria-valuenow', String(Math.round(frac * 100)));
  el.querySelector('.avm-time').textContent = act ? `${mmss(AUD.currentTime)} / ${mmss(total)}` : mmss(total);
}
function paintPlayer() {
  const u = PL.ui;
  const m = curMedia();
  // this runs several times a second while a sound plays: only the voice messages that were or are the chosen one are redrawn, not every one of the page
  const now = PL.item?.kind === 'a' ? [...document.querySelectorAll(`.avm[data-fid="${CSS.escape(PL.item.fid)}"]`)] : [];
  for (const el of [...lit]) if (!now.includes(el)) { if (el.isConnected) paintAvm(el, false); lit.delete(el); }
  for (const el of now) { paintAvm(el, true); lit.add(el); }
  if (!u || !PL.item || !m) return;
  u.play.textContent = m.paused ? '▶' : '⏸';
  u.time.textContent = mmss(m.currentTime);
  const all = PL.queue;
  const at = all.findIndex((x) => sameItem(x, PL.item));
  u.prev.disabled = at <= 0;
  u.next.disabled = at < 0 || at >= all.length - 1;
  u.spd.textContent = `${currentSpeed()}x`;
  u.mute.textContent = m.muted || m.volume === 0 ? '🔇' : '🔊';
}

function playItem(it, from = 0) {
  const same = sameItem(PL.item, it);
  if (PL.item?.kind === 'v' && PL.item.el !== it.el) PL.item.el.pause();
  if (it.kind === 'a') for (const v of document.querySelectorAll('video')) if (!v.paused) v.pause();
  PL.item = it;
  queueNow();
  PL.bar.hidden = false;
  placePlayer();
  PL.ui.who.textContent = it.who;
  const vol = Number(PL.ui.vol.value);
  if (it.kind === 'a') {
    if (!same || PL.src !== it.src) { AUD.src = it.src; PL.src = it.src; if (from) AUD.addEventListener('loadedmetadata', () => { AUD.currentTime = from; }, { once: true }); }
    else if (from) AUD.currentTime = from;
    AUD.volume = vol;
    AUD.playbackRate = currentSpeed();
    AUD.play().catch(() => {});
  } else {
    AUD.pause();
    it.el.playbackRate = currentSpeed();
    it.el.volume = vol;
    if (from) it.el.currentTime = from;
    it.el.play().catch(() => {});
  }
  paintPlayer();
}
function stepPlayer(d, byHand = true) {
  const all = queueNow();
  const to = all[all.findIndex((x) => sameItem(x, PL.item)) + d];
  if (!to) return;
  const live = PL.list?.isConnected && [...PL.list.querySelectorAll(PL_SEL)].find((el) => itemOf(el).fid === to.fid);
  if (live && byHand) live.scrollIntoView({ block: 'center', behavior: 'smooth' });   // the player going on by itself never moves the page under the reader
  playItem(live ? itemOf(live) : to);
}

for (const ev of ['play', 'pause', 'timeupdate', 'durationchange', 'loadedmetadata', 'volumechange']) AUD.addEventListener(ev, paintPlayer);
AUD.addEventListener('ended', () => stepPlayer(1, false));
const isTheVideo = (e) => e.target?.matches?.('video.abub-vid:not(.abub-motion)');
document.addEventListener('play', (e) => {
  if (!isTheVideo(e) || !PL.bar) return;
  AUD.pause();   // a video that starts takes the place of the sound
  if (PL.item?.kind === 'v' && PL.item.el === e.target) { paintPlayer(); return; }
  PL.item = itemOf(e.target);
  queueNow();
  PL.bar.hidden = false;
  placePlayer();
  PL.ui.who.textContent = PL.item.who;
  e.target.playbackRate = currentSpeed();
  paintPlayer();
}, true);
for (const ev of ['pause', 'timeupdate']) document.addEventListener(ev, (e) => { if (isTheVideo(e) && e.target === PL.item?.el) paintPlayer(); }, true);
document.addEventListener('ended', (e) => { if (isTheVideo(e) && e.target === PL.item?.el) stepPlayer(1, false); }, true);

// a tap on the round button plays or pauses; a tap on the waveform goes to that place
document.addEventListener('click', (e) => {
  const box = e.target.closest?.('.avm');
  if (!box || !PL.bar) return;
  const wv = e.target.closest('.avm-wave');
  const it = itemOf(box);
  const mine = sameItem(PL.item, it);
  if (wv) {
    const r = wv.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (e.clientX - r.left) / (r.width || 1)));
    const total = mine && Number.isFinite(AUD.duration) && AUD.duration > 0 ? AUD.duration : it.dur;
    if (!total) return;
    if (mine) { AUD.currentTime = frac * total; if (AUD.paused) AUD.play().catch(() => {}); } else playItem(it, frac * total);
  } else if (e.target.closest('.avm-play')) {
    if (mine && !AUD.paused) AUD.pause(); else playItem(it);
  }
});

function buildPlayerBar() {
  const prev = h('button', { class: 'apl-btn', type: 'button', 'aria-label': 'Предыдущее', title: 'Предыдущее' }, '⏮');
  const play = h('button', { class: 'apl-btn apl-play', type: 'button', 'aria-label': 'Играть', title: 'Играть / пауза' }, '▶');
  const next = h('button', { class: 'apl-btn', type: 'button', 'aria-label': 'Следующее', title: 'Следующее' }, '⏭');
  const who = h('span', { class: 'apl-who ellipsis' });
  const time = h('span', { class: 'apl-time' }, '00:00');
  const vol = h('input', { class: 'apl-vol', type: 'range', min: 0, max: 1, step: 0.05, value: 1, 'aria-label': 'Громкость' });
  const mute = h('button', { class: 'apl-btn', type: 'button', 'aria-label': 'Звук', title: 'Звук' }, '🔊');
  const spd = h('button', { class: 'apl-spd', type: 'button', title: 'Скорость' });
  const close = h('button', { class: 'apl-btn', type: 'button', 'aria-label': 'Закрыть', title: 'Закрыть' }, '✕');
  const bar = h('div', { class: 'apl', hidden: true, role: 'region', 'aria-label': 'Плеер' }, prev, play, next, who, time, mute, vol, spd, close);
  PL.ui = { prev, play, next, who, time, vol, mute, spd };
  prev.onclick = () => { const m = curMedia(); if (m && m.currentTime > 3) m.currentTime = 0; else stepPlayer(-1); };
  next.onclick = () => stepPlayer(1);
  play.onclick = () => { const m = curMedia(); if (!m) return; if (m.paused) m.play().catch(() => {}); else m.pause(); };
  vol.oninput = () => { const m = curMedia(); if (m) { m.muted = false; m.volume = Number(vol.value); paintPlayer(); } };
  mute.onclick = () => { const m = curMedia(); if (m) { m.muted = !m.muted; paintPlayer(); } };
  spd.onclick = () => { const v = SPEEDS[(SPEEDS.indexOf(currentSpeed()) + 1) % SPEEDS.length]; setSpeed(v); const m = curMedia(); if (m) m.playbackRate = v; paintPlayer(); };
  close.onclick = () => { curMedia()?.pause(); PL.item = null; PL.queue = []; AUD.removeAttribute('src'); PL.src = ''; bar.hidden = true; paintPlayer(); };
  return bar;
}

/** The bar of the player for the conversation that is open (the same bar and the same sound for the whole console). */
function mediaBar(list, whoWhen) {
  PL.list = list;
  PL.whoWhen = whoWhen;
  PL.bar ||= buildPlayerBar();
  if (PL.item) queueNow();
  return PL.bar;
}

/** One message as a chat bubble: the owner of the chat on the right, everybody else on the left. */
function messageNode(m, ctx, prev) {
  const kindIcon = { image: '🖼', video: '🎬', audio: '🎵', voice: '🎤', file: '📎' }[m.kind] || '';
  const mine = ctx.imported ? m.import_author === ctx.import_me : (m.sender?.id != null && m.sender.id === ctx.me);
  const sameAuthor = prev && authorOf(prev) === authorOf(m) && dayOf(prev.created_at) === dayOf(m.created_at) && m.created_at - prev.created_at < 5 * 60_000;
  const nodes = [];
  if (!prev || dayOf(prev.created_at) !== dayOf(m.created_at)) nodes.push(h('div', { class: 'aday' }, h('span', null, DAY_FMT.format(new Date(m.created_at)).replace(/^./, (c) => c.toUpperCase()).replace(/ г\.$/, ''))));
  const showName = !sameAuthor; // always say who wrote it: somebody reading it has no "own" side
  const name = m.sender && !ctx.imported ? h('a', { href: '#', onclick: (e) => { e.preventDefault(); openUser(Number(m.sender.id)); } }, m.sender.name || uname(m.sender.id)) : h('b', null, authorOf(m));
  nodes.push(h('div', { class: `abub ${mine ? 'mine' : 'theirs'}${sameAuthor ? ' cont' : ''}${m.mark ? ' marked' : ''}`, dataset: { id: String(m.id), marked: m.mark ? '1' : '' } },
    m.mark ? h('div', { class: 'abub-mark' }, '\u2B50 ', m.mark.note || 'Помечено') : '',
    m.score != null ? h('div', { class: 'abub-score', title: 'насколько близко по смыслу' }, `${Math.round(m.score * 100)}%`) : '',
    showName ? h('div', { class: 'abub-who' }, name) : '',
    m.forward_from ? h('div', { class: 'abub-quote' }, `Переслано от ${m.forward_from}`) : '',
    m.reply_to ? h('div', { class: 'abub-quote' }, h('b', null, m.reply_to.sender_name || 'сообщение'), ' ', ...richText(m.reply_to.text)) : '',
    m.kind === 'call' ? h('div', { class: 'abub-text' }, `📞 Звонок: ${m.text.replace(':video', ' (видео)')}${m.duration ? `, ${m.duration} с` : ''}`) : '',
    m.file && m.kind === 'image' ? h('a', { href: `/api/admin/files/${m.file.id}`, target: '_blank', rel: 'noopener' }, sized(h('img', { class: `abub-img${isSticker(m.file) ? ' abub-sticker' : ''}`, src: `/api/admin/files/${m.file.id}`, alt: '', loading: 'lazy' }), m.file)) : '',
    m.file && (m.kind === 'voice' || m.kind === 'audio') ? voiceBubble(m) : '',
    m.file && m.kind === 'video' && isMotion(m.file) ? lazyVideo(sized(h('video', { class: 'abub-vid abub-motion', autoplay: !nearScreen, muted: true, loop: true, playsinline: true, src: `/api/admin/files/${m.file.id}` }), m.file)) : '',
    m.file && m.kind === 'video' && !isMotion(m.file) ? h('div', { class: 'abub-video' }, player(lazyVideo(sizedVideo(h('video', { class: 'abub-vid', controls: true, preload: 'metadata', playsinline: true, src: `/api/admin/files/${m.file.id}`, poster: m.file.thumb || undefined }), m.file))), h('a', { class: 'abub-dl', href: `/api/admin/files/${m.file.id}`, target: '_blank', rel: 'noopener' }, `${m.file.name} (${fmtBytes(m.file.size)})`)) : '',
    m.file && !['image', 'voice', 'audio', 'video'].includes(m.kind) ? h('div', { class: 'abub-text' }, kindIcon, ' ', h('a', { href: `/api/admin/files/${m.file.id}`, target: '_blank', rel: 'noopener', onclick: (e) => { if (viewable(m.file)) { e.preventDefault(); viewOffice(m.file); return; } if (isOffice(m.file)) { e.preventDefault(); openDocument({ url: `/api/admin/files/${m.file.id}`, name: m.file.name, mime: m.file.mime, id: m.file.id }, { toast: (x) => notify(x, 2500) }); return; } if (!canOpenNative()) return; e.preventDefault(); openNative({ url: `/api/admin/files/${m.file.id}`, name: m.file.name, mime: m.file.mime, id: m.file.id }).then((ok) => { if (!ok) window.open(`/api/admin/files/${m.file.id}`, '_blank', 'noopener'); }); } }, m.file.name), ` (${fmtBytes(m.file.size)}) `, h('a', { class: 'abub-dl', href: `/api/admin/files/${m.file.id}?download=1`, download: m.file.name, title: 'Скачать файл' }, '⬇ скачать')) : '',
    m.kind === 'location' ? locationLine(m.text) : '',
    m.kind === 'contact' ? contactCard(m) : '',
    m.text && m.kind !== 'call' && m.kind !== 'location' && !(m.kind === 'contact' && m.contact) ? h('div', { class: 'abub-text' }, ...richText(m.text, ctx.term)) : '',
    m.tg_deleted ? h('div', { class: 'abub-flag bad' }, '🗑 Удалено в Телеграме', m.tg_deleted_info?.at ? ` · ${fmtDT(m.tg_deleted_info.at)}` : '', ' · ',
      m.tg_deleted_info?.by ? h('span', null, 'удалил(а) ', userLink(m.tg_deleted_info.by.id))
        : m.tg_deleted_info?.maybe ? h('span', { title: 'Телеграм не различает, кто из двоих удалил сообщение собеседника' }, 'удалил(а) ', h('b', null, m.tg_deleted_info.maybe.author || 'автор'), ' (автор) или ', m.tg_deleted_info.maybe.owner ? userLink(m.tg_deleted_info.maybe.owner.id) : 'владелец Телеграма')
        : '') : '',
    m.edits?.length ? h('details', { class: 'abub-edits' }, h('summary', null, `Изменено ${m.edits.length} ${m.edits.length === 1 ? 'раз' : 'раза'}: показать историю`),
      m.edits.map((e) => h('div', null, fmtDT(e.ts), ': ', diff(e.old, e.new)))) : '',
    h('div', { class: 'abub-time', title: `${fmtDT(m.created_at)} · №${m.id}${m.sender?.phone ? ` · ${m.sender.phone}` : ''}` }, h('span', { class: 'abub-id' }, `№${m.id}`), ' · ', m.edited_at ? 'изм. ' : '', clock(m.created_at),
      ctx.goto && m.file ? h('button', { class: 'abub-goto', type: 'button', title: 'Перейти к сообщению в переписке', 'aria-label': 'Перейти к сообщению', dataset: { goto: String(m.id) } }, '↗ К сообщению') : '',
      h('button', { class: 'abub-more', type: 'button', title: 'Действия', 'aria-label': 'Действия с сообщением', 'aria-haspopup': 'menu' }, '⋯'))));
  return nodes;
}

/** A contact sent in a chat, with all that is known: the name and number that were sent, and the account of the person if they are a user here. */
function contactCard(m) {
  const k = m.contact;
  if (!k) return '';
  const u = k.user;
  const row = (label, ...val) => h('div', { class: 'acc-row' }, h('span', { class: 'muted' }, label), h('span', null, ...val));
  const phone = (p) => h('a', { href: `tel:${p.replace(/[^\d+]/g, '')}` }, p);
  return h('div', { class: 'abub-contact' },
    h('div', { class: 'acc-head' }, h('span', { class: 'acc-ico', 'aria-hidden': 'true' }, '👤'), h('b', null, k.name || 'Контакт')),
    k.phone ? row('Телефон, который отправили', phone(k.phone)) : '',
    u ? h('div', { class: 'acc-user' },
      h('div', { class: 'muted', style: { fontSize: '.8rem' } }, k.shared_by_self ? 'Это сам отправитель, его аккаунт:' : 'Пользователь Suhbat-dosh:'),
      row('Имя', h('a', { href: '#', onclick: (e) => { e.preventDefault(); openUser(Number(u.id)); } }, u.name || uname(u.id))),
      u.phone ? row('Телефон аккаунта', phone(u.phone)) : '',
      u.username ? row('Ник', '@' + u.username) : '',
      u.email ? row('Почта', h('a', { href: `mailto:${u.email}` }, u.email)) : '',
      row('Номер аккаунта', `№${u.id}`))
      : (k.user_id ? row('Аккаунт', `№${k.user_id} (удалён или недоступен)`) : h('div', { class: 'muted', style: { fontSize: '.8rem' } }, 'Обычный контакт из телефонной книги, не пользователь Suhbat-dosh')));
}

/** A place shared in a chat: a link to the map instead of the raw "geo:lat,lng". */
function locationLine(text) {
  const g = /^geo:(-?[\d.]+),(-?[\d.]+)/.exec(String(text || ''));
  if (!g) return h('div', { class: 'abub-text' }, text);
  const lat = Number(g[1]);
  const lng = Number(g[2]);
  const url = `https://yandex.ru/maps/?pt=${g[2]},${g[1]}&z=16&l=map`;
  if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) return h('div', { class: 'abub-text' }, text);
  // the map around the place with a pin, like in Telegram
  return h('div', { class: 'abub-geo' }, mapCard(lat, lng, { onOpen: () => window.open(url, '_blank', 'noopener') }),
    h('small', { class: 'muted' }, `${g[1]}, ${g[2]} · `, h('a', { href: url, target: '_blank', rel: 'noopener', title: 'Открыть в Яндекс Картах' }, 'Яндекс Карты')));
}

const CHAT_KINDS = [['', 'Всё'], ['marked', '⭐ Помеченные'], ['media', '🖼 Галерея'], ['edited', 'Изменённые'], ['deleted', '🗑 Удалённые'], ['photo', 'Фото'], ['video', 'Видео'], ['file', 'Файлы'], ['audio', 'Аудио'], ['voicemsg', 'Голосовые'], ['gif', 'GIF'], ['link', 'Ссылки'], ['location', 'Геопозиции'], ['call', 'Звонки']];

// While a picture, a sheet or a menu is open only it answers to the finger: the page behind does not scroll (like in Telegram)
let scrollLocks = 0;
function lockScroll(on) {
  scrollLocks = Math.max(0, scrollLocks + (on ? 1 : -1));
  document.documentElement.classList.toggle('adm-locked', scrollLocks > 0);
}
window.addEventListener('hashchange', () => { scrollLocks = 0; document.documentElement.classList.remove('adm-locked'); });

/** Pictures and videos at full size, like in Telegram: swipe sideways for the next, swipe down to close, double tap zooms a picture
 *  (a third tap puts it back); in a video a double tap at the side winds 10 s back or forward (every next tap adds 10 s more), in the middle it pauses. */
function openLightbox(imgs, start, onGoto) {
  let i = start;
  lockScroll(true);
  const turns = new Map(); // picture -> degrees; a turned picture stays turned while the window is open
  let z = 1; let px = 0; let py = 0;   // zoom and shift of the picture (two fingers zoom, one finger moves a zoomed picture, a double tap toggles)
  const pic = h('img', { class: 'alb-img', alt: '' });
  const vid = h('video', { class: 'alb-img alb-vid', controls: true, playsinline: true, preload: 'metadata', hidden: true });
  const cap = h('div', { class: 'alb-cap' });
  const hint = h('div', { class: 'alb-seek', hidden: true });
  const isVid = () => imgs[i]?.tagName === 'VIDEO';
  const paintTurn = () => {
    if (isVid()) { pic.style.transform = ''; return; }
    const deg = turns.get(i) || 0;
    const side = deg % 180 !== 0;
    pic.style.transform = deg || z !== 1 ? `translate(${px}px, ${py}px) scale(${z}) rotate(${deg}deg)` : '';
    // a picture lying on its side must still fit the screen
    pic.style.maxWidth = side ? '86vh' : '';
    pic.style.maxHeight = side ? '92vw' : '';
  };
  const turn = (d) => { if (isVid()) return; turns.set(i, (((turns.get(i) || 0) + d) % 360 + 360) % 360); paintTurn(); };
  const srcOf = (el) => el.currentSrc || el.src;
  const show = () => {
    z = 1; px = 0; py = 0;
    vid.pause();
    if (isVid()) {
      pic.hidden = true; vid.hidden = false;
      vid.src = srcOf(imgs[i]);
      vid.play().catch(() => { /* the browser wants a touch first: the controls are there */ });
    } else {
      vid.hidden = true; pic.hidden = false;
      vid.removeAttribute('src');
      pic.src = srcOf(imgs[i]);
    }
    cap.textContent = `${i + 1} / ${imgs.length}`;
    hint.hidden = true;
    paintTurn();
  };
  let closed = false;
  const close = () => { if (closed) return; closed = true; vid.pause(); vid.removeAttribute('src'); lockScroll(false); root.remove(); document.removeEventListener('keydown', key, true); };
  const go = (d) => { i = (i + d + imgs.length) % imgs.length; show(); };
  const key = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); close(); } else if (e.key === 'ArrowRight' && !(isVid() && e.target === vid)) go(1); else if (e.key === 'ArrowLeft' && !(isVid() && e.target === vid)) go(-1);
    else if (e.key === 'r' || e.key === 'R' || e.key === 'к' || e.key === 'К') turn(e.shiftKey ? -90 : 90);
  };
  const root = h('div', { class: 'alb', role: 'dialog', 'aria-modal': 'true', onclick: (e) => { if (e.target === root && e.pointerType !== 'touch') close(); } },
    h('button', { class: 'alb-btn alb-prev', type: 'button', 'aria-label': 'Назад', onclick: () => go(-1) }, '‹'),
    pic, vid, hint,
    h('button', { class: 'alb-btn alb-next', type: 'button', 'aria-label': 'Вперёд', onclick: () => go(1) }, '›'),
    h('button', { class: 'alb-btn alb-turn', type: 'button', 'aria-label': 'Повернуть на 90°', title: 'Повернуть на 90° (R)', onclick: () => turn(90) }, '⟳'),
    h('a', { class: 'alb-btn alb-open', href: '#', target: '_blank', rel: 'noopener', onclick: (e) => { e.currentTarget.href = srcOf(imgs[i]); } }, 'Открыть отдельно'),
    onGoto ? h('button', { class: 'alb-btn alb-goto', type: 'button', onclick: () => { const mid = Number(imgs[i].closest?.('.abub')?.dataset.id); if (mid) { close(); onGoto(mid); } } }, '↗ Перейти к сообщению') : null,
    h('button', { class: 'alb-btn alb-close', type: 'button', 'aria-label': 'Закрыть', onclick: close }, '✕'),
    cap);
  const say = (text) => { hint.textContent = text; hint.hidden = false; clearTimeout(say.t); say.t = setTimeout(() => { hint.hidden = true; }, 700); };

  // the fingers: two zoom (like in Telegram), one moves a zoomed picture or, when it is not zoomed, a swipe goes to the next or the previous one
  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  let pinch = null; let drag = null; let swipeFrom = null;
  let taps = { n: 0, t: 0, x: 0, y: 0, side: 0 }; let lastTouch = 0;
  const inControls = (y) => isVid() && y > innerHeight * 0.8;   // the bar of the video answers to the finger itself
  root.addEventListener('touchstart', (e) => {
    lastTouch = Date.now();
    pic.style.transition = 'none';
    if (e.touches.length === 2) { pinch = { d: dist(e.touches), z }; drag = null; swipeFrom = null; }
    else if (e.touches.length === 1) {
      const p = e.touches[0];
      if (z > 1) drag = { x: p.clientX - px, y: p.clientY - py };
      if (!inControls(p.clientY) && !e.target.closest?.('.alb-btn')) swipeFrom = { x: p.clientX, y: p.clientY, t: Date.now(), z };
    }
  }, { passive: true });
  root.addEventListener('touchmove', (e) => {
    if (e.touches.length === 2 && pinch && !isVid()) {
      e.preventDefault();
      z = Math.min(6, Math.max(1, pinch.z * (dist(e.touches) / pinch.d)));
      if (z === 1) { px = 0; py = 0; }
      paintTurn();
    } else if (e.touches.length === 1 && drag && z > 1) {
      e.preventDefault();
      px = e.touches[0].clientX - drag.x;
      py = e.touches[0].clientY - drag.y;
      paintTurn();
    }
  }, { passive: false });
  const tapped = (x, y) => {
    const now = Date.now();
    taps = (now - taps.t < 380 && Math.hypot(x - taps.x, y - taps.y) < 50) ? { ...taps, n: taps.n + 1, t: now } : { n: 1, t: now, x, y, side: 0 };
    if (isVid()) {
      const third = x < innerWidth / 3 ? -1 : x > (innerWidth * 2) / 3 ? 1 : 0;
      if (taps.n >= 2 && inControls(y)) return;
      if (taps.n === 2 && third === 0) { if (vid.paused) vid.play().catch(() => {}); else vid.pause(); return; }
      if (taps.n >= 2 && third !== 0) {
        if (taps.side && taps.side !== third) { taps.n = 2; }   // the other side: start again
        taps.side = third;
        const secs = 10 * (taps.n - 1);
        vid.currentTime = Math.max(0, Math.min(vid.duration || 1e9, vid.currentTime + third * 10));
        say(`${third < 0 ? '−' : '+'}${secs} с`);
      }
    } else if (taps.n === 2) {
      if (z > 1) { z = 1; px = 0; py = 0; } else { z = 2.5; px = -(z - 1) * (x - innerWidth / 2); py = -(z - 1) * (y - innerHeight / 2); }
      paintTurn();
    } else if (taps.n >= 3) { z = 1; px = 0; py = 0; paintTurn(); taps.n = 0; }
  };
  root.addEventListener('touchend', (e) => {
    pic.style.transition = '';
    if (e.touches.length < 2) pinch = null;
    if (e.touches.length === 0) {
      drag = null;
      const p = e.changedTouches[0];
      if (z < 1.05) { z = 1; px = 0; py = 0; paintTurn(); }
      let swiped = false;
      if (swipeFrom) {
        const dx = p.clientX - swipeFrom.x; const dy = p.clientY - swipeFrom.y; const ms = Date.now() - swipeFrom.t;
        if (swipeFrom.z === 1 && z === 1 && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.3 && ms < 900) { go(dx < 0 ? 1 : -1); swiped = true; }
        else if (swipeFrom.z === 1 && z === 1 && dy > 110 && dy > Math.abs(dx) * 1.5 && ms < 900) { close(); swiped = true; }
        else if (Math.abs(dx) < 14 && Math.abs(dy) < 14 && ms < 350 && !e.target.closest?.('.alb-btn') && !(e.target === vid && inControls(p.clientY))) tapped(p.clientX, p.clientY);
      }
      if (swiped) taps.n = 0;
      swipeFrom = null;
    }
  }, { passive: true });
  pic.addEventListener('dblclick', () => { if (Date.now() - lastTouch < 800) return; if (z > 1) { z = 1; px = 0; py = 0; } else z = 2.5; paintTurn(); });
  root.addEventListener('wheel', (e) => { if (isVid()) return; e.preventDefault(); z = Math.min(6, Math.max(1, z * (e.deltaY < 0 ? 1.15 : 1 / 1.15))); if (z === 1) { px = 0; py = 0; } paintTurn(); }, { passive: false });
  document.addEventListener('keydown', key, true);
  document.body.append(root);
  show();
}

/** What a conversation holds, the way Telegram lists it: the number of each kind; a tap opens that kind. */
const MEDIA_ROWS = [['photo', '🖼', 'фотографий'], ['video', '🎬', 'видео'], ['file', '📄', 'файлов'], ['audio', '🎧', 'аудиофайлов'], ['link', '🔗', 'ссылок'], ['voicemsg', '🎙', 'голосовых сообщений'], ['gif', '🎞', 'GIF']];
async function openMediaList(id, title, pick) {
  let s;
  try { s = await get(`/api/admin/chats/${id}/stats`); } catch (e) { notify(errMsg(e)); return; }
  const close = () => { box.remove(); document.removeEventListener('keydown', key, true); };
  const key = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  const box = h('div', { class: 'adlg', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Медиа и файлы', onclick: (e) => { if (e.target === box) close(); } },
    h('div', { class: 'adlg-card asum' },
      h('h2', null, `Медиа и файлы: ${title}`),
      h('div', { class: 'amedia' }, MEDIA_ROWS.map(([k, ico, word]) => h('button', { class: 'amedia-row', type: 'button', disabled: !s.media?.[k], onclick: () => { close(); pick(k); } },
        h('span', { class: 'amedia-ico', 'aria-hidden': 'true' }, ico), h('span', { class: 'amedia-n' }, `${s.media?.[k] || 0} ${word}`)))),
      h('div', { class: 'row', style: { justifyContent: 'flex-end', marginTop: '10px' } }, h('button', { class: 'btn', type: 'button', onclick: close }, 'Закрыть'))));
  document.addEventListener('keydown', key, true);
  document.body.append(box);
}

const SUMMARY_KINDS = { text: 'Текст', image: 'Фото', video: 'Видео', voice: 'Голосовые', audio: 'Аудио', file: 'Файлы', location: 'Геопозиции', call: 'Звонки', sticker: 'Стикеры', poll: 'Опросы' };

/** Who wrote how much and of what kind. A tap on a person leaves only their messages. */
async function openChatSummary(id, title, onAuthor) {
  let s;
  try { s = await get(`/api/admin/chats/${id}/stats`); } catch (e) { notify(errMsg(e)); return; }
  const close = () => { box.remove(); document.removeEventListener('keydown', key, true); };
  const key = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  const tile = (value, label) => h('div', { class: 'asum-tile' }, h('b', null, String(value)), h('small', null, label));
  const box = h('div', { class: 'adlg', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Сводка', onclick: (e) => { if (e.target === box) close(); } },
    h('div', { class: 'adlg-card asum' },
      h('h2', null, `Сводка: ${title}`),
      h('p', { class: 'muted' }, s.first_at ? `С ${fmtDT(s.first_at)} по ${fmtDT(s.last_at)}` : 'Сообщений нет'),
      h('div', { class: 'asum-tiles' }, tile(s.total, 'сообщений'), tile(s.edited, 'изменено'), tile(s.deleted, 'удалено'), tile(s.links, 'со ссылками'), tile(s.marked, 'помечено'), tile(fmtBytes(s.files_bytes), 'файлы')),
      h('h3', null, 'Кто сколько написал'),
      h('div', { class: 'tablewrap' }, h('table', { class: 't' },
        h('thead', null, h('tr', null, ['Автор', 'Сообщений', 'Первое', 'Последнее'].map((x) => h('th', null, x)))),
        h('tbody', null, s.by_author.map((a) => h('tr', { class: 'click', title: 'Показать только этого автора', onclick: () => { close(); onAuthor(a.name); } }, h('td', null, h('b', null, a.name)), h('td', null, String(a.n)), h('td', { class: 'ev-time' }, fmtShort(a.first_at)), h('td', { class: 'ev-time' }, fmtShort(a.last_at))))))),
      h('h3', null, 'Что отправляли'),
      h('div', { class: 'tablewrap' }, h('table', { class: 't' }, h('tbody', null, s.by_kind.map((k) => h('tr', null, h('td', null, SUMMARY_KINDS[k.kind] || k.kind), h('td', null, String(k.n))))))),
      h('div', { class: 'row', style: { justifyContent: 'flex-end', marginTop: '10px' } }, h('button', { class: 'btn', type: 'button', onclick: close }, 'Закрыть'))));
  document.addEventListener('keydown', key, true);
  document.body.append(box);
}

/** A deleted message that is still kept can be put back: a button for the lists of deleted ones. */
function restoreBtn(mid, trashed, done) {
  if (!trashed?.includes(Number(mid)) || !may('trash')) return null;
  return h('button', { class: 'btn small secondary', type: 'button', onclick: async (e) => {
    const btn = e.currentTarget;   // after an await the event no longer has its target
    if (!(await askConfirm('Вернуть это сообщение в чат? Его снова увидят участники.', 'Вернуть', false))) return;
    btn.disabled = true;
    try { await send('POST', `/api/admin/trash/${mid}/restore`); notify('Сообщение возвращено в чат'); done(); } catch (x) { notify(x.message === 'already_there' ? 'Оно уже на месте' : x.message === 'chat_gone' ? 'Чата больше нет' : errMsg(x)); btn.disabled = false; }
  } }, icon('reply', 14), 'Вернуть');
}
async function showChat(id, focus = null) {   // focus: a message to scroll to (a search result)
  showTab(state.tab === 'users' ? 'users' : 'chats', false);
  await loadDirectories(); // a conversation may be opened straight from a link: names come from here
  const f = { q: '', kind: '', author: '', since: '', until: '', meaning: false };
  let jumpMode = !!focus;   // a part of the conversation around a message, or search results: the live feed is off
  const qs = (extra = {}) => new URLSearchParams(Object.entries({ ...f, ...extra }).filter(([k, v]) => k !== 'meaning' && k !== 'q' && v !== '' && v !== undefined && v !== null)).toString();   // the words never narrow the conversation: they are looked for in it
  const first = await Promise.all([get(`/api/admin/chats/${id}`), get(`/api/admin/chats/${id}/messages?${focus ? `around=${focus}` : 'limit=100'}`)]);
  const info = first[0];
  const c0 = info.chat;
  let hist = first[1];
  const list = h('div', { class: 'aconv' });
  let all = [...hist.messages];
  let more = hist.has_more;
  const ctx = {
    imported: info.chat.imported === 'tgbridge', import_me: info.chat.import_me, me: info.chat.owner_id || info.members[0]?.id,
    group: info.chat.type !== 'direct' && info.members.length > 2,
  };
  const draw = () => {
    keepVideos();   // a video that plays must not be taken out of the page with the rest
    nearScreen?.disconnect();   // the ones of the page that is replaced are no longer watched
    clear(list);
    const gallery = ['media', 'photo', 'video', 'gif'].includes(f.kind);
    list.classList.toggle('agal', gallery);
    const gone = f.kind === 'deleted' ? (hist.deleted || []) : [];   // the ones deleted here have left the table: their copy is in the journal
    if (!all.length && !gone.length) list.append(h('p', { class: 'muted' }, f.kind === 'marked' ? 'Помеченных сообщений нет. Откройте меню ⋯ у сообщения и выберите «Пометить».' : 'Ничего не найдено'));
    if (gallery) {
      list.append(...all.filter((m) => m.file).map((m) => h('div', { class: 'agal-item abub', dataset: { id: String(m.id) } },
        m.kind === 'image' || /\.gif$/i.test(m.file.name || '') ? h('img', { class: 'abub-img', src: `/api/admin/files/${m.file.id}`, alt: m.file.name, loading: 'lazy' }) : player(lazyVideo(h('video', { class: 'abub-vid', controls: true, preload: 'metadata', playsinline: true, src: `/api/admin/files/${m.file.id}` }))),
        h('div', { class: 'abub-time' }, `${authorOf(m)} · ${fmtShort(m.created_at)}`, h('button', { class: 'abub-goto', type: 'button', title: 'Перейти к сообщению в переписке', 'aria-label': 'Перейти к сообщению', dataset: { goto: String(m.id) } }, '↗'), h('button', { class: 'abub-more', type: 'button', 'aria-label': 'Действия с сообщением' }, '⋯')))));
      return;
    }
    ctx.term = f.meaning ? '' : f.q;
    ctx.goto = active();   // a filtered list (files, voice messages...): each file has its way back to the place in the conversation
    all.forEach((m, i) => list.append(...messageNode(m, ctx, all[i - 1])));
    if (gone.length) {
      list.append(h('div', { class: 'aday' }, `Удалено здесь (${gone.length})`));
      for (const e of gone) list.append(h('div', { class: 'abub abub-del' },
        h('div', { class: 'abub-who' }, '🗑 ', e.details?.author ? userLink(e.details.author) : 'Автор неизвестен', e.actor ? h('span', { class: 'muted' }, ' · удалил(а) ', userLink(e.actor.id)) : ''),
        h('div', { class: 'abub-text' }, e.details?.text || (e.details?.file ? `[файл ${e.details.file.name}]` : '')),
        h('div', { class: 'abub-time' }, `отправлено ${fmtDT(e.details?.sent_at)} · удалено ${fmtDT(e.ts)}`, ' ', restoreBtn(e.target_id, hist.trash, () => showChat(id)))));
    }
    paintPlayer();
  };
  // the gallery (photos, videos, GIF): two fingers spread - bigger pictures, two fingers together - smaller and more of them, like in Telegram
  {
    let cols = 3;
    try { cols = Math.min(6, Math.max(1, Number(localStorage.getItem('suhbat.agal.cols')) || 3)); } catch { /* the storage is closed */ }
    const setCols = (n) => { cols = Math.min(6, Math.max(1, n)); list.style.setProperty('--cols', String(cols)); list.dataset.cols = String(cols); try { localStorage.setItem('suhbat.agal.cols', String(cols)); } catch { /* closed */ } };
    setCols(cols);
    const gap = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    let g0 = 0;
    list.addEventListener('touchstart', (e) => { if (list.classList.contains('agal') && e.touches.length === 2) g0 = gap(e.touches); }, { passive: true });
    list.addEventListener('touchmove', (e) => {
      if (!g0 || e.touches.length !== 2 || !list.classList.contains('agal')) return;
      e.preventDefault();
      const r = gap(e.touches) / g0;
      if (r > 1.3) { setCols(cols - 1); g0 = gap(e.touches); } else if (r < 0.77) { setCols(cols + 1); g0 = gap(e.touches); }
    }, { passive: false });
    list.addEventListener('touchend', (e) => { if (e.touches.length < 2) g0 = 0; }, { passive: true });
  }
  const heading = h('h2');
  const paintHeading = () => { heading.textContent = `Переписка (${hist.total ?? all.length}${(f.meaning && f.q) || f.kind || f.author || f.since || f.until ? ', по фильтру' : ''})`; };
  const moreBtn = h('button', { class: 'btn secondary', type: 'button', hidden: !more }, 'Загрузить более ранние');
  // like a messenger: the conversation opens on its newest message; going back keeps the message being read where it is
  let stick = true;
  let scCache = null;
  const scroller = () => {
    if (scCache && Date.now() - scCache.at < 1000 && scCache.el.isConnected) return scCache.el;   // asked on every scroll event: not worked out each time
    let found = document.scrollingElement;
    for (let p = list.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {   // the body's own overflow belongs to the viewport
      const o = getComputedStyle(p).overflowY;
      if ((o === 'auto' || o === 'scroll') && p.scrollHeight > p.clientHeight) { found = p; break; }
    }
    scCache = { el: found, at: Date.now() };
    return found;
  };
  const toEnd = () => { list.lastElementChild?.scrollIntoView({ block: 'end' }); };
  // the place being read: the first message on screen and how far from the top of the screen it is
  let anchor = null;
  const bubbleOf = (mid) => list.querySelector(`.abub[data-id="${mid}"]`);
  const takeAnchor = () => {
    // the first message that is on screen: a search among thousands, not a measuring of each
    const els = list.querySelectorAll('.abub');
    let lo = 0;
    let hi = els.length - 1;
    let at = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (els[mid].getBoundingClientRect().bottom > 60) { at = mid; hi = mid - 1; } else lo = mid + 1;
    }
    return at < 0 ? null : { id: els[at].dataset.id, top: els[at].getBoundingClientRect().top };
  };
  const holdAnchor = () => {
    if (!anchor) return;
    const el = bubbleOf(anchor.id);
    if (!el) return;
    const d = el.getBoundingClientRect().top - anchor.top;
    if (Math.abs(d) > 1) scroller().scrollTop += d;
  };
  let loading = false;
  const loadEarlier = async () => {
    if (loading || !more || !all.length) return;
    loading = true;
    try {
      const r = await get(`/api/admin/chats/${id}/messages?${qs({ limit: 100, before: all[0]?.id })}`);
      stick = false;
      anchor = takeAnchor();
      const lead = all.length ? bubbleOf(all[0].id) : null;
      if (list.classList.contains('agal') || !r.messages.length || !lead) { all.unshift(...r.messages); draw(); } else {
        // the older part goes in front of what is already there: nothing that is on the page is built again (pictures do not reload, nothing flickers)
        const head = lead.previousElementSibling?.classList.contains('aday') ? lead.previousElementSibling : null;
        const nodes = [];
        r.messages.forEach((m, i) => nodes.push(...messageNode(m, ctx, r.messages[i - 1])));
        // the message that was the first one has a neighbour before it now: its day heading and its "same author" look may change, so it is made again
        nodes.push(...messageNode(all[0], ctx, r.messages.at(-1)));
        const frag = document.createDocumentFragment();
        frag.append(...nodes);
        list.insertBefore(frag, head || lead);
        head?.remove();
        lead.remove();
        all.unshift(...r.messages);
        paintPlayer();
      }
      more = r.has_more; moreBtn.hidden = !more;
      holdAnchor();
      // the pictures above arrive later and push everything down: keep the same message in place until the user moves on
    } finally { loading = false; }
  };
  moreBtn.onclick = loadEarlier;
  list.addEventListener('load', () => { if (stick && Date.now() - lastScrollAt > 800) toEnd(); else if (!stick) holdAnchor(); }, true);   // pictures change the height as they arrive
  // whatever else changes the height (a video that learns its shape, a font, a preview): the end stays the end, the place being read stays where it is
  if (typeof ResizeObserver === 'function') {
    let lastH = 0;
    const grew = new ResizeObserver(() => {
      if (!list.isConnected) { grew.disconnect(); return; }
      const hNow = list.offsetHeight;
      if (hNow === lastH) return;
      lastH = hNow;
      if (stick && Date.now() - lastScrollAt > 800) toEnd(); else if (!stick) holdAnchor();
    });
    grew.observe(list);
  }
  let ready = false;   // the page settles on the newest message first; its own scrolling must not count as the user's
  setTimeout(() => { ready = true; }, 900);
  let lastScrollAt = 0;
  for (const ev of ['touchstart', 'touchmove', 'wheel', 'keydown']) window.addEventListener(ev, () => { lastScrollAt = Date.now(); }, { passive: true });
  const onScroll = () => {
    if (!list.isConnected) { window.removeEventListener('scroll', onScroll); return; }
    lastScrollAt = Date.now();
    if (!ready) return;
    const sc = scroller();
    if (sc.scrollHeight - sc.scrollTop - sc.clientHeight > 160) stick = false;   // scrolled away from the end by any means (wheel, bar, touch, keys)
    if (!stick && Date.now() - lastScrollAt < 800) anchor = takeAnchor();   // the reader moved: this is the place to keep
    else if (anchor) { const el = bubbleOf(anchor.id); if (el) anchor.top = el.getBoundingClientRect().top; }
    // reached the beginning of what is loaded: bring the earlier part in, without a button press
    if (more && !loading && moreBtn.getBoundingClientRect().bottom > -200 && moreBtn.getBoundingClientRect().top < innerHeight) loadEarlier();
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  const dayWord = (ts) => {
    const d = new Date(ts);
    const t0 = new Date(); t0.setHours(0, 0, 0, 0);
    const n = Math.round((t0 - new Date(d).setHours(0, 0, 0, 0)) / 86400000);
    return n === 0 ? 'сегодня' : n === 1 ? 'вчера' : fmtShort(ts).split(',')[0];
  };
  const playerBar = mediaBar(list, (m) => {
    const msg = all.find((x) => x.id === Number(m.closest('.abub')?.dataset.id));
    return msg ? `${authorOf(msg)} ${dayWord(msg.created_at)} в ${clock(msg.created_at)}` : '';
  });
  // a picture opens large, with the arrows, instead of a new tab
  list.addEventListener('click', (e) => {
    const big = e.target.closest?.('.abub-expand');
    const img = big ? big.parentElement.querySelector('video') : e.target.closest?.('img.abub-img');
    if (!img) return;
    e.preventDefault();
    const imgs = [...list.querySelectorAll('img.abub-img, video.abub-vid:not(.abub-motion)')];
    openLightbox(imgs, imgs.indexOf(img), gotoMessage);
  });
  // "Go to the message" (like in Telegram): from a picture, a video or a file of a filtered list back to its place in the conversation
  const gotoMessage = (mid) => {
    const el = !active() ? bubbleOf(mid) : null;
    if (el) {
      stick = false; anchor = null;
      el.scrollIntoView({ block: 'center' });
      el.classList.remove('abub-hl'); void el.offsetWidth; el.classList.add('abub-hl');
      setTimeout(() => el.classList.remove('abub-hl'), 2600);
    } else go(`#/chat/${id}/${mid}`);
  };
  list.addEventListener('click', (e) => {
    const b = e.target.closest?.('button.abub-goto');
    if (b) { e.stopPropagation(); gotoMessage(Number(b.dataset.goto)); }
  });

  // search and filters
  const active = () => !!((f.meaning && f.q) || f.kind || f.author || f.since || f.until);
  const meaningBtn = h('button', { class: 'chip', type: 'button', 'aria-pressed': 'false', title: 'Искать по смыслу, а не по словам: «деньги» найдёт и «перевод на карту»', onclick: () => { f.meaning = !f.meaning; paintTools(); if (f.q) reload(); } }, '✨ По смыслу');
  const reload = async () => {
    if (f.meaning && f.q.length >= 3) {
      // by meaning: the closest messages first, whatever words they use
      try {
        const r = await get(`/api/admin/search?mode=meaning&q=${encodeURIComponent(f.q)}&chat_id=${id}`);
        all = r.results.map((x) => ({ ...x, score: x.score }));
        hist = { ...hist, total: all.length };
        more = false; moreBtn.hidden = true; jumpMode = true;
        paintHeading(); paintTools(); draw(); stick = false;
        list.closest('.panel')?.scrollIntoView({ block: 'start' });
      } catch (e) {
        notify(e.status === 503 || /503|semantic_unavailable/.test(String(e.message)) ? 'Поиск по смыслу сейчас недоступен: служба не запущена. Работает поиск по словам.' : errMsg(e));
        f.meaning = false; paintTools();
      }
      return;
    }
    jumpMode = false;
    hist = await get(`/api/admin/chats/${id}/messages?${qs({ limit: 100 })}`);
    all = [...hist.messages];
    more = hist.has_more; moreBtn.hidden = !more;
    if (!keepFind) { find.ids = []; find.i = -1; find.total = 0; find.done = false; }
    paintHeading(); paintTools(); draw(); stick = true; toEnd();
    if (f.q && !keepFind) findWord();
  };
  let keepFind = false;   // back to the end of the conversation: the places found stay, only the view moves
  // a word is looked for IN the conversation, like in Telegram: all the messages stay, the word is marked, the arrows go from one place to the next
  const find = { ids: [], i: -1, total: 0, done: false, short: false };
  let findSeq = 0;
  const showHit = async (i) => {
    find.i = i; paintTools();
    const mid = find.ids[i];
    let el = bubbleOf(mid);
    if (!el) {
      // that place is not among the messages on the page: the part of the conversation around it is brought in
      const r = await get(`/api/admin/chats/${id}/messages?${qs({ around: mid })}`);
      if (find.ids[find.i] !== mid) return;   // the reader has already gone on
      all = r.messages; more = r.has_more; moreBtn.hidden = !more; jumpMode = true;
      draw(); el = bubbleOf(mid);
    }
    stick = false; anchor = null;
    if (el) {
      el.scrollIntoView({ block: 'center' });
      el.classList.remove('abub-hl'); void el.offsetWidth; el.classList.add('abub-hl');
      setTimeout(() => el.classList.remove('abub-hl'), 2600);
    }
  };
  const findWord = async () => {
    const seq = ++findSeq;
    const text = f.q;
    if (f.meaning) return;
    find.done = false;
    find.short = !!text && [...text].length < 3;   // the index looks for three letters and more
    if (!text || find.short) { find.ids = []; find.i = -1; find.total = 0; paintTools(); anchor = takeAnchor(); draw(); holdAnchor(); return; }
    const p = new URLSearchParams(qs());
    p.set('q', text);
    let r;
    try { r = await get(`/api/admin/chats/${id}/hits?${p}`); } catch (e) { if (seq === findSeq) notify(errMsg(e)); return; }
    if (seq !== findSeq) return;   // typed on: only the last word counts
    find.ids = r.ids; find.total = r.total; find.i = -1; find.done = true;
    anchor = takeAnchor(); draw(); holdAnchor();   // the word gets its colour; the place being read stays
    paintTools();
    if (r.ids.length) await showHit(0);
  };
  const stepHit = (d) => {
    const i = find.i + d;
    if (i >= 0 && i < find.ids.length) showHit(i);
  };
  let timer = null;
  const later = () => { clearTimeout(timer); timer = setTimeout(f.meaning ? reload : findWord, 350); };
  const search = h('input', { class: 'as-input', type: 'search', placeholder: 'Поиск по чату', 'aria-label': 'Поиск по тексту в переписке', autocomplete: 'off',
    oninput: (e) => { f.q = e.target.value.trim(); paintTools(); later(); },
    onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); if (find.ids.length) stepHit(e.shiftKey ? -1 : 1); else { clearTimeout(timer); later(); } } else if (e.key === 'Escape') e.target.blur(); } });
  const hitCount = h('span', { class: 'achat-count', 'aria-live': 'polite' });
  const hitUp = h('button', { class: 'achat-step', type: 'button', title: 'Раньше (Enter)', 'aria-label': 'Предыдущее совпадение, раньше', onclick: () => stepHit(1) }, '▲');
  const hitDown = h('button', { class: 'achat-step', type: 'button', title: 'Позже (Shift+Enter)', 'aria-label': 'Следующее совпадение, позже', onclick: () => stepHit(-1) }, '▼');
  const chips = CHAT_KINDS.map(([v, l]) => h('button', { class: 'chip', type: 'button', 'aria-pressed': String(v === ''), onclick: () => { f.kind = v; reload(); } }, l));
  const authorSel = h('select', { class: 'as-select', 'aria-label': 'Автор', onchange: (e) => { f.author = e.target.value; reload(); } },
    h('option', { value: '' }, 'Все авторы'), (hist.authors || []).map((a) => h('option', { value: a }, a)));
  const day = (v, end) => (v ? new Date(`${v}T${end ? '23:59:59.999' : '00:00:00'}`).getTime() : '');
  const since = h('input', { class: 'as-date', type: 'date', 'aria-label': 'С даты', onchange: (e) => { f.since = String(day(e.target.value, false)); reload(); } });
  const until = h('input', { class: 'as-date', type: 'date', 'aria-label': 'По дату', onchange: (e) => { f.until = String(day(e.target.value, true)); reload(); } });
  const goTo = async (query) => {
    try { go(`#/chat/${id}/${(await get(`/api/admin/chats/${id}/find?${query}`)).id}`); } catch { notify('Такого сообщения в этом чате нет'); }
  };
  const toDate = h('input', { class: 'as-date', type: 'date', 'aria-label': 'Перейти к дате', title: 'Перейти к дате', onchange: (e) => { if (e.target.value) goTo(`at=${new Date(`${e.target.value}T00:00:00`).getTime()}`); } });
  const toNumber = h('input', { class: 'as-date as-num', type: 'number', min: 1, placeholder: '№ сообщения', 'aria-label': 'Перейти к сообщению по номеру', onkeydown: (e) => { if (e.key === 'Enter' && e.target.value) goTo(`id=${Number(e.target.value)}`); } });
  const clearBtn = h('button', { class: 'chip reset', type: 'button', hidden: true, onclick: () => {
    Object.assign(f, { q: '', kind: '', author: '', since: '', until: '', meaning: false });
    search.value = ''; authorSel.value = ''; since.value = ''; until.value = '';
    reload();
  } }, '✕ Сбросить');
  function paintTools() {
    chips.forEach((b, i) => b.setAttribute('aria-pressed', String(CHAT_KINDS[i][0] === f.kind)));
    meaningBtn.setAttribute('aria-pressed', String(f.meaning));
    clearBtn.hidden = !(active() || f.q);
    filters.classList.toggle('on', !!(f.kind || f.author || f.since || f.until || f.meaning));   // a dot on the button: a filter is on
    const word = !!f.q && !f.meaning;
    hitCount.hidden = !word;
    hitCount.textContent = !word ? '' : find.short ? 'от 3 букв' : find.ids.length ? `${find.i + 1} из ${find.total}` : find.done ? 'Нет' : '…';
    hitUp.hidden = hitDown.hidden = !word || !find.ids.length;
    hitUp.disabled = find.i >= find.ids.length - 1;
    hitDown.disabled = find.i <= 0;
  }
  const exportLink = (format, label) => h('a', { class: 'amenu-item', href: '#', onclick: (e) => { e.currentTarget.href = `/api/admin/chats/${id}/export?${qs({ format })}`; e.currentTarget.closest('details').open = false; } }, label);
  const exportMenu = h('details', { class: 'amenu' }, h('summary', { class: 'chip tbtn', title: 'Скачать переписку (с учётом фильтров)', 'aria-label': 'Скачать переписку' }, icon('download', 20), h('span', { class: 'tbtn-t' }, 'Скачать')),
    h('div', { class: 'amenu-list' }, exportLink('txt', 'Текст (.txt)'), exportLink('html', 'Страница (.html)'),
      h('a', { class: 'amenu-item', href: '#', onclick: (e) => { e.preventDefault(); e.currentTarget.closest('details').open = false; openExportDialog({ scope: 'chat', id, title: c0.title || state.chats.get(id)?.title || `Чат #${id}` }); } }, 'Архив с файлами, ссылка…')));
  document.addEventListener('click', (e) => { if (!exportMenu.contains(e.target)) exportMenu.open = false; });
  // the filters open as a sheet over the conversation (made at the page itself, not inside the bar: nothing of the bar may cut or move it)
  const chipOf = (v) => chips[CHAT_KINDS.findIndex(([k]) => k === v)];
  const sec = (title, ...kids) => h('section', { class: 'afs' }, h('h4', { class: 'afs-t' }, title), ...kids);
  const toStart = h('button', { class: 'chip', type: 'button', onclick: () => { filters.open = false; goTo('at=1'); } }, '⇤ К началу переписки');
  const toEndBtn = h('button', { class: 'chip', type: 'button', onclick: () => { filters.open = false; stick = true; reload(); } }, '⇥ К последнему');
  const filters = h('details', { class: 'afilters' }, h('summary', { class: 'chip tbtn', title: 'Фильтры', 'aria-label': 'Фильтры' }, icon('filter', 20), h('span', { class: 'tbtn-t' }, 'Фильтры')));
  const sheet = h('div', { class: 'afsheet' },
    h('div', { class: 'afilters-back', onclick: () => { filters.open = false; } }),
    h('div', { class: 'afilters-body', role: 'dialog', 'aria-label': 'Фильтры' },
      h('div', { class: 'afilters-head' }, h('b', null, 'Фильтры'), clearBtn, h('button', { class: 'btn', type: 'button', onclick: () => { filters.open = false; } }, 'Готово')),
      sec('Что показать', h('div', { class: 'chips', role: 'group', 'aria-label': 'Тип сообщений' }, ['', 'marked', 'edited', 'deleted'].map(chipOf))),
      sec('Медиа', h('div', { class: 'chips' }, ['media', 'photo', 'video', 'gif'].map(chipOf))),
      sec('Файлы и звук', h('div', { class: 'chips' }, ['file', 'audio', 'voicemsg'].map(chipOf))),
      sec('Прочее', h('div', { class: 'chips' }, ['link', 'location', 'call'].map(chipOf), meaningBtn)),
      sec('Автор и период', h('div', { class: 'at-row' }, authorSel), h('div', { class: 'at-row' }, h('span', { class: 'at-lab' }, 'с'), since, h('span', { class: 'at-lab' }, 'по'), until)),
      sec('Перейти', h('div', { class: 'chips' }, toStart, toEndBtn), h('div', { class: 'at-row' }, h('span', { class: 'at-lab' }, 'к дате'), toDate, toNumber))));
  // the search and the filters stay in sight while the conversation is read (they are part of the bar that does not scroll away)
  const findRow = h('div', { class: 'achat-find', hidden: true },
    h('span', { class: 'as-ico', 'aria-hidden': 'true' }, '⌕'), search, hitCount, hitUp, hitDown,
    h('button', { class: 'achat-find-x', type: 'button', 'aria-label': 'Закрыть поиск', title: 'Закрыть поиск', onclick: () => { search.value = ''; f.q = ''; findWord(); findRow.hidden = true; findBtn.setAttribute('aria-pressed', 'false'); } }, '✕'));
  const findBtn = h('button', { class: 'chip tbtn', type: 'button', title: 'Поиск по чату', 'aria-label': 'Поиск по чату', 'aria-pressed': 'false', onclick: () => {
    findRow.hidden = !findRow.hidden;
    findBtn.setAttribute('aria-pressed', String(!findRow.hidden));
    if (!findRow.hidden) search.focus();
  } }, icon('search', 20), h('span', { class: 'tbtn-t' }, 'Поиск'));
  // a sheet over the conversation: the conversation behind it does not move and does not answer to taps
  let sheetOn = false;
  filters.addEventListener('toggle', () => {
    if (filters.open === sheetOn) return;
    sheetOn = filters.open;
    if (sheetOn) document.body.append(sheet); else sheet.remove();
    lockScroll(sheetOn);
  });
  window.addEventListener('hashchange', () => { sheet.remove(); sheetOn = false; filters.open = false; }, { once: true });
  paintTools();

  // a message: its menu, on the three dots or the right mouse button; nothing lies over the text
  let popup = null;
  const closePopup = () => { if (popup) lockScroll(false); popup?.remove(); popup = null; document.removeEventListener('keydown', popupKey, true); };
  const popupKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); closePopup(); } };
  const copy = async (text, done) => { try { await navigator.clipboard.writeText(text); notify(done, 2000); } catch { notify('Не удалось скопировать'); } };
  const openMessageMenu = (bub, x, y) => {
    closePopup();
    const mid = Number(bub.dataset.id);
    const msg = all.find((m) => m.id === mid);
    const item = (label, fn) => h('button', { class: 'amenu-item', type: 'button', role: 'menuitem', onclick: () => { closePopup(); fn(); } }, label);
    const text = () => msg?.text || [...bub.querySelectorAll('.abub-text')].map((n) => n.textContent).join('\n');
    const setMark = async (note) => {
      try {
        await send('POST', `/api/admin/messages/${mid}/mark`, { note });
        msg.mark = { note };
        paintMessage(msg);
      } catch (e) { notify(errMsg(e)); }
    };
    popup = h('div', { class: 'amenu-list abub-menu', role: 'menu' },
      !msg?.mark ? item('⭐ Пометить', () => setMark('')) : null,
      item(msg?.mark ? '📝 Изменить заметку' : '📝 Пометить с заметкой', async () => {
        const note = await askText('Заметка к сообщению', 'Например: проверить ссылку', 'Сохранить', msg?.mark?.note || '');
        if (note !== null && note !== undefined) setMark(note);
      }),
      msg?.mark ? item('Снять пометку', async () => {
        try { await send('DELETE', `/api/admin/messages/${mid}/mark`); msg.mark = null; paintMessage(msg); } catch (e) { notify(errMsg(e)); }
      }) : null,
      active() || jumpMode ? item('↗ Показать в переписке', () => { go(`#/chat/${id}/${mid}`); }) : null,
      msg?.file ? item('⬇ Скачать как есть', () => saveAsIs(msg.file).catch((e) => notify(errMsg(e)))) : null,
      !may('chats_export') ? null : item('↗ Поделиться ссылкой', () => openShareSheet({ mid, title: `Сообщение №${mid}`, kind: msg?.file ? (msg.kind === 'file' ? 'file' : msg.kind) : 'text', file: msg?.file || null, text: text() })),
      item('Копировать текст', () => copy(text(), 'Текст скопирован')),
      item('Копировать номер', () => copy(`№${mid}`, 'Номер скопирован')),
      item('🔗 Копировать ссылку для админов', () => copy(`${location.origin}${location.pathname}#/chat/${id}/${mid}`, 'Ссылка скопирована')));
    document.body.append(popup);
    lockScroll(true);
    const r = popup.getBoundingClientRect();
    popup.style.left = `${Math.max(8, Math.min(x, innerWidth - r.width - 8))}px`;
    popup.style.top = `${Math.max(8, Math.min(y, innerHeight - r.height - 8))}px`;
    document.addEventListener('keydown', popupKey, true);
    setTimeout(() => document.addEventListener('click', closePopup, { once: true }));
  };
  const paintMessage = (msg) => {
    const i = all.indexOf(msg);
    const old = bubbleOf(msg.id);
    if (f.kind === 'marked' && !msg.mark) { all.splice(i, 1); draw(); return; }
    if (old) old.replaceWith(messageNode(msg, ctx, { ...all[i - 1], created_at: all[i - 1]?.created_at ?? 0 }).at(-1));
  };
  list.addEventListener('click', (e) => {
    const btn = e.target.closest?.('button.abub-more');
    if (!btn) return;
    e.stopPropagation();
    const r = btn.getBoundingClientRect();
    openMessageMenu(btn.closest('.abub'), r.right - 230, r.bottom + 4);
  });
  list.addEventListener('contextmenu', (e) => {
    const bub = e.target.closest?.('.abub');
    if (!bub || e.target.closest('a, video, audio')) return;
    e.preventDefault();
    openMessageMenu(bub, e.clientX, e.clientY);
  });
  const jump = h('button', { class: 'ajump', type: 'button', hidden: true, 'aria-label': 'К последним сообщениям', title: 'К последним сообщениям', onclick: () => { if (jumpMode) { if (focus) go(`#/chat/${id}`); else { keepFind = true; reload().finally(() => { keepFind = false; }); } } else { stick = true; toEnd(); } } }, '↓');
  document.body.append(jump);
  const showJump = () => {
    if (!list.isConnected) { jump.remove(); return; }
    const sc = scroller();
    jump.hidden = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 500;
  };
  window.addEventListener('scroll', function jumpScroll() { if (!list.isConnected) { window.removeEventListener('scroll', jumpScroll); jump.remove(); return; } showJump(); }, { passive: true });

  // live: new messages appear by themselves (when no filter is on); the view stays on the end if it was there
  const live = setInterval(async () => {
    if (!list.isConnected) { clearInterval(live); return; }
    if (document.visibilityState !== 'visible' || jumpMode || (f.meaning && f.q) || f.kind || f.author || f.since || f.until) return;
    if (Date.now() - lastScrollAt < 1500) return;   // the reader is moving the page: nothing may change under the finger
    try {
      const last = all.reduce((mx, m) => (typeof m.id === 'number' && m.id > mx ? m.id : mx), 0);   // the highest number: by time the last one may have a lower number
      const r = await get(`/api/admin/chats/${id}/messages?after=${last}&limit=100`);
      const fresh = r.messages.filter((m) => !all.some((x) => x.id === m.id));
      if (!fresh.length) return;
      const sc = scroller();
      const atEnd = stick || sc.scrollHeight - sc.scrollTop - sc.clientHeight < 240;
      if (fresh.some((m) => m.created_at < (all.at(-1)?.created_at ?? 0))) {
        // history that is copied later arrives with older times: each takes its place by the time, like in Telegram.
        // One by one into the page, never a redraw of everything: the place being read does not jump
        anchor = takeAnchor();
        for (const m of fresh.sort((x, y) => (x.created_at - y.created_at) || (x.id - y.id))) {
          let i = all.findIndex((x) => x.created_at > m.created_at || (x.created_at === m.created_at && x.id > m.id));
          if (i < 0) i = all.length;
          const next = all[i];
          const ref = next ? bubbleOf(next.id) : null;
          const nodes = messageNode(m, ctx, all[i - 1]);
          if (ref) {
            const lead = ref.previousElementSibling?.classList.contains('aday') ? ref.previousElementSibling : ref;   // a day heading belongs to the message after it
            // the message after it may have had a day heading only because of the one before: it keeps its own when the day differs
            for (const n of nodes) list.insertBefore(n, lead);
            if (lead !== ref && dayOf(m.created_at) === dayOf(next.created_at)) lead.remove();
          } else list.append(...nodes);
          all.splice(i, 0, m);
        }
        paintPlayer();
        holdAnchor();
      } else { for (const m of fresh) { list.append(...messageNode(m, ctx, all.at(-1))); all.push(m); } paintPlayer(); }
      r.messages = fresh;
      hist.total = (hist.total ?? 0) + r.messages.length;
      paintHeading();
      if (atEnd) toEnd();
    } catch { /* the next tick retries */ }
  }, 3000);

  const c = info.chat;
  const chatName = c.title || state.chats.get(id)?.title || `Чат #${id}`;
  // who is being read stays on top while reading: which side is whose in a personal chat, the name and the people in a group
  const person = (uid, name) => (uid ? h('a', { href: '#', onclick: (e) => { e.preventDefault(); openUser(Number(uid)); } }, name || uname(uid)) : h('b', null, name));
  // how to reach a person: the phone number if there is one, else the @nickname (in Telegram or here)
  const reach = (p) => {
    const t = p?.phone ? (/^\+?\d/.test(p.phone) ? p.phone : '') : '';
    const text = t || (p?.username ? `@${String(p.username).replace(/^@/, '')}` : '');
    return text ? h('small', { class: 'acw-contact', title: 'Телефон или ник' }, text) : null;
  };
  const withReach = (who, p) => h('span', { class: 'acw-who' }, who, reach(p));
  const directSides = () => {
    if (ctx.imported) return { right: withReach(person(null, c.import_me || 'Владелец'), info.chat.owner_contact), left: withReach(person(null, c.title || 'Собеседник'), info.chat.peer) };
    const me = info.members.find((x) => x.id === ctx.me);
    const other = info.members.find((x) => x.id !== ctx.me);
    return { right: withReach(person(ctx.me, me?.name), me), left: withReach(person(other?.id, other?.name || '—'), other) };
  };
  const whoBar = h('div', { class: 'achat-who' },
    h('button', { class: 'chip acw-back', type: 'button', title: 'Назад', 'aria-label': 'Назад', onclick: () => { if (depth() > 0) history.back(); else go('#/chats'); } }, '←'),
    c.type === 'direct'
      ? (() => { const { right, left } = directSides(); return h('div', { class: 'acw-main' }, h('div', { class: 'acw-side left' }, h('small', null, 'слева'), left), h('span', { class: 'acw-and', 'aria-hidden': 'true' }, '⇄'), h('div', { class: 'acw-side right' }, h('small', null, 'справа'), right)); })()
      : h('div', { class: 'acw-main' }, h('div', { class: 'acw-side' }, h('small', null, c.type === 'channel' ? 'канал' : 'группа'), h('b', null, chatName)), h('small', { class: 'muted' }, `${info.members.length} участн.`)),
    findBtn, filters, may('chats_export') ? exportMenu : null,
    h('button', { class: 'chip tbtn', type: 'button', title: 'Медиа и файлы', 'aria-label': 'Медиа и файлы', onclick: () => openMediaList(id, chatName, (k) => { f.kind = k; reload(); }) }, icon('image', 20), h('span', { class: 'tbtn-t' }, 'Медиа и файлы')),
    h('button', { class: 'chip tbtn', type: 'button', title: 'Сводка', 'aria-label': 'Сводка', onclick: () => openChatSummary(id, chatName, (name) => { authorSel.value = name; f.author = name; reload(); }) }, icon('trend', 20), h('span', { class: 'tbtn-t' }, 'Сводка')));
  // on a phone the menu of the console stays on top: the bar goes right under it
  const placeBar = () => {
    if (!whoBar.isConnected) { window.removeEventListener('resize', placeBar); return; }
    const side = document.querySelector('.adm-side');
    const onTop = side && getComputedStyle(side).position === 'sticky' && side.getBoundingClientRect().width > innerWidth * 0.8;
    document.documentElement.style.setProperty('--adm-top', `${onTop ? Math.ceil(side.getBoundingClientRect().height) - 1 : 0}px`);
  };
  window.addEventListener('resize', placeBar);
  // the menu changes its height (the row of sections appears, a font loads): the bar follows it, otherwise a gap shows between them
  try { const side = document.querySelector('.adm-side'); if (side && window.ResizeObserver) { const ro = new ResizeObserver(placeBar); ro.observe(side); const stop = setInterval(() => { if (!whoBar.isConnected) { ro.disconnect(); clearInterval(stop); } }, 2000); } } catch { /* the bar stays where it was */ }
  paintHeading();
  draw();
  // on a wide screen the people of the chat stay at the side, open, while the conversation is read in the middle
  const wideCv = window.matchMedia('(min-width: 1400px)');
  const membersPanel = h('details', { class: 'panel afold cv-side', open: wideCv.matches }, h('summary', null, h('b', null, chatName), h('span', { class: 'muted' }, ` · ${c.type} · участники: ${info.members.length}`)),
      h('p', { class: 'muted' }, `Создан ${fmtDT(c.created_at)}${c.description ? ` · ${c.description}` : ''}`),
      h('div', { class: 'tablewrap' }, h('table', { class: 't' },
        h('thead', null, h('tr', null, ['Участник', 'Телефон', 'Роль', 'Вступил', ''].map((x) => h('th', null, x)))),
        h('tbody', null, info.members.map((m) => h('tr', null, h('td', null, userLink(m.id)), h('td', { class: 'mono' }, m.phone), h('td', null, m.role),
          h('td', { class: 'ev-time' }, fmtDT(m.joined_at)), h('td', null, m.banned ? h('span', { class: 'pill warn' }, 'заблокирован') : m.can_send ? '' : h('span', { class: 'pill' }, 'без права писать'))))))));
  const convPanel = h('div', { class: 'panel' }, h('div', { class: 'achat-stick' }, whoBar, findRow, playerBar), heading, moreBtn, list);
  const deletedPanel = hist.deleted.length ? h('div', { class: 'panel' }, h('h2', null, `Удалённые сообщения (${hist.deleted.length})`),
      h('div', { class: 'tablewrap' }, h('table', { class: 't' },
        h('thead', null, h('tr', null, ['Удалено', 'Кто удалил', 'Автор', 'Отправлено', 'Содержимое', ''].map((x) => h('th', null, x)))),
        h('tbody', null, hist.deleted.map((e) => h('tr', { class: 'delrow' },
          h('td', { class: 'ev-time' }, fmtDT(e.ts)), h('td', null, e.actor ? userLink(e.actor.id) : '—'),
          h('td', null, e.details?.author ? userLink(e.details.author) : '—'), h('td', { class: 'ev-time' }, fmtDT(e.details?.sent_at)),
          h('td', null, e.details?.text || (e.details?.file ? `[файл ${e.details.file.name}]` : '')),
          h('td', null, restoreBtn(e.target_id, hist.trash, () => showChat(id))))))))) : '';
  // the left column of a wide screen: the other chats, to move between them without going back to the list
  const railFind = h('input', { class: 'input', type: 'search', placeholder: 'Найти чат', 'aria-label': 'Найти чат', autocomplete: 'off' });
  const railList = h('div', { class: 'cv-rail-list' });
  const paintRail = () => {
    const t = railFind.value.trim().toLowerCase();
    const items = [...state.chats.values()].filter((x) => !t || String(x.title || '').toLowerCase().includes(t)).sort((a, b) => (b.last_message_at || 0) - (a.last_message_at || 0)).slice(0, 150);
    clear(railList).append(...(items.length ? items.map((x) => h('button', { class: `cv-rc${x.id === id ? ' on' : ''}`, type: 'button', 'aria-current': x.id === id ? 'true' : null, onclick: () => { if (x.id !== id) openChat(x.id); } },
      h('span', { class: `ud-ci ${x.type}`, 'aria-hidden': 'true' }, String(x.title || '#').slice(0, 1).toUpperCase()),
      h('span', { class: 'cv-rm' }, h('b', { class: 'ellipsis' }, x.title || `#${x.id}`), h('small', { class: 'muted ellipsis' }, x.last ? `${x.last.author ? `${x.last.author}: ` : ''}${x.last.text}` : 'пусто')),
      h('small', { class: 'muted' }, x.last_message_at ? fmtShort(x.last_message_at) : ''))) : [h('p', { class: 'muted' }, 'Ничего не найдено')]));
    railList.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  };
  railFind.addEventListener('input', paintRail);
  paintRail();
  const rail = h('aside', { class: 'cv-rail', 'aria-label': 'Чаты' }, railFind, railList);
  setView(backCrumb('#/chats', '← Чаты'), h('div', { class: 'cv-grid' }, rail, h('div', { class: 'cv-main' }, convPanel, deletedPanel), membersPanel));
  placeBar();
  if (focus) {
    // a search result: the conversation opens on that message and marks it
    stick = false;
    requestAnimationFrame(() => {
      const el = bubbleOf(focus);
      if (el) { el.scrollIntoView({ block: 'center' }); el.classList.add('abub-hl'); setTimeout(() => el.classList.remove('abub-hl'), 2600); }
    });
    return;
  }
  requestAnimationFrame(() => { toEnd(); setTimeout(() => { if (stick) toEnd(); }, 300); });
}

/** The trash: everything people deleted that is still kept, from all chats; put back or throw away for good. */
async function viewTrash() {
  await loadDirectories();
  const search = h('input', { class: 'as-input', type: 'search', placeholder: 'Слова из удалённого сообщения', 'aria-label': 'Поиск в корзине' });
  const list = h('div', { class: 'trl' });
  const head = h('p', { class: 'muted' });
  const more = h('button', { class: 'btn secondary', type: 'button', hidden: true }, 'Показать ещё');
  let before = null;
  let term = '';
  let days = 30;
  const left = (t) => { const d = Math.max(0, Math.ceil((t - Date.now()) / 86400_000)); return d === 0 ? 'удалится сегодня' : `осталось ${d} дн.`; };
  const KIND = { image: 'Фото', video: 'Видео', voice: 'Голосовое', audio: 'Аудио', file: 'Файл', location: 'Геопозиция', call: 'Звонок' };
  const card = (t) => {
    const node = h('div', { class: 'trc' },
      h('div', { class: 'trc-top' },
        h('b', { class: 'ellipsis' }, t.chat_title),
        h('small', { class: 'muted' }, `удалено ${fmtShort(t.deleted_at)}${t.deleted_by_name ? ` · ${t.deleted_by_name}` : ''}`)),
      h('div', { class: 'trc-who muted' }, `${t.author || 'Автор неизвестен'} · отправлено ${fmtShort(t.sent_at)}`),
      h('div', { class: 'trc-body' }, t.file ? h('span', { class: 'trc-file' }, icon(t.kind === 'image' ? 'image' : t.kind === 'video' ? 'video' : t.kind === 'voice' || t.kind === 'audio' ? 'mic' : 'file', 16), ' ', h('a', { href: `/api/admin/files/${t.file.id}`, target: '_blank', rel: 'noopener' }, t.file.name || KIND[t.kind] || 'Файл'), h('small', { class: 'muted' }, ` ${fmtBytes(t.file.size)}`)) : null,
        t.text ? h('p', null, t.text) : (!t.file ? h('p', { class: 'muted' }, KIND[t.kind] || 'Сообщение') : null)),
      h('div', { class: 'trc-foot' },
        h('small', { class: 'muted' }, left(t.purge_at)),
        h('span', { class: 'trc-acts' },
          h('button', { class: 'btn small secondary', type: 'button', onclick: () => go(`#/chat/${t.chat_id}`) }, 'К чату'),
          !may('trash') ? null : h('button', { class: 'btn small', type: 'button', onclick: async (e) => {
            const btn = e.currentTarget;   // after an await the event no longer has its target
            if (!(await askConfirm('Вернуть это сообщение в чат? Его снова увидят участники.', 'Вернуть', false))) return;
            btn.disabled = true;
            try { await send('POST', `/api/admin/trash/${t.id}/restore`); node.remove(); notify('Сообщение возвращено в чат'); } catch (x) { notify(x.message === 'already_there' ? 'Оно уже на месте' : x.message === 'chat_gone' ? 'Чата больше нет' : errMsg(x)); btn.disabled = false; }
          } }, icon('reply', 14), 'Вернуть'),
          !may('trash') ? null : h('button', { class: 'btn small danger-o', type: 'button', onclick: async (e) => {
            const btn = e.currentTarget;   // after an await the event no longer has its target
            if (!(await askConfirm('Удалить насовсем? Сообщение и его файл будут стёрты, вернуть их будет нельзя.', 'Удалить'))) return;
            btn.disabled = true;
            try { await send('DELETE', `/api/admin/trash/${t.id}`); node.remove(); notify('Удалено насовсем'); } catch (x) { notify(errMsg(x)); btn.disabled = false; }
          } }, icon('trash', 14), 'Насовсем'))));
    return node;
  };
  async function load(reset) {
    if (reset) { before = null; clear(list); }
    let r;
    try { r = await get(`/api/admin/trash?q=${encodeURIComponent(term)}${before ? `&before=${before}` : ''}`); } catch (e) { clear(list).append(h('p', { class: 'muted' }, errMsg(e))); return; }
    days = r.days;
    head.textContent = r.totals.count ? `В корзине ${r.totals.count} сообщ.${r.totals.bytes ? ` · файлы ${fmtBytes(r.totals.bytes)}` : ''} · хранятся ${days} дн., потом стираются сами` : `Корзина пуста. Что удалят люди, лежит здесь ${days} дн. и может быть возвращено.`;
    if (!r.items.length && reset) list.append(h('p', { class: 'muted' }, term ? 'Ничего не найдено' : 'Здесь пока ничего нет'));
    list.append(...r.items.map(card));
    if (r.items.length) before = r.items.at(-1).deleted_at;
    more.hidden = !r.more;
  }
  more.addEventListener('click', () => load(false));
  let timer = 0;
  search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { term = search.value.trim(); load(true); }, 350); });
  await load(true);
  setView(h('div', { class: 'achat-tools' }, h('div', { class: 'at-row' }, h('label', { class: 'as-search' }, h('span', { class: 'as-ico', 'aria-hidden': 'true' }, '⌕'), search))), head, list, more);
}

async function viewJournal() {
  await loadDirectories();
  const actor = h('select', { class: 'input' }, h('option', { value: '' }, 'Все пользователи'),
    [...state.users.values()].map((u) => h('option', { value: u.id }, uname(u.id))));
  const action = h('select', { class: 'input' }, h('option', { value: '' }, 'Все действия'),
    [['message', 'Сообщения'], ['profile', 'Профиль'], ['auth', 'Вход/выход'], ['chat', 'Чаты'], ['user', 'Блокировки/регистрации'], ['session', 'Сессии'], ['admin', 'Действия админа']]
      .map(([v, l]) => h('option', { value: v }, l)));
  if (state.preset?.action) action.value = state.preset.action;
  if (state.preset?.actor) actor.value = String(state.preset.actor);
  state.preset = null;
  const since = h('input', { class: 'input', type: 'datetime-local', 'aria-label': 'С' });
  const until = h('input', { class: 'input', type: 'datetime-local', 'aria-label': 'По' });
  const holder = h('div');
  const moreBtn = h('button', { class: 'btn secondary', type: 'button', hidden: true }, 'Загрузить ещё');
  let events = [];
  let hasMore = false;
  const qs = (extra = '') => {
    const p = new URLSearchParams({ limit: '100' });
    if (actor.value) p.set('actor', actor.value);
    if (action.value) p.set('action', action.value);
    if (since.value) p.set('since', String(new Date(since.value).getTime()));
    if (until.value) p.set('until', String(new Date(until.value).getTime()));
    return `/api/admin/audit?${p}${extra}`;
  };
  const draw = () => { clear(holder).append(eventsTable(events)); moreBtn.hidden = !hasMore; };
  const reload = async () => { const r = await get(qs()); events = r.events; hasMore = r.has_more; draw(); };
  moreBtn.onclick = async () => { const r = await get(qs(`&before=${events[events.length - 1].id}`)); events = events.concat(r.events); hasMore = r.has_more; draw(); };
  for (const el of [actor, action, since, until]) el.addEventListener('change', reload);
  const live = h('input', { type: 'checkbox', id: 'live' });
  live.addEventListener('change', () => (live.checked ? startLive(reload, 4000) : stopLive()));
  await reload();
  setView(h('div', { class: 'toolbar' }, actor, action, since, until, h('label', { class: 'row', for: 'live' }, live, 'обновлять сам')),
    h('div', { class: 'panel' }, holder, moreBtn));
}

// ---------------------------------------------------------------- access: registration, invitations, broadcast
/** Who may link a Telegram account to their messenger; the copies are readable in "Чаты и переписка". */
function bridgePanel(data) {
  const KIND = { user: 'личный', group: 'группа', channel: 'канал' };
  const list = h('div', { class: 'tb-list' });
  const head = h('div', { class: 'tb-sum' });
  let users = data.users;
  let filter = 'all';
  let query = '';
  const refresh = async () => { users = (await get('/api/admin/bridge')).users; draw(); };
  const fail = (e) => notify(errMsg(e));

  /** A switch with a caption: on / off, the state is the whole message. */
  const sw = (on, label, title, onclick) => h('button', { class: `tb-sw${on ? ' on' : ''}`, type: 'button', role: 'switch', 'aria-checked': String(on), title, onclick }, h('i', { 'aria-hidden': 'true' }), h('span', null, label));

  // the copied chats of one person: opened under the row
  async function chatsOf(u, cell) {
    clear(cell).append(h('p', { class: 'muted' }, 'Загрузка…'));
    let r;
    try { r = await get(`/api/admin/bridge/${u.id}/chats`); } catch (e) { clear(cell).append(h('p', { class: 'err' }, errMsg(e))); return; }
    const row = (c) => h('div', { class: 'ud-chat tb-chat' },
      h('span', { class: `ud-ci ${c.kind === 'user' ? 'direct' : c.kind}`, 'aria-hidden': 'true' }, (c.title || '?').slice(0, 1).toUpperCase()),
      h('span', { class: 'ud-cm' }, h('b', { class: 'ellipsis' }, c.title || '—'), h('small', { class: 'muted ellipsis' }, `${KIND[c.kind] || c.kind} · ${c.last_at ? `последнее ${fmtShort(c.last_at)}` : 'сообщений нет'}`)),
      h('span', { class: 'ud-cn', title: 'сообщений скопировано' }, String(c.messages)),
      sw(!!c.two_way, c.two_way ? 'отвечает' : 'читает', 'Может ли человек отвечать в этом чате из приложения', async () => { try { await send('PUT', `/api/admin/bridge/${u.id}/chats/${encodeURIComponent(c.tg_chat)}`, { two_way: !c.two_way }); chatsOf(u, cell); } catch (e) { fail(e); } }),
      h('button', { class: 'btn small danger-o', type: 'button', title: 'Перестать копировать этот чат (то, что скопировано, останется)', onclick: async () => {
        if (!(await askConfirm(`Перестать копировать «${c.title}»? Уже скопированное останется.`))) return;
        try { await send('PUT', `/api/admin/bridge/${u.id}/chats/${encodeURIComponent(c.tg_chat)}`, { copy: false }); chatsOf(u, cell); } catch (e) { fail(e); }
      } }, 'Не копировать'));
    clear(cell).append(
      r.chats.length ? h('div', { class: 'ud-chats tb-chats' }, r.chats.map(row)) : h('p', { class: 'muted' }, 'Чатов нет.'),
      r.excluded ? h('p', { class: 'muted' }, `Снято с копирования личных чатов: ${r.excluded}. `, h('button', { class: 'btn small secondary', type: 'button', onclick: async () => { try { await send('POST', `/api/admin/bridge/${u.id}/restore`, {}); chatsOf(u, cell); } catch (e) { fail(e); } } }, 'Вернуть все')) : null);
  }

  const act = (ico, label, cls, title, onclick) => h('button', { class: `btn small ud-act ${cls}`.trim(), type: 'button', title: title || label, 'aria-label': label, onclick }, icon(ico, 16), h('span', null, label));

  // how far the copy of the history is: a line under the name, kept up to date while the panel is open
  const progs = new Map();
  const fill = (u, box) => {
    clear(box);
    if (!u.linked) return;
    const p = u.live?.progress;
    const n = (v) => Number(v || 0).toLocaleString('ru-RU');
    const files = u.files_waiting ? ` · файлов докачивается: ${n(u.files_waiting)}` : '';
    if (p?.state === 'running' || p?.state === 'queued') {
      const pct = p.total ? Math.min(100, Math.round((p.done / p.total) * 100)) : 0;
      box.append(h('div', { class: 'tb-bar', role: 'progressbar', 'aria-valuenow': pct, 'aria-valuemin': 0, 'aria-valuemax': 100 }, h('i', { style: { width: `${p.state === 'queued' ? 0 : pct}%` } })),
        h('small', { class: 'muted' }, p.state === 'queued' ? 'История ждёт очереди' : `История копируется: чатов ${n(p.done)} из ${n(p.total)} · сообщений ${n(p.msgs)}${p.current ? ` · сейчас: ${p.current}` : ''}${files}`));
    } else if (u.live?.deep) box.append(h('small', { class: 'tb-done' }, `✔ История скопирована полностью${p?.errors ? ` (чатов пропущено: ${p.errors})` : ''}${files}`));
    else if (u.live) box.append(h('small', { class: 'muted' }, `Полная история ещё не скопирована${files}`));
  };
  const rowOf = (u) => {
    const sub = h('div', { class: 'tb-sub', hidden: true });
    const prog = h('div', { class: 'tb-prog' });
    progs.set(u.id, prog);
    fill(u, prog);
    const live = u.linked && !(u.live && !u.live.connected);
    const el = h('div', { class: `tb-row${u.linked ? '' : ' off'}` },
      h('div', { class: 'tb-main' },
        h('span', { class: `ud-ci ${u.linked ? 'direct' : 'channel'}`, 'aria-hidden': 'true' }, (u.name || '?').slice(0, 1).toUpperCase()),
        h('span', { class: 'ud-cm' },
          h('b', { class: 'ellipsis' }, u.name, u.username ? h('span', { class: 'muted' }, ` @${u.username}`) : null, u.is_admin ? [' ', h('span', { class: 'pill ok' }, 'админ')] : null),
          u.linked ? h('small', { class: 'muted ellipsis' }, `Телеграм: ${u.tg_name || '—'}${u.tg_username ? ` @${u.tg_username}` : ''}`) : h('small', { class: 'muted' }, u.allowed ? 'Телеграм не подключён' : 'Подключать запрещено'),
          prog),
        h('span', { class: 'tb-chips' },
          u.linked ? h('span', { class: `pill ${live ? 'ok' : ''}` }, live ? 'подключён' : 'нет связи') : (!u.allowed ? h('span', { class: 'pill warn' }, 'запрещено') : null),
          u.linked ? h('span', { class: 'pill', title: 'скопировано чатов' }, `${u.chats} чатов`) : null,
          u.linked ? h('span', { class: 'pill', title: 'скопировано сообщений' }, `${u.messages.toLocaleString('ru-RU')} сообщ.`) : null)),
      h('div', { class: 'tb-ctl' },
        u.linked ? sw(!!u.auto_private, u.auto_private ? 'личные копируются' : 'личные не копируются', 'Копировать ли личные чаты этого человека (видит только админ)', async () => { try { await send('PUT', `/api/admin/bridge/${u.id}/personal`, { auto_private: !u.auto_private }); await refresh(); } catch (e) { fail(e); } }) : null,
        h('span', { class: 'ud-sp' }),
        u.linked ? act('chat', 'Чаты', 'secondary', 'Показать скопированные чаты', () => { sub.hidden = !sub.hidden; if (!sub.hidden) chatsOf(u, sub); }) : null,
        u.is_admin ? h('span', { class: 'muted' }, 'всегда можно') : [
          act(u.allowed ? 'block' : 'check', u.allowed ? 'Запретить' : 'Разрешить', u.allowed ? 'secondary' : '', u.allowed ? 'Отключить Телеграм и запретить подключать' : 'Разрешить подключать Телеграм', async () => {
            if (u.allowed && u.linked && !(await askConfirm(`Запретить ${u.name}? Подключённый Телеграм будет отключён, копии останутся.`, 'Запретить'))) return;
            try { await send('PUT', `/api/admin/bridge/${u.id}`, { allowed: !u.allowed }); await refresh(); } catch (e) { fail(e); }
          }),
          u.linked ? act('trash', 'Удалить', 'danger-o', 'Отключить Телеграм этого человека и удалить скопированные чаты', async () => {
            if (!(await askConfirm(`Удалить мост ${u.name}? Телеграм будет отключён, ВСЕ скопированные чаты удалены. Это нельзя отменить.`, 'Удалить'))) return;
            try { await send('DELETE', `/api/admin/bridge/${u.id}`); await refresh(); } catch (e) { fail(e); }
          }) : null]),
      sub);
    return el;
  };

  function draw() {
    const linked = users.filter((u) => u.linked);
    const offline = linked.filter((u) => u.live && !u.live.connected).length;
    clear(head).append(
      h('span', { class: 'pill ok' }, `подключено: ${linked.length}`),
      offline ? h('span', { class: 'pill warn' }, `нет связи: ${offline}`) : null,
      h('span', { class: 'pill' }, `сообщений: ${linked.reduce((a, u) => a + (u.messages || 0), 0).toLocaleString('ru-RU')}`));
    const q = query.trim().toLowerCase();
    const shown = users.filter((u) => (filter === 'all' || (filter === 'on' ? u.linked : !u.linked)) && (!q || `${u.name} ${u.username || ''} ${u.tg_name || ''} ${u.tg_username || ''}`.toLowerCase().includes(q)));
    clear(list).append(...(shown.length ? shown.map(rowOf) : [h('p', { class: 'muted' }, 'Никого не найдено')]));
  }

  const tick = setInterval(async () => {
    if (!list.isConnected) { clearInterval(tick); return; }
    if (document.visibilityState !== 'visible') return;
    try {
      const fresh = (await get('/api/admin/bridge')).users;
      for (const f of fresh) { const u = users.find((x) => x.id === f.id); if (u) { Object.assign(u, { live: f.live, files_waiting: f.files_waiting, chats: f.chats, messages: f.messages }); const box = progs.get(u.id); if (box?.isConnected) fill(u, box); } }
    } catch { /* the next tick */ }
  }, 8000);
  const search = h('input', { class: 'as-input', type: 'search', placeholder: 'Имя или @username', 'aria-label': 'Поиск', oninput: (e) => { query = e.target.value; draw(); } });
  const chips = [['all', 'Все'], ['on', 'Подключены'], ['off', 'Не подключены']].map(([k, l]) => h('button', { class: 'chip', type: 'button', 'aria-pressed': String(k === filter), onclick: () => { filter = k; chips.forEach((b, i) => b.setAttribute('aria-pressed', String(['all', 'on', 'off'][i] === k))); draw(); } }, l));
  draw();
  return h('section', { class: 'panel tb-panel' },
    h('div', { class: 'panel-head' }, h('h2', null, icon('chat', 18), 'Мост с Телеграмом'), data.configured ? head : null),
    data.configured ? null : h('p', { class: 'muted' }, 'Мост не включён на сервере: нужны BRIDGE_TOKEN и контейнер tgbridge (см. docs/tgbridge.md).'),
    h('details', { class: 'tb-how' }, h('summary', null, 'Как это работает'),
      h('p', { class: 'muted' }, 'Подключить свой Телеграм может любой пользователь, пока вы не запретите. «Запретить» отключает его Телеграм (копии остаются), «Удалить» отключает и стирает все скопированные чаты. Все личные чаты такого человека копируются сюда тихо, без уведомлений; человек видит их и может отвечать из приложения, но не может их удалять, очищать или остановить копирование: это можете только вы. Вы видите эти копии во вкладке «Чаты и переписка»; каждый просмотр записывается в журнал. Человек знает об этом заранее.')),
    data.configured ? h('div', { class: 'achat-tools' }, h('div', { class: 'at-row' }, h('label', { class: 'as-search' }, h('span', { class: 'as-ico', 'aria-hidden': 'true' }, '⌕'), search), h('div', { class: 'chips' }, chips))) : null,
    data.configured ? list : null);
}

async function viewAccess() {
  const [st, inv, br] = await Promise.all([may('access') ? get('/api/admin/settings') : {}, may('access') ? get('/api/admin/invites') : { invites: [] }, !may('bridge') ? { configured: false, users: [] } : get('/api/admin/bridge').catch(() => ({ configured: false, users: [] }))]);
  const MODES = {
    open: ['Открыта', 'Любой может зарегистрироваться'],
    invite: ['По приглашениям', 'Только по ссылке-приглашению'],
    closed: ['Закрыта', 'Новые аккаунты не создаются'],
  };
  const modeMsg = h('span', { class: 'muted' });
  let curMode = st.registration;
  const cards = h('div', { class: 'mode-cards', role: 'radiogroup', 'aria-label': 'Регистрация' });
  const drawModes = () => {
    clear(cards).append(...Object.entries(MODES).map(([k, [title, hint]]) => h('button', {
      class: `mode-card${curMode === k ? ' on' : ''}`, type: 'button', role: 'radio', 'aria-checked': String(curMode === k),
      onclick: async () => {
        if (curMode === k) return;
        try { await send('PUT', '/api/admin/settings', { registration: k }); curMode = k; modeMsg.textContent = 'Сохранено'; drawModes(); } catch (e) { modeMsg.textContent = errMsg(e); }
      },
    }, h('span', { class: 'mc-dot' }), h('span', { class: 'mc-text' }, h('b', null, title), h('small', null, hint)))));
  };
  drawModes();
  const mode = cards;

  const note = h('input', { class: 'input', placeholder: 'Для кого (заметка)', maxLength: 120 });
  const uses = h('input', { class: 'input', type: 'number', min: 1, max: 1000, value: 1, 'aria-label': 'Сколько раз можно использовать' });
  const days = h('input', { class: 'input', type: 'number', min: 0, max: 365, value: 7, 'aria-label': 'Срок в днях (0 — бессрочно)' });
  const link = (code) => `${location.origin}/?invite=${code}`;
  const body = h('tbody');
  const drawInv = (list) => {
    clear(body).append(...(list.length ? list.map((i) => h('tr', null,
      h('td', null, h('span', { class: i.active ? 'pill ok' : 'pill' }, i.active ? 'активно' : 'использовано / истекло'), ' ', i.note || ''),
      h('td', { class: 'mono' }, link(i.code)),
      h('td', null, `${i.uses} / ${i.max_uses}`),
      h('td', { class: 'ev-time' }, i.expires_at ? fmtDT(i.expires_at) : 'бессрочно'),
      h('td', null,
        h('button', { class: 'btn secondary', type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(link(i.code)); } catch { prompt('Скопируйте ссылку', link(i.code)); } } }, 'Копировать'), ' ',
        h('button', { class: 'btn danger', type: 'button', onclick: async () => { await send('DELETE', `/api/admin/invites/${i.id}`); viewAccess().then(applyDynamicStyles); } }, 'Удалить'))))
      : [h('tr', null, h('td', { colSpan: 5, class: 'muted' }, 'Приглашений пока нет')) ]));
  };
  drawInv(inv.invites);
  const create = h('button', { class: 'btn', type: 'button' }, 'Создать приглашение');
  create.onclick = async () => {
    try {
      await send('POST', '/api/admin/invites', { note: note.value, max_uses: Number(uses.value) || 1, ttl_days: Number(days.value) || 0 });
      viewAccess().then(applyDynamicStyles);
    } catch (e) { notify(errMsg(e)); }
  };

  const text = h('textarea', { class: 'input', rows: 4, maxLength: 2000, placeholder: 'Текст сообщения всем пользователям — придёт в чат «Suhbat-dosh»' });
  const sendBtn = h('button', { class: 'btn', type: 'button' }, 'Отправить всем');
  const sendMsg = h('span', { class: 'muted' });
  sendBtn.onclick = async () => {
    const v = text.value.trim();
    if (!v || !(await askConfirm('Отправить это сообщение всем пользователям?'))) return;
    sendBtn.disabled = true;
    try { const r = await send('POST', '/api/admin/broadcast', { text: v }); sendMsg.textContent = `Отправлено: ${r.sent}`; text.value = ''; } catch (e) { sendMsg.textContent = errMsg(e); }
    sendBtn.disabled = false;
  };

  const quotaIn = h('input', { class: 'input', type: 'number', min: 0, value: st.quota_default_mb ?? 0, 'aria-label': 'МБ на пользователя' });
  const quotaMsg = h('span', { class: 'muted' });
  const quotaSave = h('button', { class: 'btn', type: 'button', onclick: async () => {
    try { await send('PUT', '/api/admin/settings', { quota_default_mb: Number(quotaIn.value) || 0 }); quotaMsg.textContent = 'Сохранено'; } catch (e) { quotaMsg.textContent = errMsg(e); }
  } }, 'Сохранить');
  const gcIn = h('input', { class: 'input', type: 'number', min: 2, max: st.gcall_max_top ?? 25, value: st.gcall_max ?? 6, 'aria-label': 'Участников в групповом звонке' });
  const gcMsg = h('span', { class: 'muted' });
  const gcSave = h('button', { class: 'btn', type: 'button', onclick: async () => {
    try { const r = await send('PUT', '/api/admin/settings', { gcall_max: Number(gcIn.value) }); gcIn.value = r.gcall_max; gcMsg.textContent = 'Сохранено'; } catch (e) { gcMsg.textContent = errMsg(e); }
  } }, 'Сохранить');
  const mt0 = (await get('/api/admin/maintenance').catch(() => ({}))).maintenance;
  const mtText = h('input', { class: 'input', maxLength: 200, value: mt0?.text || '', placeholder: 'Например: Обновляем сервер, сообщения могут задерживаться', 'aria-label': 'Текст объявления' });
  const pad = (n) => String(n).padStart(2, '0');
  const toLocal = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  const mtUntil = h('input', { class: 'input', type: 'datetime-local', value: mt0?.until ? toLocal(mt0.until) : '', 'aria-label': 'Показывать до' });
  const mtMsg = h('span', { class: 'muted', role: 'status' });
  const mtSave = async (clear) => {
    try {
      const r = await send('PUT', '/api/admin/maintenance', { text: clear ? '' : mtText.value, until: !clear && mtUntil.value ? new Date(mtUntil.value).getTime() : null });
      if (clear) { mtText.value = ''; mtUntil.value = ''; }
      mtMsg.textContent = r.maintenance ? 'Показывается у всех' : 'Убрано';
    } catch (e) { mtMsg.textContent = errMsg(e); }
  };
  const av = await get('/api/admin/app-versions').catch(() => null);
  const avMsg = h('span', { class: 'muted', role: 'status' });
  const avPanel = av ? h('div', { class: 'panel', 'data-need': 'app_versions' }, h('h2', null, icon('phone', 18), 'Версии приложения на Android'),
    h('p', { class: 'muted' }, av.latest ? `Последняя версия на сайте: ${av.latest}. Считаются люди, заходившие за последние 30 дней.` : 'На сайте нет файла приложения.'),
    av.groups.length ? h('div', { class: 'toolbar' }, ...av.groups.map((g) => h('span', { class: 'chip' }, `${g.version}: ${g.users}`))) : h('p', { class: 'muted' }, 'Пока нет данных: версия записывается, когда человек заходит с обновлённым приложением.'),
    av.outdated.length ? h('div', null, h('p', null, `Отстают от последней версии: ${av.outdated.length}`),
      h('div', { class: 'muted' }, av.outdated.slice(0, 30).map((p) => `${p.name} (${p.version})`).join(', ')),
      h('div', { class: 'toolbar' }, h('button', { class: 'btn', type: 'button', onclick: async () => {
        if (!(await askConfirm(`Отправить ${av.outdated.length} чел. личное сообщение с предложением обновиться?`))) return;
        try { const r = await send('POST', '/api/admin/app-versions/remind', { confirm: true }); avMsg.textContent = `Отправлено: ${r.sent}`; } catch (e) { avMsg.textContent = errMsg(e); }
      } }, 'Напомнить об обновлении'), avMsg)) : (av.latest ? h('p', { class: 'muted' }, 'Все, кого мы видим, на последней версии.') : '')) : '';
  const cred = await get('/api/admin/credentials').catch(() => ({ login: null, has_password: false }));
  const cLogin = h('input', { class: 'input', value: cred.login || '', autocomplete: 'username', autocapitalize: 'none', placeholder: 'Логин (латиница, от 4 символов)', 'aria-label': 'Логин' });
  const cNew = h('input', { class: 'input', type: 'password', autocomplete: 'new-password', placeholder: 'Новый пароль (от 10 символов)', 'aria-label': 'Новый пароль' });
  const cMsg = h('div', { class: 'muted', role: 'status' });
  const cSave = h('button', { class: 'btn', type: 'button' }, cred.has_password ? 'Сменить пароль' : 'Включить вход по паролю');
  cSave.onclick = async () => {
    cMsg.textContent = '';
    try {
      await send('PUT', '/api/admin/credentials', { login: cLogin.value.trim(), password: cNew.value });
      cMsg.textContent = 'Сохранено. Теперь вход в аккаунт администратора — только по логину и паролю.';
      cNew.value = '';
    } catch (e) {
      const M = { wrong_password: 'Текущий пароль неверный', login_taken: 'Этот логин занят', invalid_login: 'Логин: латиница, цифры, . _ - (от 4 символов)', invalid_input: 'Пароль — не короче 10 символов' };
      cMsg.textContent = M[e.message] || errMsg(e);
    }
  };
  // the panels the administrator has no right for are left out (the rights are checked by the server as well)
  const allowed = (node) => { const need = node?.dataset?.need; return !need || (need === 'owner' ? state.owner : may(need)); };
  const shown = (...nodes) => setView(...nodes.filter(allowed));
  shown(
    h('div', { class: 'panel', 'data-need': 'access' }, h('h2', null, icon('disk', 18), 'Лимит хранилища по умолчанию'),
      h('p', { class: 'muted' }, 'Сколько файлов в чатах может хранить один пользователь. 0 — без ограничений. Для отдельного человека лимит меняется на его странице.'),
      h('div', { class: 'toolbar' }, quotaIn, quotaSave, quotaMsg)),
    h('div', { class: 'panel', 'data-need': 'access' }, h('h2', null, icon('phone', 18), 'Групповые звонки и голосовые комнаты'),
      h('p', { class: 'muted' }, `Сколько человек может быть в одном звонке или комнате (от 2 до ${st.gcall_max_top ?? 25}). Каждый участник отправляет своё видео всем остальным, поэтому при больших значениях нужен быстрый интернет у людей и на сервере TURN. Действует для новых входов, идущие звонки не прерываются.`),
      h('div', { class: 'toolbar' }, gcIn, gcSave, gcMsg)),
    h('div', { class: 'panel', 'data-need': 'maintenance' }, h('h2', null, icon('bell', 18), 'Объявление наверху'),
      h('p', { class: 'muted' }, 'Тонкая полоса сверху у всех, кто сейчас в мессенджере (и у тех, кто зайдёт позже). Можно указать время, когда она сама исчезнет. Пустой текст убирает объявление.'),
      h('div', { class: 'toolbar' }, mtText, mtUntil, h('button', { class: 'btn', type: 'button', onclick: () => mtSave(false) }, 'Показать'), h('button', { class: 'btn secondary', type: 'button', onclick: () => mtSave(true) }, 'Убрать'), mtMsg)),
    avPanel,
    may('bridge') ? bridgePanel(br) : '',
    may('chats_export') ? await exportsPanel() : '',
    h('div', { class: 'panel', 'data-need': 'owner' }, h('h2', null, icon('lock', 18), 'Вход администратора'),
      h('p', { class: 'muted' }, cred.has_password
        ? `Включён вход по логину «${cred.login}» и паролю. Код из SMS для этого аккаунта больше не принимается.`
        : 'Сейчас вход по коду. Задайте логин и пароль: после этого аккаунт администратора будет открываться только ими.'),
      h('div', { class: 'toolbar' }, cLogin, cNew, cSave), cMsg),
    h('div', { class: 'panel', 'data-need': 'access' }, h('h2', null, icon('key', 18), 'Регистрация'), h('div', { class: 'toolbar' }, mode, modeMsg),
      h('p', { class: 'muted' }, 'Уже существующие аккаунты входят всегда. Режим «по приглашениям» требует ссылку вида /?invite=КОД при первой регистрации (телефон, e-mail или Telegram).')),
    h('div', { class: 'panel', 'data-need': 'access' }, h('h2', null, icon('users', 18), 'Приглашения'),
      h('div', { class: 'toolbar' }, note, uses, days, create),
      h('div', { class: 'tablewrap' }, h('table', { class: 't' },
        h('thead', null, h('tr', null, ['Приглашение', 'Ссылка', 'Использовано', 'Действует до', ''].map((x) => h('th', null, x)))), body))),
    h('div', { class: 'panel', 'data-need': 'access' }, h('h2', null, icon('bell', 18), 'Рассылка'), text, h('div', { class: 'toolbar' }, sendBtn, sendMsg),
      h('p', { class: 'muted' }, 'Сообщение приходит каждому пользователю в отдельный чат от имени сервиса «Suhbat-dosh». Ответить на него нельзя.')),
  );
}

// ---------------------------------------------------------------- server health, backups
function spark(values, { max = null, unit = '', color = '#fbc700', fmt = (v) => String(v) } = {}) {
  const W = 360, H = 96;
  const top = max ?? Math.max(1, ...values);
  const pts = values.map((v, i) => [(i * W) / Math.max(1, values.length - 1), H - 6 - (Math.min(v, top) / top) * (H - 14)]);
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' ');
  const area = pts.length ? `${line} L${W} ${H} L0 ${H} Z` : '';
  const last = values[values.length - 1] ?? 0;
  return h('div', { class: 'spark' },
    svgEl('svg', { viewBox: `0 0 ${W} ${H}`, width: '100%', height: H, preserveAspectRatio: 'none', role: 'img', 'aria-label': 'график' },
      svgEl('path', { d: area, fill: color, 'fill-opacity': '.18' }), svgEl('path', { d: line, fill: 'none', stroke: color, 'stroke-width': 2, 'stroke-linejoin': 'round' })),
    h('div', { class: 'spark-val' }, `${fmt(last)}${unit}`));
}

function mirrorLine(m) {
  if (!m?.configured) return 'Внешняя копия не настроена: задайте BACKUP_MIRROR_DIR (второй диск / папка) и/или BACKUP_WEBDAV_URL (+ BACKUP_WEBDAV_USER, BACKUP_WEBDAV_PASS) в .env — каждая копия базы будет дублироваться туда.';
  const parts = [];
  if (m.dir) parts.push(`папка ${m.dir}`);
  if (m.webdav) parts.push(`WebDAV ${m.webdav}`);
  const last = m.last ? ` Последняя отправка ${fmtDT(m.last.at)}: ${[m.last.dir && `папка — ${m.last.dir}`, m.last.webdav && `WebDAV — ${m.last.webdav}`].filter(Boolean).join(', ')}.` : ' Ещё не отправлялась.';
  return `Копии дублируются: ${parts.join(' и ')}.${last}`;
}

/** The daily check that everything is recorded: the last verdict, every check, the days before it, and a button to run it now. */
const CHECK_ICON = { ok: '✓', warn: '!', bad: '✕' };
const checkList = (list) => (list.length ? h('ul', { class: 'integ-list' }, list.map((c) => h('li', { class: c.status },
  h('span', { class: 'integ-ico', 'aria-hidden': 'true' }, CHECK_ICON[c.status] || '·'),
  h('span', { class: 'integ-t' }, h('b', null, c.name), h('small', null, c.text), c.examples?.length ? h('small', { class: 'muted' }, c.examples.join(', ')) : null)))) : null);
async function integrityPanel() {
  const box = h('section', { class: 'panel integ' });
  let timer = 0;
  async function paint() {
    let d;
    try { d = await get('/api/admin/integrity'); } catch { clear(box).append(h('p', { class: 'muted' }, 'Не удалось получить данные проверки')); return; }
    const last = d.runs[0];
    const running = d.state.running;
    const btn = h('button', { class: 'btn small', type: 'button', disabled: running, onclick: async () => { btn.disabled = true; try { await send('POST', '/api/admin/integrity/run'); } catch (e) { notify(errMsg(e)); } paint(); } }, running ? 'Проверяю…' : 'Проверить сейчас');
    clear(box).append(
      h('div', { class: 'panel-head' }, h('h2', null, icon('shield', 18), 'Проверка записи данных'), btn),
      h('p', { class: 'muted' }, `Каждый день в ${d.state.at} (${d.state.tz}) сервер сам проверяет, что всё записано: база, файлы, поиск, запланированное, копии и Телеграм. Устройства для этого включать не нужно.`),
      running ? h('p', { class: 'integ-run' }, `Идёт проверка: ${d.state.progress || '…'}`) : null,
      last ? h('div', { class: 'integ-head' },
        h('span', { class: `pill ${last.ok ? 'ok' : 'bad'}` }, last.ok ? (last.warn ? 'в порядке, есть заметки' : 'всё в порядке') : 'есть проблемы'),
        h('span', { class: 'muted' }, `${fmtDT(last.ts)} · ${last.trigger === 'auto' ? 'по расписанию' : 'вручную'} · ${(last.duration_ms / 1000).toFixed(1)} с`)) : h('p', { class: 'muted' }, 'Проверок ещё не было: первая будет сегодня после ' + d.state.at + ' или по кнопке.'),
      last ? checkList(last.checks.filter((c) => c.status !== 'ok')) : null,
      last && last.checks.some((c) => c.status === 'ok') ? h('details', { class: 'integ-ok' }, h('summary', null, `Всё в порядке: ${last.checks.filter((c) => c.status === 'ok').length}`), checkList(last.checks.filter((c) => c.status === 'ok'))) : null,
      d.runs.length > 1 ? h('div', { class: 'integ-days', 'aria-label': 'Прошлые проверки' }, d.runs.slice().reverse().map((r) => h('span', { class: `integ-day ${r.ok ? (r.warn ? 'warn' : 'ok') : 'bad'}`, title: `${fmtDT(r.ts)}: ${r.ok ? 'в порядке' : `проблем: ${r.bad}`}` }))) : null);
    clearTimeout(timer);
    if (running) timer = setTimeout(() => { if (box.isConnected) paint(); }, 3000);
  }
  await paint();
  return box;
}

/** Automatic cleaning of the disk: the rule, what it would take now, and a button to do it at once. */
async function autocleanPanel() {
  const box = h('section', { class: 'panel acl' });
  const KIND_L = [['video', 'Видео'], ['image', 'Фото'], ['audio', 'Аудио и голосовые'], ['file', 'Другие файлы']];
  const TYPE_L = [['group', 'Группы'], ['channel', 'Каналы'], ['direct', 'Личные чаты']];
  const AGE_L = [[30, '30 дней'], [90, '3 месяца'], [180, '6 месяцев'], [365, 'год'], [730, '2 года']];
  async function paint() {
    let d;
    try { d = await get('/api/admin/autoclean'); } catch { clear(box).append(h('p', { class: 'muted' }, 'Не удалось получить настройки')); return; }
    const r = { ...d.rule, kinds: [...d.rule.kinds], chat_types: [...d.rule.chat_types] };
    const prev = h('p', { class: 'acl-prev' });
    const showPrev = (p) => { clear(prev).append(h('b', null, p.files ? `Сейчас подходит: ${p.files} файлов, ${fmtBytes(p.bytes)}` : 'Сейчас под правило ничего не подходит'), p.files ? h('small', { class: 'muted' }, ` · ${Object.entries(p.by).filter(([, v]) => v.files).map(([k, v]) => `${KIND_L.find((x) => x[0] === k)?.[1] || k} ${fmtBytes(v.bytes)}`).join(', ')}`) : null); };
    showPrev(d.preview);
    let timer = 0;
    const again = () => { clearTimeout(timer); timer = setTimeout(async () => { try { showPrev((await send('PUT', '/api/admin/autoclean', r)).preview); } catch (e) { notify(errMsg(e)); } }, 400); };
    const chips = (list, arr) => h('div', { class: 'chips' }, list.map(([k, l]) => { const b = h('button', { class: 'chip', type: 'button', 'aria-pressed': String(arr.includes(k)), onclick: () => { const i = arr.indexOf(k); if (i >= 0) arr.splice(i, 1); else arr.push(k); b.setAttribute('aria-pressed', String(arr.includes(k))); again(); } }, l); return b; }));
    const sel = (list, value, on) => { const e = h('select', { class: 'input as-select' }, list.map(([v, l]) => h('option', { value: String(v), selected: Number(v) === Number(value) }, l))); e.addEventListener('change', () => on(Number(e.value))); return e; };
    const sw = (label, hint, on, set) => { const b = h('button', { class: `ash-sw${on ? ' on' : ''}`, type: 'button', role: 'switch', 'aria-checked': String(on), onclick: () => { set(!on); again(); paint2(); } }, h('i'), h('span', null, h('b', null, label), h('small', null, hint))); return b; };
    const body = h('div', { class: 'acl-body' });
    const paint2 = () => {
      clear(body).append(
        sw('Включена', 'раз в 6 часов проверяет диск и удаляет файлы по правилу', r.enabled, (v) => { r.enabled = v; }),
        h('div', { class: 'acl-f' }, h('span', null, 'Какие файлы'), chips(KIND_L, r.kinds)),
        h('div', { class: 'acl-f' }, h('span', null, 'Где'), chips(TYPE_L, r.chat_types)),
        h('div', { class: 'acl-f' }, h('span', null, 'Старше'), sel(AGE_L, r.older_days, (v) => { r.older_days = v; again(); })),
        sw('Только когда диск заполняется', r.only_low ? `начнёт, когда свободно меньше ${r.low_pct}%, и остановится чуть выше` : 'удаляет всё подходящее при каждой проверке (не больше 20 ГБ за раз)', r.only_low, (v) => { r.only_low = v; }),
        r.only_low ? h('div', { class: 'acl-f' }, h('span', null, 'Порог свободного места'), sel([[10, '10%'], [15, '15%'], [20, '20%'], [30, '30%']], r.low_pct, (v) => { r.low_pct = v; again(); })) : null,
        prev);
    };
    paint2();
    clear(box).append(h('h2', null, icon('trash', 18), 'Автоочистка места'),
      h('p', { class: 'muted' }, `Освобождает диск сама: удаляет самые старые файлы, которые подходят под правило. Сообщения остаются, без вложения. Не трогает отмеченное администратором, закреплённое, «Диск» людей и стикеры. Сейчас свободно ${d.disk.total ? Math.round((d.disk.free / d.disk.total) * 100) : '?'}% (${fmtBytes(d.disk.free)}).`),
      body,
      d.last ? h('p', { class: 'muted' }, `Последний раз: ${fmtDT(d.last.at)} · удалено ${d.last.files} файлов, ${fmtBytes(d.last.bytes)}${d.last.forced ? ' (вручную)' : ''}`) : null,
      h('div', { class: 'toolbar' },
        h('button', { class: 'btn danger-o', type: 'button', onclick: async (e) => {
          const btn = e.currentTarget;   // after an await the event no longer has its target
          const p = (await get('/api/admin/autoclean')).preview;
          if (!p.files) { notify('Под правило ничего не подходит'); return; }
          if (!(await askConfirm(`Удалить сейчас до ${fmtBytes(Math.min(p.bytes, 20 * 1024 ** 3))} файлов (самые старые)? Это нельзя отменить. Сообщения останутся, без вложений.`, 'Очистить'))) return;
          btn.disabled = true;
          try { const x = await send('POST', '/api/admin/autoclean/run', { confirm: true }); notify(x.files ? `Удалено ${x.files} файлов, освобождено ${fmtBytes(x.bytes)}` : 'Нечего удалять'); } catch (x) { notify(errMsg(x)); }
          paint();
        } }, 'Очистить сейчас')));
  }
  await paint();
  return box;
}

async function viewServer() {
  const [sys, bk, st, sp] = await Promise.all([get('/api/admin/system'), get('/api/admin/backups'), get('/api/admin/storage').catch(() => null), get('/api/admin/speed').catch(() => null)]);
  const n = sys.now;
  const fmtUp = (s) => (s >= 86400 ? `${Math.floor(s / 86400)} д ${Math.floor((s % 86400) / 3600)} ч` : s >= 3600 ? `${Math.floor(s / 3600)} ч ${Math.floor((s % 3600) / 60)} мин` : `${Math.max(1, Math.floor(s / 60))} мин`);
  const used = n.disk_total ? Math.round(((n.disk_total - n.disk_free) / n.disk_total) * 100) : 0;
  const S = sys.series;
  const kpis = h('div', { class: 'kpis' },
    kpi('bolt', 'tone-gold', `${n.cpu}%`, 'Процессор', `${n.cpus} ядер · нагрузка ${n.load.join(' / ')}`),
    kpi('grid', 'tone-blue', `${n.mem}%`, 'Память', `процесс: ${fmtBytes(n.rss)} из ${fmtBytes(n.mem_total)}`),
    kpi('disk', used > 90 ? 'tone-red' : 'tone-green', fmtBytes(n.disk_free), 'Свободно на диске', `занято ${used}% из ${fmtBytes(n.disk_total)}`),
    kpi('list', 'tone-violet', fmtBytes(n.db_bytes), 'База данных', `файлы: ${fmtBytes(n.files_bytes)}`),
    kpi('trend', 'tone-green', fmtUp(n.uptime), 'Без перезапуска', `Node ${n.node}`));

  const names = { auto: 'авто', manual: 'вручную', 'pre-restore': 'перед восстановлением' };
  const rows = bk.backups.map((b) => h('tr', null,
    h('td', null, b.name), h('td', null, h('span', { class: 'pill' }, names[b.kind] || b.kind)),
    h('td', null, fmtBytes(b.size)), h('td', { class: 'ev-time' }, fmtDT(b.created_at)),
    h('td', null,
      h('a', { class: 'btn secondary', href: `/api/admin/backups/${encodeURIComponent(b.name)}` }, 'Скачать'), ' ',
      h('button', { class: 'btn secondary', type: 'button', title: 'Открыть копию отдельно и проверить: цела ли база, есть ли в ней данные и файлы', onclick: async (e) => {
        e.currentTarget.disabled = true;
        try { const v = (await send('POST', `/api/admin/backups/${encodeURIComponent(b.name)}/verify`, {})).verify; notify(v.ok ? `Копия в порядке.\nПользователей: ${v.counts.users}, чатов: ${v.counts.chats}, сообщений: ${v.counts.messages}, файлов: ${v.counts.files}.${v.files_missing === 0 ? '\nВсе файлы есть во внешней копии.' : ''}` : `Проблемы:\n${v.problems.join('\n')}`); viewServer().then(applyDynamicStyles); } catch (err) { notify(errMsg(err)); }
      } }, 'Проверить'), ' ',
      h('button', { class: 'btn secondary', type: 'button', onclick: async () => {
        if (!(await askConfirm(`Восстановить базу из «${b.name}»? Сервер перезапустится, изменения после этой копии будут потеряны (перед этим создаётся ещё одна копия).`))) return;
        try { await send('POST', `/api/admin/backups/${encodeURIComponent(b.name)}/restore`, { confirm: true }); notify('Перезапуск… обновите страницу через несколько секунд.'); } catch (e) { notify(errMsg(e)); }
      } }, 'Восстановить'), ' ',
      h('button', { class: 'btn danger', type: 'button', onclick: async () => { if ((await askConfirm('Удалить копию?'))) { await send('DELETE', `/api/admin/backups/${encodeURIComponent(b.name)}`); viewServer().then(applyDynamicStyles); } } }, 'Удалить'))));
  const make = h('button', { class: 'btn', type: 'button' }, 'Создать копию сейчас');
  make.onclick = async () => {
    make.disabled = true;
    try { await send('POST', '/api/admin/backups', {}); viewServer().then(applyDynamicStyles); } catch (e) { notify(errMsg(e)); make.disabled = false; }
  };

  const turn = n.turn || {};
  const turnPanel = h('div', { class: 'panel' }, h('h2', null, icon('phone', 18), 'Звонки: сквозное соединение (TURN)'),
    turn.configured
      ? h('p', null, h('span', { class: 'pill ok' }, 'подключён'), ` источник: ${turn.source === 'cloudflare' ? 'Cloudflare' : 'свой coturn'}. Звонки проходят даже через строгие мобильные сети.`)
      : h('p', null, h('span', { class: 'pill warn' }, 'не настроен'), ' Без TURN звонки (особенно видео) между мобильными сетями и за строгим NAT часто не соединяются. ',
        turn.error ? `Ошибка Cloudflare: ${turn.error}. ` : '',
        'Самый простой путь: Cloudflare → Realtime → TURN → создать ключ, затем указать CF_TURN_KEY_ID и CF_TURN_API_TOKEN в .env на NAS и перезапустить контейнер.'));
  // one glance: is everything fine?
  const age = bk.backups[0] ? Date.now() - bk.backups[0].created_at : Infinity;
  const fm = bk.files_mirror;
  const mark = (ok, warn) => h('span', { class: `pill ${ok ? 'ok' : warn ? 'warn' : 'bad'}` }, ok ? 'в порядке' : warn ? 'внимание' : 'проблема');
  const ago = (ms) => (ms === Infinity ? 'нет копий' : ms < 3600e3 ? `${Math.max(1, Math.round(ms / 60e3))} мин назад` : ms < 86400e3 ? `${Math.round(ms / 3600e3)} ч назад` : `${Math.round(ms / 86400e3)} д назад`);
  const healthRows = [
    ['Копия базы', mark(age < 8 * 3600e3, age < 36 * 3600e3), `последняя: ${ago(age)}`],
    ['Копия файлов пользователей', fm ? mark(!fm.error, false) : mark(false, true), fm ? (fm.error ? fm.error : `проверка ${ago(Date.now() - fm.at)}, добавлено: ${fm.copied} (${fmtBytes(fm.bytes)})`) : 'ещё не запускалась (первый запуск через минуту после старта)'],
    ['Место на диске', mark(used < 85, used < 93), `свободно ${fmtBytes(n.disk_free)} из ${fmtBytes(n.disk_total)}`],
    ['Звонки (TURN)', mark(!!(n.turn && n.turn.configured), false), n.turn && n.turn.configured ? 'подключён' : 'не настроен: видеозвонки через мобильные сети могут не соединяться'],
    ['Копия на другом диске', bk.mirror.configured ? mark(!bk.mirror.last || ((bk.mirror.last.dir || 'ok') === 'ok' && (bk.mirror.last.webdav || 'ok') === 'ok'), false) : mark(false, true), bk.mirror.configured ? mirrorLine(bk.mirror) : 'не настроена: копии лежат на том же диске, что и данные'],
    ['Проверка копии', bk.verify ? mark(bk.verify.ok, false) : mark(false, true), bk.verify ? `${bk.verify.name}, ${ago(Date.now() - bk.verify.at)}${bk.verify.ok ? ': цела' : `: ${bk.verify.problems.join('; ')}`}` : 'ещё не делалась (автоматически раз в сутки)'],
    ['Работа без перезапуска', mark(true, false), fmtUp(n.uptime)],
  ];
  const healthPanel = h('div', { class: 'panel' }, h('h2', null, icon('shield', 18), 'Состояние сервера'),
    h('div', { class: 'tablewrap' }, h('table', { class: 't health' }, h('tbody', null,
      ...healthRows.map(([name, pill, text]) => h('tr', null, h('td', null, name), h('td', null, pill), h('td', { class: 'muted' }, text)))))));
  const storagePanel = st ? h('div', { class: 'panel' }, h('h2', null, icon('disk', 18), 'Куда уходит место'),
    h('p', { class: 'muted' }, `Файлов: ${st.total.files}, ${fmtBytes(st.total.bytes)}${st.bridge.files ? `; из них из Телеграма: ${st.bridge.files} (${fmtBytes(st.bridge.bytes)})` : ''}. Только размеры, содержимое не открывается.`),
    st.dedup && (st.dedup.files || st.dedup.running) ? h('p', { class: 'muted' }, `Одинаковые файлы хранятся один раз: ${st.dedup.files} повторов заменено ссылками, вернулось ${fmtBytes(st.dedup.bytes)}${st.dedup.running ? ' (проверка идёт)' : ''}. Цифры выше считают каждый файл отдельно.`) : '',
    h('div', { class: 'grid2' },
      h('div', null, h('h3', null, 'По видам'),
        ...[['image', 'Фото'], ['video', 'Видео'], ['audio', 'Голос и аудио'], ['file', 'Файлы']].map(([k, label]) => {
          const x = st.kinds[k] || { files: 0, bytes: 0 };
          return h('div', { class: 'mtr wide' }, h('span', null, `${label} · ${x.files}`), h('i', null, h('u', { dataset: { w: String(st.total.bytes ? Math.max(x.bytes ? 2 : 0, Math.round((x.bytes / st.total.bytes) * 100)) : 0) } })), h('b', null, fmtBytes(x.bytes)));
        })),
      h('div', null, h('h3', null, 'По людям'),
        ...st.users.slice(0, 8).map((u) => {
          const top = st.users[0].bytes || 1;
          return h('div', { class: 'mtr wide' }, h('span', { class: 'ellipsis' }, `${u.name} · ${u.messages} сообщ.`), h('i', null, h('u', { dataset: { w: String(Math.max(u.bytes ? 2 : 0, Math.round((u.bytes / top) * 100))) } })), h('b', null, `${fmtBytes(u.bytes)}${u.quota ? ` / ${fmtBytes(u.quota)}` : ''}`));
        }))),
    h('h3', null, 'Самые тяжёлые чаты'),
    h('div', { class: 'tablewrap' }, h('table', { class: 't' }, h('thead', null, h('tr', null, ['Чат', 'Сообщений', 'Файлов', 'Размер'].map((x) => h('th', null, x)))),
      h('tbody', null, ...st.chats.map((c) => h('tr', null, h('td', null, c.title || `чат ${c.id}`, c.bridge ? [' ', h('span', { class: 'pill' }, 'Телеграм')] : ''), h('td', null, String(c.messages)), h('td', null, String(c.files)), h('td', null, fmtBytes(c.bytes)))))))) : null;
  const ms = (v) => (v === undefined ? '—' : v >= 1000 ? `${(v / 1000).toFixed(1)} с` : `${v < 10 ? v : Math.round(v)} мс`);
  const speedRow = (name, r) => h('tr', null, h('td', null, name), h('td', null, h('b', null, ms(r.p50))), h('td', null, ms(r.p90)), h('td', null, ms(r.p99)), h('td', { class: 'muted' }, String(r.n || 0)));
  const speedHead = (first) => h('thead', null, h('tr', null, [first, 'Обычно', '9 из 10 быстрее', '99 из 100 быстрее', 'Замеров'].map((x) => h('th', null, x))));
  const speedPanel = sp ? h('div', { class: 'panel' }, h('h2', null, icon('bolt', 18), 'Скорость за сутки'),
    h('p', { class: 'muted' }, 'Сколько ждут люди: замеры с их телефонов и компьютеров. «Обычно» — половина случаев быстрее этого. Сохраняются только длительности и только до перезапуска сервера.'),
    h('div', { class: 'tablewrap' }, h('table', { class: 't' }, speedHead('Что ждут'), h('tbody', null, ...sp.client.map((r) => speedRow(r.label, r))))),
    sp.server.length ? [h('h3', null, 'Сколько из этого занимает сам сервер'),
      h('div', { class: 'tablewrap' }, h('table', { class: 't' }, speedHead('Запрос'), h('tbody', null, ...sp.server.map((r) => speedRow(r.route, r)))))] : '') : null;
  const integrity = await integrityPanel();
  const cleanPanel = await autocleanPanel().catch(() => null);
  setView(healthPanel, speedPanel, integrity, kpis, turnPanel, storagePanel, cleanPanel,
    h('div', { class: 'grid2' },
      h('div', { class: 'panel' }, h('h2', null, 'Процессор, % (последние сутки)'), spark(S.map((x) => x.cpu), { max: 100, unit: '%' })),
      h('div', { class: 'panel' }, h('h2', null, 'Память, %'), spark(S.map((x) => x.mem), { max: 100, unit: '%', color: '#3b82f6' }))),
    h('div', { class: 'grid2' },
      h('div', { class: 'panel' }, h('h2', null, 'Запросов в минуту'), spark(S.map((x) => x.req), { color: '#22c55e' })),
      h('div', { class: 'panel' }, h('h2', null, 'Подключений в реальном времени'), spark(S.map((x) => x.ws), { color: '#a855f7' }))),
    h('div', { class: 'panel' }, h('h2', null, icon('disk', 18), 'Резервные копии базы'),
      h('p', { class: 'muted' }, 'Копия базы (пользователи, чаты, сообщения) делается автоматически каждые 6 часов. Хранятся: десять последних, по одной на каждый из последних 14 дней, 8 недель и 12 месяцев, а сделанные вручную — 90 дней. Загруженные файлы копируются отдельно: копируются только новые, ничего не удаляется. Раз в сутки свежая копия сама проверяется.'),
      h('div', { class: 'toolbar' }, make),
      h('p', { class: 'muted' }, mirrorLine(bk.mirror)),
      h('div', { class: 'tablewrap' }, h('table', { class: 't' },
        h('thead', null, h('tr', null, ['Файл', 'Тип', 'Размер', 'Создана', ''].map((x) => h('th', null, x)))),
        h('tbody', null, rows.length ? rows : h('tr', null, h('td', { colSpan: 5, class: 'muted' }, 'Копий пока нет')))))));
}

// ---------------------------------------------------------------- abuse reports
async function viewReports() {
  let status = state.reportStatus || 'open';
  const holder = h('div');
  const draw = async () => {
    const r = await get(`/api/admin/reports?status=${status}`);
    clear(holder).append(h('div', { class: 'tablewrap' }, h('table', { class: 't' },
      h('thead', null, h('tr', null, ['Когда', 'Автор', 'Пожаловался', 'Сообщение', 'Причина', ''].map((x) => h('th', null, x)))),
      h('tbody', null, r.reports.length ? r.reports.map((x) => h('tr', null,
        h('td', { class: 'ev-time' }, fmtDT(x.created_at)),
        h('td', null, x.sender ? h('a', { href: '#', onclick: (e) => { e.preventDefault(); openUser(x.sender.id); } }, x.sender.name) : '—'),
        h('td', null, x.reporter ? x.reporter.name : '—'),
        h('td', null, x.snapshot || '—'),
        h('td', null, h('span', { class: 'pill' }, x.reason)),
        h('td', null, status === 'open' ? [
          h('button', { class: 'btn secondary', type: 'button', onclick: async () => { await send('POST', `/api/admin/reports/${x.id}/resolve`, { action: 'dismiss' }); draw(); } }, 'Отклонить'), ' ',
          h('button', { class: 'btn secondary', type: 'button', onclick: async () => { await send('POST', `/api/admin/reports/${x.id}/resolve`, { action: 'delete' }); draw(); } }, 'Удалить сообщение'), ' ',
          h('button', { class: 'btn danger', type: 'button', onclick: async () => { if ((await askConfirm('Заблокировать автора?'))) { await send('POST', `/api/admin/reports/${x.id}/resolve`, { action: 'ban' }); draw(); } } }, 'Заблокировать'),
        ] : h('span', { class: 'muted' }, { dismiss: 'отклонена', delete: 'сообщение удалено', ban: 'автор заблокирован' }[x.resolution] || x.resolution || ''))))
      : h('tr', null, h('td', { colSpan: 6, class: 'muted' }, status === 'open' ? 'Новых жалоб нет' : 'Обработанных жалоб нет'))))));
  };
  const open = h('button', { class: 'chip', type: 'button', 'aria-pressed': String(status === 'open'), onclick: () => { status = 'open'; state.reportStatus = status; open.setAttribute('aria-pressed', 'true'); done.setAttribute('aria-pressed', 'false'); draw(); } }, 'Новые');
  const done = h('button', { class: 'chip', type: 'button', 'aria-pressed': String(status === 'resolved'), onclick: () => { status = 'resolved'; state.reportStatus = status; open.setAttribute('aria-pressed', 'false'); done.setAttribute('aria-pressed', 'true'); draw(); } }, 'Обработанные');
  await draw();
  setView(h('div', { class: 'toolbar' }, open, done), h('div', { class: 'panel' }, holder));
}

// ---------------------------------------------------------------- call quality per user
async function viewQuality() {
  const r = await get('/api/admin/call-quality?days=30');
  const G = { good: ['ok', 'хорошо'], fair: ['', 'средне'], bad: ['warn', 'плохо'] };
  setView(h('div', { class: 'panel' }, h('h2', null, icon('phone', 18), 'Качество звонков за 30 дней'),
    h('p', { class: 'muted' }, 'Только технические показатели, без содержания звонков: задержка, потери пакетов, джиттер, переподключения.'),
    h('div', { class: 'tablewrap' }, h('table', { class: 't' },
      h('thead', null, h('tr', null, ['Пользователь', 'Оценка', 'Звонков', 'Минут', 'Задержка', 'Потери', 'Джиттер', 'Входящий', 'Переподкл.', 'Через TURN'].map((x) => h('th', null, x)))),
      h('tbody', null, r.users.length ? r.users.map((u) => h('tr', { class: 'click', onclick: () => u.user && openUser(u.user.id) },
        h('td', null, u.user ? u.user.name : '—'), h('td', null, h('span', { class: `pill ${G[u.grade][0]}` }, G[u.grade][1])),
        h('td', null, String(u.calls)), h('td', null, String(u.minutes)),
        h('td', null, u.rtt_ms === null ? '—' : `${u.rtt_ms} мс`), h('td', null, u.loss_pct === null ? '—' : `${u.loss_pct}%`),
        h('td', null, u.jitter_ms === null ? '—' : `${u.jitter_ms} мс`), h('td', null, u.kbps_in === null ? '—' : `${u.kbps_in} кбит/с`),
        h('td', null, String(u.reconnects)), h('td', null, `${u.relay_pct}%`)))
        : h('tr', null, h('td', { colSpan: 10, class: 'muted' }, 'Данных о звонках пока нет')))))));
}

// ---------------------------------------------------------------- shell
function startLive(fn, ms = 5000) {
  stopLive();
  state.live = setInterval(() => fn().catch(() => {}), ms);
}
function stopLive() {
  if (state.live) clearInterval(state.live);
  state.live = null;
}

const VIEWS = { admins: viewAdmins, overview: viewOverview, users: viewUsers, chats: viewChats, journal: viewJournal, trash: viewTrash, access: viewAccess, server: viewServer, quality: viewQuality, reports: viewReports };
/** Which right opens which part of the console. */
const TAB_RIGHT = { overview: ['overview'], users: ['users_view'], chats: ['chats_read'], trash: ['chats_read'], journal: ['journal'], access: ['access', 'bridge', 'maintenance', 'app_versions'], server: ['server'], quality: ['quality'], reports: ['reports'] };
const tabAllowed = (k) => (k === 'admins' ? state.owner : (TAB_RIGHT[k] || []).some(may));

const PRESETS = [
  ['Только смотреть', ['overview', 'users_view', 'journal', 'quality']],
  ['Модератор', ['overview', 'users_view', 'users_manage', 'users_block', 'reports', 'journal']],
  ['Техник', ['overview', 'server', 'quality']],
];

/** The main administrator gives each of the others exactly the rights they need. */
const READ_CHOICES = [['all', 'Всех'], ['except', 'Всех, кроме…'], ['only', 'Только этих…']];
const READ_HINT = {
  all: 'Открыта вся переписка, кроме вашей личной.',
  except: 'Закрыты все чаты этих людей: личные, а также группы и каналы, где они состоят или писали. Выгрузки и жалобы тоже закрыты.',
  only: 'Открыты только чаты этих людей, в том числе с теми, кого нет в списке, и группы, где они состоят. Пока список пуст, закрыто всё.',
};

async function viewAdmins() {
  const [{ admins, catalog }] = await Promise.all([get('/api/admin/admins'), loadDirectories()]);
  const ownerIds = new Set(admins.filter((a) => a.owner).map((a) => a.id));
  /** Whose conversations this administrator may read. Painted on its own, so typing in the search keeps its place. */
  function paintRead(a, box) {
    const saveRead = async (mode, people) => {
      try {
        const r = await send('PUT', `/api/admin/users/${a.id}/admin-read`, { mode, people });
        a.read = r.read;
        notify('Сохранено, действует сразу', 1800);
      } catch (e) { notify(errMsg(e)); }
      paintRead(a, box);
    };
    const listed = new Set(a.read.people.map((p) => p.id));
    const ids = [...listed];
    const found = h('div', { class: 'ud-chats' });
    const search = h('input', { class: 'as-input', type: 'search', placeholder: 'Имя, @username или телефон', 'aria-label': a.read.mode === 'only' ? 'Кого можно читать' : 'Кого нельзя читать', oninput: (e) => {
      const term = e.target.value.trim().toLowerCase();
      clear(found).append(...(term.length < 2 ? [] : [...state.users.values()]
        .filter((u) => u.id !== a.id && !ownerIds.has(u.id) && !listed.has(u.id) && !u.is_bot && [u.name, u.username, u.phone].some((x) => String(x || '').toLowerCase().includes(term))).slice(0, 8)
        .map((u) => h('div', { class: 'ud-chat find' }, h('span', { class: 'ud-cm' }, h('b', null, u.name), h('small', { class: 'muted' }, u.username ? `@${u.username}` : u.phone || '')),
          h('button', { class: 'btn small', type: 'button', onclick: () => saveRead(a.read.mode, [...ids, u.id]) }, 'Добавить')))));
    } });
    clear(box).append(
      h('b', null, 'Чью переписку можно читать'),
      h('div', { class: 'chips' }, READ_CHOICES.map(([mode, label]) => h('button', { class: 'chip', type: 'button', 'aria-pressed': String(a.read.mode === mode), onclick: () => { if (mode !== a.read.mode) saveRead(mode, []); } }, label))),
      h('small', { class: 'muted' }, READ_HINT[a.read.mode]),
      ...(a.read.mode === 'all' ? [] : [
        h('label', { class: 'as-search' }, h('span', { class: 'as-ico', 'aria-hidden': 'true' }, '⌕'), search),
        found,
        a.read.people.length
          ? h('div', { class: 'chips' }, a.read.people.map((p) => h('button', { class: 'chip', type: 'button', 'aria-label': `Убрать из списка: ${p.name}`, onclick: () => saveRead(a.read.mode, ids.filter((x) => x !== p.id)) }, `${p.name} ✕`)))
          : h('small', { class: 'muted' }, 'В списке пока никого нет'),
      ]));
  }
  const save = async (a, perms, box) => {
    try {
      const r = await send('PUT', `/api/admin/users/${a.id}/admin-perms`, { perms });
      a.perms = r.perms;
      paint(a, box);
      notify('Права сохранены', 1800);
    } catch (e) { notify(errMsg(e)); paint(a, box); }
  };
  function paint(a, box) {
    if (a.count) a.count.textContent = a.perms.length ? `прав: ${a.perms.length} из ${catalog.length}` : 'без прав';
    const reading = h('div', { class: 'aread' });
    if (a.perms.includes('chats_read')) paintRead(a, reading);
    clear(box).append(
      h('div', { class: 'at-row' }, h('span', { class: 'at-lab' }, 'Быстро:'),
        PRESETS.map(([label, list]) => h('button', { class: 'chip', type: 'button', onclick: () => save(a, list, box) }, label)),
        h('button', { class: 'chip reset', type: 'button', onclick: () => save(a, [], box) }, 'Снять все')),
      h('div', { class: 'aperm-list' }, catalog.map((p) => h('label', { class: `aperm${p.danger ? ' danger' : ''}` },
        h('input', { type: 'checkbox', checked: a.perms.includes(p.id), onchange: (e) => save(a, e.target.checked ? [...a.perms, p.id] : a.perms.filter((x) => x !== p.id && !catalog.find((c) => c.id === x)?.needs?.includes(p.id)), box) }),
        h('span', null, h('b', null, p.label), h('small', { class: 'muted' }, p.hint))))),
      ...(a.perms.includes('chats_read') ? [reading] : []));
  }
  const card = (a) => {
    const rights = h('div', { class: 'aperm-box' });
    a.count = a.owner ? null : h('span', { class: 'aperm-count' });
    if (!a.owner) paint(a, rights);
    // on a phone the administrators are a list of names: a tap opens the rights of one, the others fold, so there is no endless scrolling
    const phone = matchMedia('(max-width: 860px)').matches;
    const card = h('details', { class: 'panel aperm-card', open: !phone },
      h('summary', { class: 'at-row aperm-head' },
        h('h2', null, a.name), a.username ? h('span', { class: 'muted' }, `@${a.username}`) : null,
        a.owner ? h('span', { class: 'pill ok' }, 'главный админ') : a.online ? h('span', { class: 'pill ok' }, 'в сети') : null,
        h('span', { class: 'ud-sp' }), a.count, h('span', { class: 'aperm-arrow', 'aria-hidden': 'true' }, '▾')),
      a.owner ? h('p', { class: 'muted' }, 'Может всё и один выдаёт права. Только главный админ меняет вход в админку, назначает админов, восстанавливает и удаляет резервные копии. Его личную переписку другие админы не видят.') : rights,
      a.owner ? null : h('div', { class: 'aperm-foot' }, h('button', { class: 'btn secondary small', type: 'button', onclick: async () => {
        if (!await askConfirm(`Снять права администратора у ${a.name}?`)) return;
        try { await send('POST', `/api/admin/users/${a.id}/admin`, { is_admin: false }); viewAdmins(); } catch (e) { notify(errMsg(e)); }
      } }, 'Снять админа')));
    if (phone) card.addEventListener('toggle', () => {
      if (!card.open) return;
      for (const other of card.parentElement.querySelectorAll('.aperm-card[open]')) if (other !== card) other.open = false;
      card.scrollIntoView({ block: 'start', behavior: 'smooth' });
    });
    return card;
  };
  const results = h('div', { class: 'ud-chats' });
  const search = h('input', { class: 'as-input', type: 'search', placeholder: 'Имя, @username или телефон', 'aria-label': 'Кого назначить администратором', oninput: (e) => {
    const q2 = e.target.value.trim().toLowerCase();
    clear(results).append(...(q2.length < 2 ? [] : [...state.users.values()]
      .filter((u) => !u.is_admin && !u.is_bot && !u.banned && [u.name, u.username, u.phone].some((x) => String(x || '').toLowerCase().includes(q2))).slice(0, 8)
      .map((u) => h('div', { class: 'ud-chat find' }, h('span', { class: 'ud-cm' }, h('b', null, u.name), h('small', { class: 'muted' }, u.username ? `@${u.username}` : u.phone || '')),
        h('button', { class: 'btn small', type: 'button', onclick: async () => {
          try { await send('POST', `/api/admin/users/${u.id}/admin`, { is_admin: true }); notify(`${u.name} теперь администратор. Выберите права ниже`); viewAdmins(); } catch (e2) { notify(errMsg(e2)); }
        } }, 'Назначить')))));
  } });
  setView(
    h('section', { class: 'panel' }, h('h2', null, 'Новый администратор'),
      h('p', { class: 'muted' }, 'Новый администратор сначала не может ничего: вы сами отмечаете, что ему разрешено. Права действуют сразу, а все изменения записываются в журнал.'),
      h('label', { class: 'as-search' }, h('span', { class: 'as-ico', 'aria-hidden': 'true' }, '⌕'), search), results),
    ...admins.map(card));
}

const TABS = {
  overview: ['Обзор', 'grid', 'Состояние сервера и активность'],
  users: ['Пользователи', 'users', 'Все аккаунты, сессии и действия'],
  chats: ['Чаты и переписка', 'chat', 'Просмотр переписки, правок и удалённого'],
  trash: ['Корзина', 'trash', 'Удалённые сообщения: их можно вернуть'],
  journal: ['Журнал действий', 'list', 'Кто, что и когда сделал'],
  access: ['Доступ и рассылка', 'key', 'Регистрация, приглашения, сообщения всем'],
  server: ['Сервер и копии', 'disk', 'Нагрузка, диск и резервные копии'],
  quality: ['Качество звонков', 'phone', 'Показатели связи по пользователям'],
  reports: ['Жалобы', 'shield', 'Сообщения, на которые пожаловались пользователи'],
  admins: ['Администраторы', 'key', 'Кто что может: права выдаёт главный админ'],
};
/** The sections in categories: a category on top, its subsections under it. */
const GROUPS = [
  ['Обзор', 'grid', ['overview']],
  ['Люди', 'users', ['users', 'admins', 'reports']],
  ['Переписка', 'chat', ['chats', 'trash', 'journal']],
  ['Система', 'disk', ['server', 'access', 'quality']],
];
const groupOf = (tab) => GROUPS.find(([, , tabs]) => tabs.includes(tab));
/** On a phone: a swipe sideways goes to the next or the previous section, like the categories in the messenger. */
function addTabSwipe(target, order) {
  let sx = 0;
  let sy = 0;
  let t0 = 0;
  let on = false;
  // not where the finger moves something else: a slider, a player, a field, a dialog
  const hard = (el) => !!el.closest?.('input, textarea, select, audio, video, .avm, .alb, .adlg, [role=slider]');
  // a wide table scrolls sideways under the finger: when it did, the swipe was its own; when it did not (it is at its edge, or fits), the swipe changes the section
  const scrollerOf = (el) => {
    for (let e = el; e && e !== target; e = e.parentElement) {
      const o = getComputedStyle(e).overflowX;
      if ((o === 'auto' || o === 'scroll') && e.scrollWidth > e.clientWidth + 4) return e;
    }
    return null;
  };
  let sc = null;
  let sc0 = 0;
  target.addEventListener('touchstart', (e) => {
    on = e.touches.length === 1 && matchMedia('(max-width: 860px)').matches && /^#[/][a-z]+$/.test(location.hash || '#/overview')
      && e.touches[0].clientX > 28 && e.touches[0].clientX < innerWidth - 12 && !hard(e.target);
    if (!on) return;
    sx = e.touches[0].clientX;
    sy = e.touches[0].clientY;
    t0 = Date.now();
    sc = scrollerOf(e.target);
    sc0 = sc ? sc.scrollLeft : 0;
  }, { passive: true });
  target.addEventListener('touchend', (e) => {
    if (!on) return;
    on = false;
    const p = e.changedTouches[0];
    const dx = p.clientX - sx;
    const dy = p.clientY - sy;
    if (sc && Math.abs(sc.scrollLeft - sc0) > 2) return;
    if (Date.now() - t0 > 900 || Math.abs(dx) < 70 || Math.abs(dx) < Math.abs(dy) * 1.8) return;
    const list = order();
    const to = list[list.indexOf(state.tab) + (dx < 0 ? 1 : -1)];
    if (to) setTab(to);
  }, { passive: true });
}

let view;
let navEl;
let titleEl;
let subEl;

function showTab(tab, render = true) {
  state.tab = tab;
  navEl.querySelectorAll('button[data-tab]').forEach((b) => b.setAttribute('aria-current', String(b.dataset.tab === tab)));
  navEl.querySelectorAll('button[data-cat]').forEach((b) => b.setAttribute('aria-current', String(groupOf(tab)?.[0] === b.dataset.cat)));
  navEl.fillSubs?.(tab);
  titleEl.textContent = TABS[tab][0];
  subEl.textContent = TABS[tab][2];
  if (render) {
    // a section that takes a moment to load says so (the old screen would just stand there as if frozen)
    let done = false;
    const wait = setTimeout(() => { if (!done && state.tab === tab) setView(h('div', { class: 'panel muted', role: 'status' }, 'Загрузка…')); }, 150);
    return VIEWS[tab]().then(applyDynamicStyles).catch((e) => setView(h('div', { class: 'panel err' }, `Ошибка загрузки: ${e.message}`))).finally(() => { done = true; clearTimeout(wait); });
  }
  return undefined;
}

// ---------------------------------------------------------------- navigation: every screen has an address, so "Back" (the browser, the phone) steps out of it
const depth = () => history.state?.d ?? 0;
/** Open an address; the same one again only redraws it (after a change). */
function showNoRights() {
  setView(h('div', { class: 'panel' }, h('h2', null, 'Нет доступа'), h('p', { class: 'muted' }, 'На это у вас нет прав. Их выдаёт главный администратор.')));
}

// where the page was left (and its lists with their own scroll), so that "Back" returns to the same place and not to the top
const scrollMemo = new Map();
const SCROLL_LISTS = '.ud-chats, .achats, .tablewrap';
function rememberScroll() {
  try { scrollMemo.set(location.hash || '#/overview', { y: window.scrollY, lists: [...document.querySelectorAll(SCROLL_LISTS)].map((e) => e.scrollTop) }); } catch { /* nothing to keep */ }
}
function restoreScroll() {
  const at = scrollMemo.get(location.hash || '#/overview');
  if (!at || /^#\/chat\//.test(location.hash)) return;
  const put = () => { window.scrollTo(0, at.y); document.querySelectorAll(SCROLL_LISTS).forEach((e, i) => { if (at.lists[i]) e.scrollTop = at.lists[i]; }); };
  put();
  setTimeout(put, 250);   // what is drawn late (pictures, lists that load more) may have moved things
  setTimeout(put, 900);
}
function go(hash) {
  if (location.hash === hash) return route();
  rememberScroll();
  history.pushState({ d: depth() + 1 }, '', hash);
  return route();
}
async function route() {
  const hsh = location.hash || '#/overview';
  const u = /^#\/user\/(\d+)$/.exec(hsh);
  const c = /^#\/chat\/(\d+)(?:\/(\d+))?$/.exec(hsh);
  const co = /^#\/chats\/user\/(\d+)$/.exec(hsh);
  const t = /^#\/([a-z]+)$/.exec(hsh);
  document.documentElement.classList.toggle('adm-reading', !!c); // a phone shows a conversation without the heading (see admin2.css)
  try {
    if (u) await showUser(Number(u[1]));
    else if (co) await showChatsOf(Number(co[1]));
    else if (c) await showChat(Number(c[1]), c[2] ? Number(c[2]) : null);
    else {
      const first = Object.keys(TABS).find(tabAllowed);
      if (!first) { showNoRights(); return; }
      await showTab(t && TABS[t[1]] && tabAllowed(t[1]) ? t[1] : first);
    }
  } catch (e) {
    if (String(e.message) === '403') showNoRights(); else setView(h('div', { class: 'panel err' }, `Ошибка загрузки: ${e.message}`));
  }
}
window.addEventListener('popstate', () => { route().then(restoreScroll); });
const setTab = (tab) => go(`#/${tab}`);
const openUser = (id) => go(`#/user/${id}`);
const openChat = (id, focus) => go(`#/chat/${id}${focus ? `/${focus}` : ''}`);
function startRouting() {
  history.replaceState({ d: 0 }, '', location.hash || '#/overview');
  route();
}
/** "← Back": one step back through what was opened (the same as the browser's Back); a way to the list when this page was opened directly. */
function backCrumb(fallback, label) {
  const inside = depth() > 0;
  return h('div', { class: 'crumb' }, h('a', { href: '#', onclick: (e) => { e.preventDefault(); if (depth() > 0) history.back(); else go(fallback); } }, inside ? '← Назад' : label));
}

/** Administrator sign-in: login + password (no SMS code). */
function showLogin(note = '') {
  const login = h('input', { class: 'input', autocomplete: 'username', autocapitalize: 'none', spellcheck: false, placeholder: 'Логин', 'aria-label': 'Логин' });
  const pass = h('input', { class: 'input', type: 'password', autocomplete: 'current-password', placeholder: 'Пароль', 'aria-label': 'Пароль' });
  const err = h('div', { class: 'err', role: 'alert' });
  const go = h('button', { class: 'btn', type: 'submit' }, 'Войти');
  const help = h('div', { class: 'muted adm-forgot', hidden: true },
    h('p', null, 'Здесь нужен пароль админки (не обычный пароль мессенджера). Вместо логина админки можно ввести свой @логин.'),
    h('p', null, 'Если пароль админки забыт, новый задаётся только на самом сервере командой set-admin-login (см. scripts/set-admin-login.mjs). По почте или с этой страницы его не сбросить: это защита переписки.'));
  const forgot = h('button', { class: 'btn link', type: 'button', onclick: () => { help.hidden = !help.hidden; } }, 'Забыли пароль?');
  const form = h('form', { class: 'adm-login-card' },
    h('img', { src: '/icon.svg?v=2', alt: '', width: 64, height: 64 }),
    h('h1', null, 'Вход администратора'),
    note ? h('p', { class: 'muted' }, note) : h('p', { class: 'muted' }, 'Логин и пароль, заданные в консоли администратора.'),
    login, pass, err, go, forgot, help,
    h('a', { href: '/', class: 'muted' }, '← В мессенджер'));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    go.disabled = true;
    try {
      await send('POST', '/api/auth/admin-login', { login: login.value.trim(), password: pass.value });
      location.reload();
    } catch (x) {
      err.textContent = x.message === 'invalid_credentials' ? 'Неверный логин или пароль' : x.message === '429' || x.message === 'too_many_requests' ? 'Слишком много попыток. Подождите несколько минут.' : `Ошибка: ${x.message}`;
      go.disabled = false;
    }
  });
  clear(root).append(h('div', { class: 'adm-login' }, form));
  login.focus();
}

async function boot() {
  let me;
  const rightsReq = get('/api/admin/me').catch(() => null);   // asked together with who is signed in: one round trip less before the page appears
  try { me = (await get('/api/me')).user; } catch { me = null; }
  if (!me) { showLogin(); return; }
  if (!me.is_admin) {
    showLogin('Этот раздел только для супер-администратора. Войдите под учётной записью администратора.');
    return;
  }
  try {
    const rights = await rightsReq;
    if (!rights) throw new Error('older server');
    state.owner = rights.owner;
    state.meId = me.id;
    state.perms = new Set(rights.perms);
    state.readLimited = !!rights.read_limited;
    state.catalog = rights.catalog;
  } catch { /* an older server: everything is refused by it anyway */ }
  // on a computer: the whole tree in the side menu. On a phone: the categories in a row, the subsections of the open one under it
  const groups = GROUPS.map(([label, ico, tabs]) => ({ label, ico, tabs: tabs.filter(tabAllowed) })).filter((g) => g.tabs.length);
  const tabBtn = (k) => h('button', { type: 'button', dataset: { tab: k }, onclick: () => setTab(k) }, icon(TABS[k][1], 20), h('span', null, TABS[k][0]));
  const tree = h('div', { class: 'adm-tree' }, groups.map((g) => h('div', { class: 'adm-group' },
    g.tabs.length > 1 ? h('div', { class: 'adm-cat-label' }, g.label) : null, g.tabs.map(tabBtn))));
  const cats = h('div', { class: 'adm-cats' }, groups.map((g) => h('button', { type: 'button', dataset: { cat: g.label }, onclick: () => setTab(g.tabs.includes(state.tab) ? state.tab : g.tabs[0]) }, icon(g.ico, 20), h('span', null, g.label))));
  const subs = h('div', { class: 'adm-subrow' });
  navEl = h('nav', { class: 'adm-nav', 'aria-label': 'Разделы' }, tree, cats, subs);
  navEl.fillSubs = (tab) => {
    const g = groups.find((x) => x.tabs.includes(tab));
    clear(subs).append(...(g && g.tabs.length > 1 ? g.tabs.map((k) => h('button', { type: 'button', dataset: { sub: k }, 'aria-current': String(k === tab), onclick: () => setTab(k) }, TABS[k][0])) : []));
    subs.hidden = !subs.childElementCount;
  };
  titleEl = h('h1');
  subEl = h('p', { class: 'muted' });
  view = h('main', { class: 'adm-view' });
  // on a phone a table is a list of cards: every cell carries the title of its column (the CSS shows it); the cells are labelled again whenever the table is redrawn
  let labelTimer = 0;
  const labelTables = () => {
    labelTimer = 0;
    for (const table of view.querySelectorAll('table.t')) {
      const heads = [...(table.tHead?.rows[0]?.cells || [])].map((c) => c.textContent.trim());
      for (const tr of table.tBodies[0]?.rows || []) {
        if (tr.dataset.lbl === '1') continue;
        [...tr.cells].forEach((td, i) => { if (heads[i]) td.dataset.label = heads[i]; });
        tr.dataset.lbl = '1';
      }
    }
  };
  new MutationObserver(() => { if (!labelTimer && view.querySelector('table.t')) labelTimer = requestAnimationFrame(labelTables); }).observe(view, { childList: true, subtree: true });
  const clock = h('span', { class: 'adm-date muted' });
  const tick = () => { const s = new Date().toLocaleString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }); clock.textContent = s.charAt(0).toUpperCase() + s.slice(1); };
  tick(); setInterval(tick, 30000);
  clear(root).append(h('div', { class: 'adm-app' },
    h('aside', { class: 'adm-side' },
      h('a', { class: 'adm-brand', href: '/admin' }, h('img', { src: '/icon.svg?v=2', alt: '', width: 40, height: 40 }),
        h('span', null, h('b', null, 'Suhbat-dosh'), h('small', null, 'Администратор'))),
      navEl,
      h('div', { class: 'adm-grow' }),
      h('div', { class: 'adm-side-card' }, icon('key', 20), h('b', null, state.owner ? 'Доступ главного админа' : 'Доступ администратора'),
        h('span', null, 'Каждый просмотр переписки записывается в журнал.')),
      h('div', { class: 'adm-me' }, h('span', { class: 'av' }, initials(me.name)), h('span', null, h('b', null, me.name), h('small', null, state.owner ? 'Главный админ' : 'Администратор'))),
      h('a', { href: '/', class: 'btn secondary adm-back' }, icon('back', 18), 'В мессенджер')),
    h('div', { class: 'adm-main' },
      h('header', { class: 'adm-head' }, h('div', null, titleEl, subEl), h('div', { class: 'adm-head-r' }, clock)),
      view)));
  addTabSwipe(view, () => groups.flatMap((g) => g.tabs));
  startRouting();
}
boot();
