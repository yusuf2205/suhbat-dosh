import { featureOn } from './features.js';
import { normalizeForSearch, queryVariants } from '/shared/search-norm.js';

/** A name has the typed words in any alphabet or layout: Sharif, Шариф and Ifhba find the same chat. */
const variantCache = { q: '', v: [] };
function nameHas(name, q) {
  if (!q) return true;
  const low = String(name || '').toLowerCase();
  if (low.includes(q)) return true;
  if (variantCache.q !== q) { variantCache.q = q; variantCache.v = queryVariants(q); }
  if (!variantCache.v.length) return false;
  const n = normalizeForSearch(low);
  return variantCache.v.some((v) => n.includes(v));
}
import { tgOnline } from './tgpresence.js';
import { notifyBar } from './notifybar.js';
import { justSwiped } from './swipe.js';
import { h, clear, debounce, hscroll, longPress } from './dom.js';
import { t, errText } from './i18n.js';
import { S, chatTitle, fire, isMuted, on } from './state.js';
import { api, outbox } from './net.js';
import { avatar, callLabel, confirmDialog, fmtListTime, matchLine, popMenu, previewText, toast } from './ui.js';
import { startCall } from './call.js';
import { icon } from './icons.js';
import { openInfo, openNewChat, openNewGroup, openSettings } from './dialogs.js';
import { openNearby } from './nearby.js';
import { openScanner } from './scanner.js';
import { openSaved, setView, barCatalog } from './rail.js';
import { barIds, openBarEditor } from './navbar.js';
import { openPhonebook, phonebookAvailable } from './phonebook.js';
import { folderPicker, openFolders, openGlobalSearch } from './extras.js';
import { groupCallOf } from './gcall.js';
import { openSecretByDefault } from './secret.js';
import { openBotFather } from './bots.js';
import { storiesBar } from './stories.js';

let el;
let listEl;
let netEl;
let searchInput;
let titleEl;
let greetEl;
let heroEl;
let compact = false;
let tabsEl;
let recentEl;
let wired = false;
let remote = { users: [], messages: [], loading: false, term: '' };

// ---- search like in Telegram: frequent contacts, recent, and tabs of what is found (chats, channels, photos, videos, files, links)
let searchOn = false;                 // the search field is in use (focused or has words)
let stab = 'chats';
const STAB_KIND = { photo: 'image', video: 'video', files: 'file', links: 'link' };
const STABS = ['chats', 'channels', 'photo', 'video', 'files', 'links'];
const recentKey = () => `suhbat.recentsearch.${S.me?.id}`;
function recentSearches() { try { return JSON.parse(localStorage.getItem(recentKey()) || '[]'); } catch { return []; } }
function saveRecents(list) { try { localStorage.setItem(recentKey(), JSON.stringify(list.slice(0, 12))); } catch { /* storage blocked */ } }
/** What was opened from the search is remembered (a chat by its id, a person by what is needed to show and open them). */
function rememberSearch(entry) {
  const key = entry.chat ? `c${entry.chat}` : `u${entry.user}`;
  saveRecents([{ ...entry, key }, ...recentSearches().filter((x) => x.key !== key)]);
}

const TABS = ['all', 'inbox', 'direct', 'group', 'channel'];

/** "Inbox": what wants an answer from you: unread chats that are not muted, chats where you were mentioned, chats with your open tasks. */
function inInbox(c) {
  if (c.archived) return false;
  if (S.taskCount?.chats?.includes(c.id)) return true;
  if (c.unread <= 0) return false;
  if (!isMuted(c)) return true;
  const me = S.me?.username;
  return !!me && new RegExp(`@${me}\\b`, 'i').test(c.last_message?.text || '');
}

const isPhone = () => window.matchMedia('(max-width: 600px)').matches;

/** The big header (greeting, search, stories) folds into a thin bar with the main buttons while the list is scrolled. */
function setCompact(v) {
  if (!heroEl) return;
  compact = v;
  heroEl.classList.toggle('compact', v || document.documentElement.classList.contains('compact-ui')); // the compact interface keeps the header folded
}

function onListScroll() {
  if (!isPhone() || !listEl || !heroEl) return;
  const top = listEl.scrollTop;
  if (!compact) {
    // fold only when the list is long enough to stay scrollable after the header has given its room back (no flicker)
    const gain = heroEl.querySelector('.hero-inner')?.offsetHeight || 0;
    const room = listEl.scrollHeight - listEl.clientHeight;
    if (top > 48 && room > gain + 80) setCompact(true);
  } else if (top <= 2) {
    setCompact(false);
  }
}

export function mount(sidebar) {
  el = sidebar;
  searchInput = h('input', {
    class: 'input', type: 'search', placeholder: t('search.chats'), 'aria-label': t('search.chats'),
    oninput: () => { S.query = searchInput.value.trim(); runRemote(); render(); },
  });
  titleEl = h('h2', { class: 'view-title' });
  const composeBtn = h('button', { class: 'icon-btn', type: 'button', 'aria-label': t('menu.new_chat'), 'aria-haspopup': 'menu' }, icon('compose', 24));
  composeBtn.classList.add('compose-btn');
  const composeMenu = (anchor) => popMenu(anchor, [
    { label: t('menu.new_group'), onClick: () => openNewGroup('group') },
    { label: t('menu.new_channel'), onClick: () => openNewGroup('channel') },
    { label: t('menu.new_chat'), onClick: openNewChat },
  ]);
  composeBtn.onclick = () => composeMenu(composeBtn);
  const fab = h('button', { class: 'fab', type: 'button', 'aria-label': t('menu.new_chat'), 'aria-haspopup': 'menu', onclick: () => composeMenu(fab) }, icon('compose', 24));
  // phone layout: the search field is hidden until the magnifier is tapped (more room for chats, like Telegram)
  const scanBtn = h('button', { class: 'icon-btn scan-head', type: 'button', 'aria-label': t('scan.title'), title: t('scan.title'), onclick: () => openScanner() }, icon('qr', 24));
  const pttBtn = h('button', { class: 'icon-btn ptt-head', type: 'button', 'aria-label': t('ptt.title'), title: t('ptt.title'), onclick: () => import('./ptt.js').then((x) => x.openPttAny()) }, icon('speaker', 24));
  const searchBtn = h('button', { class: 'icon-btn only-mobile', type: 'button', 'aria-label': t('search.chats'), onclick: () => { el.dataset.search = 'open'; setCompact(false); listEl.scrollTo({ top: 0 }); searchInput.focus(); } }, icon('search', 24));
  searchInput.addEventListener('focus', () => { setCompact(false); if (!searchOn) { searchOn = true; if (STAB_KIND[stab]) runRemote(); render(); } });
  searchInput.addEventListener('blur', () => {
    if (!searchInput.value && el) delete el.dataset.search;
    // a moment later: a tap on a row of the search panel must reach its row before the panel goes
    setTimeout(() => { if (!searchInput.value && document.activeElement !== searchInput && searchOn) { searchOn = false; stab = 'chats'; render(); } }, 250);
  });
  searchInput.addEventListener('keydown', (e) => { if (e.key === 'Escape') { searchInput.value = ''; S.query = ''; searchOn = false; stab = 'chats'; searchInput.blur(); render(); } });

  recentEl = h('div', { class: 'recent', hidden: true, 'aria-label': t('nav.messages') });
  tabsEl = h('div', { class: 'tabs', role: 'tablist' });
  hscroll(tabsEl);
  drawTabs();
  netEl = h('div', { class: 'netbar', role: 'status', hidden: true });
  listEl = h('div', { class: 'chatlist', role: 'list' });
  listEl.addEventListener('keydown', listKeys);
  listEl.addEventListener('scroll', onListScroll, { passive: true });

  const nav = h('nav', { class: 'bottomnav', 'aria-label': t('app.name') });
  navEl = nav;
  drawNav();
  holdToEdit(nav);

  greetEl = h('div', { class: 'greet' }, h('span', { class: 'greet-hi' }), h('b', { class: 'greet-main' }), h('span', { class: 'greet-sub' }));
  const searchBox = h('div', { class: 'search' }, icon('search', 18), searchInput);
  clear(el).append(
    (heroEl = h('div', { class: 'hero' },
    h('div', { class: 'side-head2' }, h('span', { class: 'brand-word' }, h('img', { class: 'brand-logo sm', src: '/icon.svg?v=2', alt: '', width: 32, height: 32 }), 'Suhbat-dosh'), titleEl, h('span', { class: 'grow' }), pttBtn, scanBtn, searchBtn, composeBtn),
    h('div', { class: 'hero-body' }, h('div', { class: 'hero-inner' }, greetEl, searchBox, featureOn('stories') ? storiesBar() : null)))),
    tabsEl, netEl, notifyBar(), listEl, nav, fab,
  );

  if (!wired) {
    wired = true;
    swipeTabs(listEl);
    on('chats', render);
    on('navbar', () => { drawNav(); render(); });
    on('tasks', render);
    on('folders', () => { drawTabs(); render(); });
    on('gcalls', render);
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') { e.preventDefault(); openGlobalSearch(); }
    });
    on('net', renderNet);
    on('outbox', renderNet);
    on('active', render);
    on('view', () => { setCompact(false); searchInput.value = ''; S.query = ''; remote = { users: [], messages: [], loading: false, term: '' }; render(); });
    on('focus-search', () => { searchInput?.focus(); searchInput?.select(); });
  }
  renderNet();
  render();
}

let navEl = null;
/** The bottom bar: the places the person has chosen (a long press on it opens the editor). */
export function drawNav() {
  if (!navEl) return;
  const cat = new Map(barCatalog().map((x) => [x.id, x]));
  const ids = barIds().filter((id) => cat.has(id));
  navEl.style.setProperty('--nb-n', String(ids.length));
  clear(navEl).append(...ids.map((id) => {
    const x = cat.get(id);
    const b = navBtn(x.ico, x.label, x.onclick, x.view);
    b.dataset.id = id;
    if (x.dot) b.classList.add('has-dot');
    return b;
  }));
  navEl.dataset.count = String(ids.length);
  navEl.querySelectorAll('button').forEach((b) => b.setAttribute('aria-current', String(b.dataset.view === S.view)));
}
function holdToEdit(nav) {
  let timer = 0; let sx = 0; let sy = 0;
  const stop = () => { clearTimeout(timer); timer = 0; };
  nav.addEventListener('pointerdown', (e) => {
    sx = e.clientX; sy = e.clientY; stop();
    timer = setTimeout(() => { timer = 0; nav.dataset.held = '1'; setTimeout(() => delete nav.dataset.held, 400); try { navigator.vibrate?.(15); } catch { /* none */ } openBarEditor(); }, 550);
  });
  nav.addEventListener('pointermove', (e) => { if (timer && Math.hypot(e.clientX - sx, e.clientY - sy) > 10) stop(); });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) nav.addEventListener(ev, stop);
  nav.addEventListener('click', (e) => { if (nav.dataset.held) { e.preventDefault(); e.stopPropagation(); } }, true);
  nav.addEventListener('contextmenu', (e) => e.preventDefault());
}

function navBtn(ico, label, onclick, view) {
  return h('button', { type: 'button', 'aria-label': label, dataset: { view: view || '' }, onclick },
    h('span', { class: 'nb-ico' }, icon(ico, 24), view === 'chats' ? h('span', { class: 'nb-badge', hidden: true }) : null),
    h('span', { class: 'nb-label' }, label));
}

export function renderNet() {
  if (!netEl) return;
  const queued = outbox.all().length;
  const parts = [];
  if (S.net === 'offline') parts.push(t('net.offline'));
  else if (S.net === 'connecting') parts.push(t('net.connecting'));
  if (queued) parts.push(t('net.queued', { n: queued }));
  netEl.hidden = parts.length === 0;
  netEl.textContent = parts.join(' · ');
  netEl.classList.toggle('offline', S.net === 'offline');
}

const runRemote = debounce(async () => {
  const term = S.query;
  const kind = searchOn && S.view === 'chats' ? STAB_KIND[stab] : undefined;
  if (term.length < 2 && !kind) {
    remote = { users: [], messages: [], loading: false, term };
    return render();
  }
  remote.loading = true;
  remote.term = term;
  render();
  try {
    const calls = [kind || term.length < 2 ? Promise.resolve({ users: [] }) : api('GET', `/api/users/search?q=${encodeURIComponent(term)}`)];
    if (S.view !== 'contacts') calls.push(api('GET', `/api/search/messages?q=${encodeURIComponent(term)}${kind ? `&type=${kind}` : ''}`));
    const [u, m] = await Promise.all(calls);
    if (S.query !== term) return;
    remote = { users: u.users, messages: m?.messages ?? [], loading: false, term };
  } catch {
    remote = { users: [], messages: [], loading: false, term };
  }
  render();
}, 300);

/** Swipe the list sideways: the next or the previous category (all, unread, personal, groups, channels, then the folders). */
function swipeTabs(target) {
  let sx = 0;
  let sy = 0;
  let t0 = 0;
  let on = false;
  target.addEventListener('touchstart', (e) => {
    on = e.touches.length === 1 && e.touches[0].clientX > 28 && e.touches[0].clientX < innerWidth - 12 && !tabsEl?.hidden; // the left edge is "back"
    if (!on) return;
    sx = e.touches[0].clientX;
    sy = e.touches[0].clientY;
    t0 = Date.now();
  }, { passive: true });
  target.addEventListener('touchend', (e) => {
    if (!on) return;
    on = false;
    const p = e.changedTouches[0];
    const dx = p.clientX - sx;
    const dy = p.clientY - sy;
    if (Date.now() - t0 > 700 || Math.abs(dx) < 70 || Math.abs(dx) < Math.abs(dy) * 1.8) return;
    const order = [...TABS, ...(S.folders || []).map((f) => `f:${f.id}`)];
    const at = order.indexOf(S.filter);
    const to = order[at + (dx < 0 ? 1 : -1)];
    if (at < 0 || !to) return;
    S.filter = to;
    render();
    target.animate([{ transform: `translateX(${dx < 0 ? 28 : -28}px)`, opacity: 0.35 }, { transform: 'none', opacity: 1 }], { duration: 200, easing: 'ease-out' });
  }, { passive: true });
}

/** Built-in filters followed by the user's folders. */
function drawTabs() {
  if (!tabsEl) return;
  clear(tabsEl);
  const add = (f, label) => tabsEl.append(h('button', {
    class: 'tab', type: 'button', role: 'tab', 'aria-selected': String(S.filter === f), dataset: { f },
    onclick: () => { S.filter = f; render(); },
  }, label));
  for (const f of TABS) add(f, t(`filter.${f}`));
  for (const f of S.folders || []) add(`f:${f.id}`, `${f.emoji ? `${f.emoji} ` : ''}${f.name}`);
  tabsEl.dataset.sel = '';
}

const RULE_TEST = {
  direct: (c) => kindOf(c) === 'direct' && !c.saved && !c.peer?.is_bot,
  groups: (c) => kindOf(c) === 'group',
  channels: (c) => kindOf(c) === 'channel',
  bots: (c) => c.type === 'direct' && !!c.peer?.is_bot,
  telegram: (c) => !!c.imported,
};
const RULE_SKIP = { muted: (c) => isMuted(c), read: (c) => c.unread <= 0, archived: (c) => !!c.archived };

/** A folder holds the chats picked by hand, and the chats that fit its rules (unless the rules leave them out). */
export function inFolder(f, c) {
  if (f.chat_ids.includes(c.id)) return true;
  const r = f.rules;
  if (!r?.include?.length) return false;
  return r.include.some((k) => RULE_TEST[k]?.(c)) && !(r.exclude || []).some((k) => RULE_SKIP[k]?.(c));
}

/** direct / group / channel; a copy of a Telegram chat counts as what it is in Telegram (all of them are groups here) */
function kindOf(c) {
  if (c.imported === 'tgbridge' && c.tg_kind) return c.tg_kind === 'user' ? 'direct' : c.tg_kind === 'channel' ? 'channel' : 'group';
  return c.type;
}

function passesFilter(c, filter = S.filter) {
  if (filter.startsWith('f:')) { const f = S.folders?.find((x) => `f:${x.id}` === filter); return !!f && inFolder(f, c); }
  switch (filter) {
    case 'unread': return c.unread > 0 || !!c.marked_unread;
    case 'inbox': return inInbox(c);
    case 'direct': return kindOf(c) === 'direct';
    case 'group': return kindOf(c) === 'group';
    case 'channel': return kindOf(c) === 'channel';
    default: return true;
  }
}

function lastLine(c) {
  if (c.draft && S.active !== c.id) {
    return [h('span', { class: 'draft' }, `${t('list.draft')}: `), c.draft];
  }
  const m = c.last_message;
  if (!m) return '';
  const mine = c.imported ? m.import_author === c.import_me : m.sender_id === S.me.id;
  const prefix = c.imported ? (mine ? `${t('chat.you')}: ` : `${m.import_author || ''}: `) : mine ? (c.type === 'channel' || c.saved ? '' : `${t('chat.you')}: `) : c.type !== 'direct' ? `${S.users.get(m.sender_id)?.name ?? ''}: ` : '';
  return `${prefix}${previewText(m)}`;
}

function listKeys(e) {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const items = [...listEl.querySelectorAll('.ci')];
  const i = items.indexOf(document.activeElement);
  if (i === -1) return;
  e.preventDefault();
  items[Math.max(0, Math.min(items.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))]?.focus();
}

function chatMenu(anchor, c) {
  popMenu(anchor, [
    { label: t('ctx.open'), onClick: () => fire('open-chat', c.id) },
    ...(c.unread <= 0 && !c.marked_unread ? [{ label: t('ctx.mark_unread'), onClick: () => api('PATCH', `/api/chats/${c.id}/me`, { marked_unread: true }).catch((e) => toast(errText(e.code))) }] : []),
    ...(c.unread > 0 || c.marked_unread ? [{ label: t('ctx.mark_read'), onClick: () => {   // up to the very last one: the message shown as the last may be an older one by id (the server limits it to the newest)
      api('POST', `/api/chats/${c.id}/read`, { message_id: 2147483647 }).catch(() => {});
    } }] : []),
    { label: isMuted(c) ? t('ctx.unmute') : t('ctx.mute'), onClick: () => api('PATCH', `/api/chats/${c.id}/me`, isMuted(c) ? { muted: false, muted_until: 0 } : { muted: true, muted_until: 0 }).catch((e) => toast(errText(e.code))) },
    { label: c.archived ? t('archive.remove') : t('archive.add'), onClick: () => api('PATCH', `/api/chats/${c.id}/me`, { archived: !c.archived }).catch((e) => toast(errText(e.code))) },
    { label: c.pinned_at ? t('ctx.unpin') : t('ctx.pin'), onClick: () => api('POST', `/api/chats/${c.id}/pin-chat`, { pinned: !c.pinned_at }).catch((e) => toast(errText(e.code))) },
    { label: t('ctx.folder'), onClick: () => folderPicker(anchor, c) },
    { label: t('ctx.info'), onClick: () => openInfo(c.id) },
    ...(c.saved || (c.imported === 'tgbridge' && !S.me.is_admin) ? [] : [{ label: c.type === 'direct' ? t('chat.delete') : t('info.leave'), danger: true, onClick: () => removeChat(c) }]),
  ]);
}

async function removeChat(c) {
  const direct = c.type === 'direct';
  if (!(await confirmDialog(t(direct ? 'chat.delete_confirm' : 'info.leave_confirm'), { okLabel: t(direct ? 'chat.delete' : 'info.leave'), danger: true }))) return;
  try {
    if (direct) await api('POST', `/api/chats/${c.id}/hide`);
    else await api('DELETE', `/api/chats/${c.id}/members/${S.me.id}`);
    S.chats.delete(c.id);
    S.msgs.delete(c.id);
    fire('chat-removed', c.id);
  } catch (e) { toast(errText(e.code)); }
}

function entityOf(c) {
  return c.type === 'direct' ? c.peer : { id: c.id, name: c.title, avatar: c.avatar, online: tgOnline(c) };
}

function item(c) {
  const badge = c.unread > 0 ? h('span', { class: `badge ${isMuted(c) ? 'muted' : ''}`, 'aria-label': `${c.unread}` }, c.unread > 99 ? '99+' : c.unread)
    : c.marked_unread ? h('span', { class: `badge dot ${isMuted(c) ? 'muted' : ''}`, 'aria-label': t('ctx.mark_unread') }) : null;
  const flags = [
    c.mentions > 0 ? h('span', { class: 'badge flag', title: t('mention.title'), 'aria-label': t('mention.title') }, '@') : null,
    c.reactions_unread > 0 ? h('span', { class: 'badge flag react', title: t('react.unread'), 'aria-label': t('react.unread') }, '\u2764') : null,
  ];
  const btn = h('button', {
    class: 'ci', type: 'button', role: 'listitem', 'aria-current': String(S.active === c.id), dataset: { chatId: c.id },
    onclick: () => { if (!justSwiped()) { if (searchOn || S.query) rememberSearch({ chat: c.id }); fire('open-chat', c.id); } },
    oncontextmenu: (e) => { e.preventDefault(); chatMenu(e.currentTarget, c); },
  },
  avatar(entityOf(c)),
  h('span', { class: 'ci-main' },
    h('span', { class: 'ci-top' }, h('span', { class: 'ci-title ellipsis' }, chatTitle(c), isMuted(c) ? h('span', { class: 'mute-ico', title: t('info.mute') }, ' 🔕') : null, c.pinned_at ? h('span', { class: 'pin-ico', title: t('ctx.pin') }, icon('pin', 14)) : null, groupCallOf(c.id) ? h('span', { class: 'live-call', title: t('gcall.in_progress') }, icon('phone', 14)) : null),
      h('span', { class: `ci-time${c.unread > 0 ? ' hot' : ''}` }, fmtListTime(c.last_message?.created_at ?? c.last_message_at))),
    h('span', { class: 'ci-bot' }, h('span', { class: 'ci-last ellipsis' }, lastLine(c)), ...flags, badge)));
  // a swipe now changes the category of the list (like Telegram); the menu of a chat opens on a long press
  longPress(btn, () => chatMenu(btn, c), { skip: null });
  return btn;
}

function personRow(u, onclick) {
  return h('button', { class: 'ci', type: 'button', role: 'listitem', onclick },
    avatar(u),
    h('span', { class: 'ci-main' }, h('span', { class: 'ci-title ellipsis' }, u.name),
      h('span', { class: 'ci-last ellipsis' }, u.username ? `@${u.username}` : u.status || '')));
}

async function openPerson(u) {
  try {
    if (await openSecretByDefault(u)) { S.view = 'chats'; fire('view'); return; }
    const r = await api('POST', '/api/chats/direct', { user_id: u.id });
    S.chats.set(r.chat.id, r.chat);
    searchInput.value = '';
    S.query = '';
    S.view = 'chats';
    fire('view');
    fire('open-chat', r.chat.id);
  } catch (e) { toast(errText(e.code)); }
}

function empty(emoji, title, hint, action) {
  return h('div', { class: 'empty' }, h('div', { class: 'empty-emoji' }, emoji), h('h3', null, title), hint ? h('p', null, hint) : null, action);
}

export function render() {
  if (!listEl) return;
  setCompact(compact);
  const view = S.view;
  titleEl.textContent = t(view === 'contacts' ? 'nav.contacts' : view === 'archive' ? 'nav.archive' : view === 'calls' ? 'nav.calls' : 'nav.messages');
  if (greetEl) {
    const hr = new Date().getHours();
    const unread = [...S.chats.values()].reduce((a, c) => a + (isMuted(c) || c.archived ? 0 : c.unread), 0);
    greetEl.querySelector('.greet-hi').textContent = t(hr < 5 ? 'greet.night' : hr < 12 ? 'greet.morning' : hr < 18 ? 'greet.day' : 'greet.evening');
    greetEl.querySelector('.greet-main').textContent = (S.me?.name || '').split(' ')[0];
    greetEl.querySelector('.greet-sub').textContent = unread ? t('greet.unread', { n: unread }) : t('greet.clear');
  }
  const ph = t(view === 'contacts' ? 'search.people' : 'search.chats');
  searchInput.placeholder = ph;
  searchInput.setAttribute('aria-label', ph);
  tabsEl.hidden = view === 'contacts' || view === 'calls';
  tabsEl.querySelectorAll('.tab').forEach((b) => {
    const on = b.dataset.f === S.filter;
    b.setAttribute('aria-selected', String(on));
    // chats with something new in this folder (not muted, not archived), shown on the tabs you are not looking at
    let badge = b.querySelector('.tab-n');
    const n = on || b.dataset.f === 'all' ? 0 : [...S.chats.values()].filter((c) => !c.archived && !isMuted(c) && c.unread > 0 && passesFilter(c, b.dataset.f)).length;
    if (n && !badge) b.append(badge = h('span', { class: 'tab-n' }));
    if (badge) { badge.textContent = n > 99 ? '99+' : String(n); badge.hidden = !n; }
    if (on && tabsEl.dataset.sel !== S.filter) {
      tabsEl.dataset.sel = S.filter;
      b.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    }
  });
  el.querySelectorAll('.bottomnav button').forEach((b) => b.setAttribute('aria-current', String(b.dataset.view === view)));
  const nb = el.querySelector('.nb-badge');
  if (nb) {
    const n = [...S.chats.values()].reduce((a, c) => a + (isMuted(c) || c.archived ? 0 : c.unread), 0);
    nb.hidden = n === 0;
    nb.textContent = n > 99 ? '99+' : String(n);
    try { if (n > 0) navigator.setAppBadge?.(n); else navigator.clearAppBadge?.(); } catch { /* not supported */ }
  }

  renderRecent();
  clear(listEl);
  const q = S.query.toLowerCase();

  if (view === 'calls') {
    renderCalls(q);
    return;
  }

  if (view === 'contacts') {
    const seen = new Map();
    for (const c of S.chats.values()) if (c.type === 'direct' && !c.saved && c.peer) seen.set(c.peer.id, c.peer);
    const people = [...seen.values()].filter((u) => !q || nameHas(`${u.name} ${u.username || ''}`, q))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (!q && phonebookAvailable()) listEl.append(h('button', { class: 'ci pb-entry', type: 'button', onclick: openPhonebook }, h('span', { class: 'pb-ico', 'aria-hidden': 'true' }, icon('users', 22)), h('span', { class: 'ci-main' }, h('span', { class: 'ci-title ellipsis' }, t('pb.title')), h('span', { class: 'ci-last ellipsis' }, t('pb.sub')))));
    for (const u of people) listEl.append(personRow(u, () => openPerson(u)));
    const known = new Set(people.map((u) => u.id));
    const others = remote.users.filter((u) => !known.has(u.id));
    if (others.length) {
      listEl.append(h('div', { class: 'section-title' }, t('list.people')));
      for (const u of others) listEl.append(personRow(u, () => openPerson(u)));
    }
    if (remote.loading) listEl.append(h('div', { class: 'empty' }, t('list.loading')));
    if (!people.length && !others.length && !remote.loading) {
      listEl.append(q ? h('div', { class: 'empty' }, t('list.nothing')) : empty('👥', t('contacts.empty'), t('contacts.empty_hint'),
        h('button', { class: 'btn', type: 'button', onclick: openNewChat }, t('menu.find'))));
    }
    return;
  }

  if (view === 'chats' && (searchOn || q) && renderSearch(q)) return;

  const wantArchived = view === 'archive';
  const chats = [...S.chats.values()].filter((c) => !c.saved && !!c.archived === wantArchived).filter((c) => passesFilter(c))
    .filter((c) => !q || nameHas(chatTitle(c), q))
    .sort((a, b) => ((b.pinned_at ? 1 : 0) - (a.pinned_at ? 1 : 0))
      || ((b.pinned_at || 0) - (a.pinned_at || 0))
      || (b.last_message?.created_at ?? b.last_message_at) - (a.last_message?.created_at ?? a.last_message_at));

  for (const c of chats) listEl.append(item(c));

  if (q.length >= 2 && !wantArchived) {
    if (remote.loading) listEl.append(h('div', { class: 'empty' }, t('list.loading')));
    if (remote.users.length) {
      listEl.append(h('div', { class: 'section-title' }, t('list.people')));
      for (const u of remote.users) listEl.append(personRow(u, () => { rememberSearch({ user: u.id, name: u.name, username: u.username || '', avatar: u.avatar || null }); openPerson(u); }));
    }
    if (remote.messages.length) {
      listEl.append(h('div', { class: 'section-title' }, t('list.messages')));
      for (const m of remote.messages) {
        const c = S.chats.get(m.chat_id);
        if (!c) continue;
        listEl.append(h('button', { class: 'ci', type: 'button', role: 'listitem', onclick: () => fire('jump', { chatId: c.id, msgId: m.id }) },
          avatar(entityOf(c)), h('span', { class: 'ci-main' }, h('span', { class: 'ci-title ellipsis' }, chatTitle(c)), h('span', { class: 'ci-last ellipsis' }, matchLine(m, S.query)))));
      }
    }
    if (!chats.length && !remote.users.length && !remote.messages.length && !remote.loading) listEl.append(h('div', { class: 'empty' }, t('list.nothing')));
    return;
  }

  if (!chats.length) {
    if (wantArchived) listEl.append(empty('🗄', t('archive.empty'), t('archive.empty_hint')));
    else if ([...S.chats.values()].some((c) => !c.saved && !c.archived)) listEl.append(h('div', { class: 'empty' }, t('list.nothing')));
    else listEl.append(empty('👋', t('list.empty'), t('list.empty_hint'), h('button', { class: 'btn', type: 'button', onclick: openNewChat }, t('menu.find'))));
  }
}

/** The tabs of the search; true when the panel drew everything itself, false when the ordinary results of the chats tab go on below the tabs. */
function renderSearch(q) {
  const bar = h('div', { class: 'stabs', role: 'tablist' }, ...STABS.map((k) => h('button', {
    class: 'stab', type: 'button', role: 'tab', 'aria-selected': String(stab === k),
    onmousedown: (e) => e.preventDefault(),   // the field keeps the focus, the panel stays
    onclick: () => { stab = k; if (STAB_KIND[k]) { remote = { users: [], messages: [], loading: true, term: S.query }; runRemote(); } render(); },
  }, t(`stab.${k}`))),
  // the filters (a person, kind of documents, a period): the full search opens with the words typed so far
  h('button', { class: 'stab-adv', type: 'button', onmousedown: (e) => e.preventDefault(), onclick: () => openGlobalSearch(S.query) }, `\u2699 ${t('gsearch.advanced')}`));
  hscroll(bar);
  listEl.append(bar);
  listEl.onmousedown = (e) => { if (searchOn && e.target.closest('.sp, .stabs')) e.preventDefault(); };
  if (STAB_KIND[stab]) {
    if (remote.loading) listEl.append(h('div', { class: 'empty' }, t('list.loading')));
    const rows = remote.messages.filter((m) => S.chats.get(m.chat_id));
    for (const m of rows) {
      const c = S.chats.get(m.chat_id);
      listEl.append(h('button', { class: 'ci', type: 'button', role: 'listitem', onclick: () => fire('jump', { chatId: c.id, msgId: m.id }) },
        avatar(entityOf(c)), h('span', { class: 'ci-main' },
          h('span', { class: 'ci-top' }, h('span', { class: 'ci-title ellipsis' }, chatTitle(c)), h('span', { class: 'ci-time' }, fmtListTime(m.created_at))),
          h('span', { class: 'ci-last ellipsis' }, stab === 'links' ? matchLine(m, S.query) : (m.file?.name || previewText(m))))));
    }
    if (!rows.length && !remote.loading) listEl.append(h('div', { class: 'empty' }, t('list.nothing')));
    return true;
  }
  if (stab === 'channels') {
    const found = [...S.chats.values()].filter((c) => !c.saved && kindOf(c) === 'channel' && (!q || nameHas(chatTitle(c), q)))
      .sort((a, b) => (b.last_message?.created_at ?? b.last_message_at) - (a.last_message?.created_at ?? a.last_message_at));
    for (const c of found) listEl.append(item(c));
    if (!found.length) listEl.append(h('div', { class: 'empty' }, t('list.nothing')));
    return true;
  }
  if (q) return false;   // the chats tab with words: chats, people and messages as before
  // nothing typed yet: what was opened from the search before
  const recents = recentSearches().filter((r) => (r.chat ? S.chats.has(r.chat) : true));
  if (recents.length) {
    listEl.append(h('div', { class: 'sp-head sp' }, h('span', null, t('search.recent')),
      h('button', { class: 'sp-link', type: 'button', onclick: () => { saveRecents([]); render(); } }, t('search.clear'))));
    for (const r of recents) {
      if (r.chat) { listEl.append(item(S.chats.get(r.chat))); continue; }
      const u = { id: r.user, name: r.name, username: r.username, avatar: r.avatar };
      listEl.append(personRow(u, () => { rememberSearch(r); openPerson(u); }));
    }
  }
  if (!recents.length) listEl.append(h('div', { class: 'empty' }, t('search.hint')));
  return true;
}

// ---- call history (Calls section)
let callsCache = { at: 0, items: [], loading: false };

async function loadCalls() {
  if (callsCache.loading) return;
  callsCache.loading = true;
  try {
    const r = await api('GET', '/api/calls');
    callsCache = { at: Date.now(), items: r.calls, loading: false };
  } catch {
    callsCache.loading = false;
  }
  if (S.view === 'calls') render();
}

on('call-state', () => { if (S.view === 'calls') loadCalls(); });

function renderCalls(q) {
  if (Date.now() - callsCache.at > 15000) loadCalls();
  const items = callsCache.items.filter((m) => {
    const c = S.chats.get(m.chat_id);
    return c && (!q || nameHas(chatTitle(c), q));
  });
  if (!items.length) {
    listEl.append(callsCache.loading
      ? h('div', { class: 'empty' }, t('list.loading'))
      : empty('📞', t('calls.empty'), t('calls.empty_hint')));
    return;
  }
  for (const m of items) {
    const c = S.chats.get(m.chat_id);
    const [status, flag] = String(m.text).split(':');
    const mine = m.sender_id === S.me.id;
    const bad = status === 'missed' && !mine;
    listEl.append(h('button', {
      class: 'ci', type: 'button', role: 'listitem', title: t('call.back'),
      onclick: () => startCall(c.id, flag === 'video'),
    },
    avatar(entityOf(c)),
    h('span', { class: 'ci-main' },
      h('span', { class: 'ci-top' }, h('span', { class: `ci-title ellipsis${bad ? ' bad' : ''}` }, chatTitle(c)), h('span', { class: 'ci-time' }, fmtListTime(m.created_at))),
      h('span', { class: 'ci-bot' }, h('span', { class: `ci-last ellipsis${bad ? ' bad' : ''}` }, callLabel(m, S.me.id)))),
    h('span', { class: 'call-ico' }, icon(flag === 'video' ? 'video' : 'phone', 20))));
  }
}

// strip of the most recent people (tap to open), like the stories row in the design
function renderRecent() {
  if (!recentEl) return;
  const chats = [...S.chats.values()]
    .filter((c) => c.type === 'direct' && !c.saved && !c.archived && c.peer)
    .sort((a, b) => (b.last_message?.created_at ?? b.last_message_at) - (a.last_message?.created_at ?? a.last_message_at))
    .slice(0, 8);
  const show = S.view === 'chats' && !S.query && S.filter === 'all' && chats.length >= 2;
  recentEl.hidden = !show;
  if (!show) return;
  clear(recentEl);
  for (const c of chats) {
    recentEl.append(h('button', { type: 'button', title: c.peer.name, onclick: () => fire('open-chat', c.id) },
      avatar(c.peer), h('b', null, c.peer.name.split(' ')[0])));
  }
}
