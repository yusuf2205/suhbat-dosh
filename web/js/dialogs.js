import { showQr } from './qr.js';
import { LIMITS, PRIVACY_VALUES } from '/shared/contracts.js';
import { normalizeForSearch, queryVariants } from '/shared/search-norm.js';
import { snapGet } from './snap.js';
import { h, clear, debounce, uuid } from './dom.js';
import { t, errText, LANGS, getLang } from './i18n.js';
import { S, fire, savePrefs, chatTitle, isMuted } from './state.js';
import { icon } from './icons.js';
import { api } from './net.js';
import { avatar, confirmDialog, fmtLastSeen, lightbox, matchLine, modal, popMenu, previewText, spokenPreview, toast } from './ui.js';
import { openFolders, quietSettings } from './extras.js';
import { refreshTopics, topicsOf } from './topics.js';
import { updatesSection } from './updates.js';
import { openMediaPanel, storageSection } from './viewer.js';
import { callSettingsSection, startCall } from './call.js';
import { hooksSection } from './hooks.js';

const fail = (e) => toast(errText(e.code));

// ---------------------------------------------------------------- people search (shared)
function userPicker({ onPick, exclude = new Set(), placeholder = t('new.search_ph') }) {
  const results = h('div', { role: 'list' });
  const hint = h('div', { class: 'muted', style: { padding: '6px 2px' } }, t('new.hint_min'));
  const input = h('input', { class: 'input', type: 'search', placeholder, 'aria-label': placeholder });
  const run = debounce(async () => {
    const term = input.value.trim();
    clear(results);
    hint.hidden = term.length >= 2;
    if (term.length < 2) return;
    try {
      const r = await api('GET', `/api/users/search?q=${encodeURIComponent(term)}`);
      if (input.value.trim() !== term) return;
      const users = r.users.filter((u) => !exclude.has(u.id));
      if (!users.length) results.append(h('div', { class: 'empty' }, t('list.nothing')));
      for (const u of users) {
        results.append(h('button', { class: 'list-item clickable', type: 'button', role: 'listitem', onclick: () => onPick(u) },
          avatar(u, 'sm'), h('span', { class: 'grow' }, h('b', null, u.name), h('br'), h('span', { class: 'muted' }, u.username ? `@${u.username}` : ''))));
      }
    } catch (e) { fail(e); }
  }, 300);
  input.addEventListener('input', run);
  return { el: h('div', null, input, hint, results), input };
}

async function openDirect(user) {
  try {
    if (await openSecretByDefault(user)) return;
    const r = await api('POST', '/api/chats/direct', { user_id: user.id });
    S.chats.set(r.chat.id, r.chat);
    fire('chats');
    fire('open-chat', r.chat.id);
  } catch (e) { fail(e); }
}

export function openNewChat() {
  const m = modal({ title: t('new.title'), body: [] });
  const picker = userPicker({ onPick: async (u) => { m.close(); await openDirect(u); } });
  m.setBody(picker.el, featureOn('bots') ? h('button', { class: 'btn secondary', type: 'button', style: { width: '100%', marginTop: '12px' }, onclick: () => { m.close(); openBotFather(); } }, `🤖 ${t('bots.father')}`) : null);
  picker.input.focus();
}

export function openNewGroup(type) {
  const chosen = new Map();
  const title = h('input', { class: 'input', placeholder: t('new.title_ph'), maxLength: LIMITS.TITLE_MAX, 'aria-label': t('new.title_ph') });
  const desc = h('textarea', { class: 'input', placeholder: t('new.desc_ph'), maxLength: LIMITS.DESCRIPTION_MAX, rows: 2, 'aria-label': t('new.desc_ph') });
  const chips = h('div', { class: 'sel-chips' });
  const err = h('div', { class: 'err', role: 'alert' });
  const redraw = () => {
    clear(chips).append([...chosen.values()].map((u) =>
      h('button', { class: 'chip', type: 'button', 'aria-label': `${u.name} ✕`, onclick: () => { chosen.delete(u.id); redraw(); } }, `${u.name} ✕`)));
  };
  const picker = userPicker({ onPick: (u) => { chosen.set(u.id, u); redraw(); } });
  const create = h('button', { class: 'btn', type: 'button' }, t('new.create'));
  const secure = h('input', { type: 'checkbox', id: 'new-e2e' });
  const secureRow = type === 'group' && e2eSupported()
    ? h('label', { class: 'focus-row', for: 'new-e2e' }, h('span', null, h('b', null, `🔒 ${t('e2e.create')}`), h('small', { class: 'muted' }, t('e2e.create_hint'))), secure) : null;
  const m = modal({
    title: type === 'channel' ? t('new.channel') : t('new.group'),
    body: [
      h('div', { class: 'field' }, title), h('div', { class: 'field' }, desc), ...(secureRow ? [secureRow] : []),
      h('h3', null, t('new.members')), chips, picker.el, err,
      h('div', { class: 'row', style: { justifyContent: 'flex-end', marginTop: '12px' } }, create),
    ],
  });
  create.onclick = async () => {
    err.textContent = '';
    if (!title.value.trim()) { err.textContent = t('new.title_ph'); title.focus(); return; }
    create.disabled = true;
    try {
      if (secure.checked) await registerDevice(); // the key of this device must exist before the group does
      const r = await api('POST', '/api/chats', {
        type, title: title.value.trim(), description: desc.value.trim(), member_ids: [...chosen.keys()], ...(secure.checked ? { e2e: true } : {}),
      });
      S.chats.set(r.chat.id, r.chat);
      if (r.chat.secret?.group) await syncGroup(r.chat);
      fire('chats');
      m.close();
      fire('open-chat', r.chat.id);
    } catch (e) {
      err.textContent = errText(e.code);
      create.disabled = false;
    }
  };
  title.focus();
}

// ---------------------------------------------------------------- settings
export { openSettings } from './settings.js';
import { formatBirthday, isBirthdayToday, photoGrid } from './settings.js';
import { openBotFather } from './bots.js';
import { featureOn } from './features.js';
import { e2eSupported, registerDevice, syncGroup } from './e2egroup.js';
import { safetyRow } from './safety.js';
import { aliasOf, animalAvatar, openAliasDialog } from './persona.js';
import { openSecretByDefault } from './secret.js';
import { adminNodes } from './chatadmin.js';

function shortUA(ua = '') {
  const br = /(Edg|Chrome|Firefox|Safari|OPR)\//.exec(ua)?.[1];
  const os = /(Windows|Android|iPhone|iPad|Mac OS X|Linux)/.exec(ua)?.[1];
  return [br === 'Edg' ? 'Edge' : br === 'OPR' ? 'Opera' : br, os].filter(Boolean).join(' · ') || ua.slice(0, 40);
}

// ---------------------------------------------------------------- chat info
export function openInfo(chatId) {
  const m = modal({ title: t('chat.info'), body: h('div', { class: 'empty' }, t('list.loading')) });
  return renderInfo(m, chatId);
}

/** target: { setBody(...nodes), close() } — a modal, or the docked info pane on wide screens. */
export async function renderInfo(m, chatId) {
  const draw = async () => {
    let data;
    try { data = await api('GET', `/api/chats/${chatId}`); } catch (e) { fail(e); m.close(); return; }
    const { chat, members } = data;
    S.chats.set(chat.id, chat);
    S.members.set(chat.id, members);
    members.forEach((x) => S.users.set(x.user.id, x.user));
    fire('chats');
    const isAdmin = chat.my_role === 'owner' || chat.my_role === 'admin';
    let counts = null;
    try { counts = await api('GET', `/api/chats/${chat.id}/media/counts`); } catch { /* optional */ }
    const nodes = [];
    const fromTg = chat.imported === 'tgbridge';   // a copy of a Telegram chat: invitations and join requests make no sense there
    if (chat.type === 'direct') {
      const p = chat.peer;
      const infoRow = (value, cap) => h('div', { class: 'sinfo' }, h('div', { class: 'sinfo-main' }, h('div', { class: 'sinfo-value' }, value), h('div', { class: 'sinfo-cap' }, cap)));
      nodes.push(h('div', { class: 'st-hero' }, zoomable(avatar(p, 'xl'), p.avatar), h('h3', null, p.name),
        h('div', { class: p.online ? 'accent' : 'muted' }, p.is_bot ? t('bots.label') : p.online ? t('chat.online') : p.last_seen ? fmtLastSeen(p.last_seen) : t('chat.last_seen_hidden'))));
      const rows = [];
      if (p.bio) rows.push(infoRow(p.bio, t('settings.bio')));
      if (p.birthday) rows.push(infoRow(`${isBirthdayToday(p.birthday) ? '\u{1F382} ' : ''}${formatBirthday(p.birthday)}`, t('st.birthday')));
      if (p.username) rows.push(infoRow(`@${p.username}`, t('settings.username')));
      if (p.status) rows.push(infoRow(p.status, t('settings.status')));
      if (rows.length) nodes.push(h('div', { class: 'sgroup' }, ...rows));
      if (!chat.saved && !p.is_bot && p.id !== S.me.id) nodes.push(h('div', { class: 'sgroup' }, safetyRow(p)));
      if (p.avatar) nodes.push(h('div', { class: 'sheading' }, t('st.album')), h('div', { class: 'sgroup album' }, photoGrid(p.id, false)));
    } else {
      const shownTitle = fromTg ? chat.title.replace(/^\u2708\uFE0F?\s*/, '') : chat.title;
      nodes.push(h('div', { class: 'st-hero group-hero' }, zoomable(avatar({ id: chat.id, avatar: chat.avatar, name: shownTitle }, 'xl'), chat.avatar),
        h('h3', null, shownTitle),
        fromTg ? h('span', { class: 'tg-pill' }, icon('telegram', 14), 'Telegram') : null,
        chat.description && !chat.tg && !String(chat.description).startsWith('tgb:') ? h('p', { class: 'muted' }, chat.description) : null,
        h('div', { class: 'muted' }, countLine(chat))));
      if (chat.tg) nodes.push(h('div', { class: 'sgroup' }, ...[chat.tg.username ? [`@${chat.tg.username}`, t('settings.username')] : null, chat.tg.phone ? [`+${chat.tg.phone}`, t('br.phone')] : null].filter(Boolean)
        .map(([v, cap]) => h('div', { class: 'sinfo' }, h('div', { class: 'sinfo-main' }, h('div', { class: 'sinfo-value' }, v), h('div', { class: 'sinfo-cap' }, cap))))));
      if (isAdmin) nodes.push(h('div', { class: 'info-edit' }, h('button', { class: 'btn secondary', type: 'button', onclick: () => editChat(chat, draw) }, icon('edit', 16), t('info.edit'))));
    }
    const act = (ico, label, onclick, extra = '') => h('button', { type: 'button', class: extra, onclick }, icon(ico, 22), h('span', null, label));
    const muted = isMuted(chat);
    const actions = [
      act(muted ? 'bell' : 'bell', muted ? t('ctx.unmute') : t('info.act_sound'), () => api('PATCH', `/api/chats/${chat.id}/me`, muted ? { muted: false, muted_until: 0 } : { muted: true, muted_until: 0 }).then(draw).catch(fail)),
    ];
    if (chat.type === 'direct' && !chat.saved) {
      actions.unshift(act('video', t('info.act_video'), () => { startCall(chat.id, true); }));
      actions.unshift(act('phone', t('info.act_call'), () => { startCall(chat.id, false); }));
    }
    if (chat.type === 'group') actions.push(act('users', t('al.title'), () => openAliasDialog(chat)));
    actions.push(act('grid', t('info.act_media'), () => openMediaPanel(chat.id)));
    nodes.push(h('div', { class: 'info-actions' }, actions));
    if (counts) {
      const rows = [['photos', 'image'], ['videos', 'video'], ['files', 'clip'], ['audio', 'mic'], ['voice', 'mic'], ['links', 'info']]
        .filter(([k]) => counts[k] > 0);
      if (rows.length) {
        nodes.push(h('div', { class: 'info-counts' }, rows.map(([k, ico]) => h('button', { type: 'button', onclick: () => openMediaPanel(chat.id) },
          icon(ico === 'image' ? 'grid' : ico, 20), h('span', null, h('b', null, String(counts[k])), ' ', t(`info.cnt_${k}`))))));
      }
    }

    if (chat.type === 'direct') {
      nodes.push(h('button', { class: `btn ${chat.blocked_by_me ? 'secondary' : 'danger'}`, type: 'button', onclick: async () => {
        await api(chat.blocked_by_me ? 'DELETE' : 'POST', `/api/blocks/${chat.peer.id}`).catch(fail);
        draw();
      } }, chat.blocked_by_me ? t('chat.unblock') : t('info.block')));
    } else {
      if (chat.my_role === 'owner' && !chat.secret && !chat.imported) {
        const pub = h('input', { type: 'checkbox', checked: !!chat.public });
        pub.addEventListener('change', async () => {
          try { const r = await api('POST', `/api/chats/${chat.id}/public`, { public: pub.checked }); S.chats.set(r.chat.id, r.chat); fire('chats'); } catch (e) { pub.checked = !pub.checked; fail(e); }
        });
        nodes.push(h('label', { class: 'focus-row' }, h('span', null, h('b', null, t('dir.make_public')), h('small', { class: 'muted' }, t('dir.make_public_hint'))), pub));
      }
      if (isAdmin && !fromTg) nodes.push(...adminNodes(chat, draw));
      if (isAdmin && !fromTg && chat.invite_code) {
        const link = `${location.origin}/#/join/${chat.invite_code}`;
        nodes.push(h('h3', null, t('info.invite')), h('div', { class: 'invite' }, link),
          h('div', { class: 'row', style: { marginTop: '8px' } },
            h('button', { class: 'btn secondary', type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(link); toast(t('info.copied')); } catch { /* ignore */ } } }, t('info.copy')),
            h('button', { class: 'btn secondary', type: 'button', onclick: () => showQr(chat.title || t('info.invite'), link) }, t('qr.show')),
            h('button', { class: 'btn link', type: 'button', onclick: async () => { await api('POST', `/api/chats/${chat.id}/invite/reset`).catch(fail); draw(); } }, t('info.reset'))));
      }
      if (isAdmin && !fromTg && !chat.e2e && ['group', 'channel'].includes(chat.type)) nodes.push(hooksSection(chat));
      if (isAdmin && !fromTg) {
        const picker = userPicker({
          exclude: new Set(members.map((x) => x.user.id)),
          onPick: async (u) => { await api('POST', `/api/chats/${chat.id}/members`, { user_id: u.id }).catch(fail); draw(); },
        });
        nodes.push(h('h3', null, t('info.add')), picker.el);
      }
      nodes.push(h('h3', null, `${t('info.members')} (${members.filter((x) => !x.banned).length})`));
      for (const mem of members) nodes.push(memberRow(chat, mem, draw));
      if (!(chat.imported === 'tgbridge' && !S.me.is_admin)) nodes.push(h('div', { style: { marginTop: '16px' } }, h('button', { class: 'btn danger', type: 'button', onclick: async () => {
        if (!(await confirmDialog(t('info.leave_confirm'), { okLabel: t('info.leave'), danger: true }))) return;
        await api('DELETE', `/api/chats/${chat.id}/members/${S.me.id}`).catch(fail);
        S.chats.delete(chat.id);
        fire('chat-removed', chat.id);
        m.close();
      } }, t('info.leave'))));
    }
    m.setBody(nodes);
  };
  draw();
}

/** A profile picture opens full size on a tap. */
function zoomable(el, src) {
  if (!src) return el;
  return h('button', { class: 'st-hero-photo', type: 'button', 'aria-label': t('info.photo'), onclick: () => lightbox(src) }, el);
}

/** "1 участник", "3 участника", "5 участников" (Russian forms; Uzbek has none). */
function countLine(chat) {
  const n = chat.members_count;
  if (getLang() !== 'ru') return `${n} ${chat.type === 'channel' ? t('chat.subscribers') : t('chat.members')}`;
  const forms = chat.type === 'channel' ? { one: 'подписчик', few: 'подписчика', many: 'подписчиков', other: 'подписчика' } : { one: 'участник', few: 'участника', many: 'участников', other: 'участника' };
  return `${n} ${forms[new Intl.PluralRules('ru').select(n)]}`;
}

function memberRow(chat, mem, redraw) {
  const u = mem.user;
  const me = chat.my_role;
  const tags = [];
  if (mem.role === 'owner') tags.push(h('span', { class: 'tag' }, t('info.owner')));
  if (mem.role === 'admin') tags.push(h('span', { class: 'tag' }, t('info.admin')));
  if (mem.banned) tags.push(h('span', { class: 'tag' }, t('info.banned')));
  if (!mem.can_send && mem.role === 'member' && !mem.banned) tags.push(h('span', { class: 'tag' }, t('info.restricted')));
  const canManage = u.id !== S.me.id && mem.role !== 'owner' && (me === 'owner' || (me === 'admin' && mem.role === 'member'));
  const al = aliasOf(chat, u.id);
  const boss = chat.my_role === 'owner' || chat.my_role === 'admin';
  const row = h('div', { class: 'list-item' }, al ? animalAvatar(al.a, 'sm') : avatar(u, 'sm'),
    h('span', { class: 'grow' }, h('b', null, al ? al.n : u.name), al && (boss || u.id === S.me.id) ? h('small', { class: 'muted' }, ` · ${u.name}`) : null, ' ', tags, h('br'), h('span', { class: 'muted' }, u.username && (!al || boss || u.id === S.me.id) ? `@${u.username}` : '')));
  if (canManage) {
    const btn = h('button', { class: 'icon-btn', type: 'button', 'aria-label': u.name, 'aria-haspopup': 'menu' }, '⋯');
    btn.onclick = () => {
      const call = (method, url, body) => api(method, url, body).then(redraw, fail);
      const base = `/api/chats/${chat.id}/members/${u.id}`;
      const items = [];
      if (mem.banned) {
        items.push({ label: t('info.unban'), onClick: () => call('PATCH', base, { banned: false }) });
      } else {
        if (me === 'owner') {
          items.push({ label: mem.role === 'admin' ? t('info.remove_admin') : t('info.make_admin'), onClick: () => call('PATCH', base, { role: mem.role === 'admin' ? 'member' : 'admin' }) });
        }
        if (chat.type === 'group') {
          items.push({ label: mem.can_send ? t('info.restrict') : t('info.allow'), onClick: () => call('PATCH', base, { can_send: !mem.can_send }) });
        }
        items.push({ label: t('info.kick'), danger: true, onClick: () => call('DELETE', base) });
        items.push({ label: t('info.ban'), danger: true, onClick: () => call('DELETE', `${base}?ban=1`) });
      }
      popMenu(btn, items);
    };
    row.append(btn);
  }
  return row;
}

function editChat(chat, redraw) {
  const title = h('input', { class: 'input', value: chat.title, maxLength: LIMITS.TITLE_MAX });
  const desc = h('textarea', { class: 'input', rows: 3, maxLength: LIMITS.DESCRIPTION_MAX }, chat.description);
  const m = modal({
    title: t('info.edit'),
    body: [h('div', { class: 'field' }, title), h('div', { class: 'field' }, desc),
      h('button', { class: 'btn', type: 'button', onclick: async () => {
        try { await api('PATCH', `/api/chats/${chat.id}`, { title: title.value, description: desc.value }); m.close(); redraw(); } catch (e) { fail(e); }
      } }, t('settings.save'))],
  });
}

// ---------------------------------------------------------------- in-chat search / forward / join
export function openChatSearch(chatId, preset = '') {
  const results = h('div', { role: 'list' });
  // the calendar: a chosen day and the conversation opens at its first message
  const calendar = () => {
    const day = h('input', { class: 'input', type: 'date', max: new Date().toISOString().slice(0, 10), 'aria-label': t('chat.search_date') });
    day.addEventListener('change', async () => {
      if (!day.value) return;
      try {
        const r = await api('GET', `/api/chats/${chatId}/day?ts=${new Date(`${day.value}T00:00:00`).getTime()}`);
        m.close();
        if (!r.same_day) toast(t('chat.search_date_none'));
        fire('jump', { chatId, msgId: r.id });
      } catch (e) { if (e.status === 404) toast(t('list.nothing')); else fail(e); }
    });
    return h('label', { class: 'row', style: { gap: '8px', alignItems: 'center' } }, h('span', null, `\u{1F4C5} ${t('chat.search_date')}`), day);
  };
  const input = h('input', { class: 'input', type: 'search', placeholder: t('chat.search_ph'), 'aria-label': t('chat.search_ph') });
  // by meaning: the messages that say the same in other words (only where the server has the search by meaning)
  const meaning = S.cfg?.semantic ? h('input', { type: 'checkbox', id: 'cs-meaning' }) : null;
  const m = modal({ title: t('chat.search'), body: [input, meaning ? h('label', { class: 'row', for: 'cs-meaning' }, meaning, h('span', null, `\u2728 ${t('sem.toggle')}`), h('small', { class: 'muted' }, ` ${t('sem.hint')}`)) : null, calendar(), results] });
  let seq = 0;
  const line = (msg, term, sem) => h('button', { class: 'list-item clickable', type: 'button', role: 'listitem', onclick: () => { m.close(); fire('jump', { chatId, msgId: msg.id }); } },
    h('span', { class: 'grow' }, h('span', { class: 'muted' }, `${sem ? '\u2728 ' : ''}${S.users.get(msg.sender_id)?.name ?? msg.import_author ?? ''} \u00b7 ${new Date(msg.created_at).toLocaleString()}`), h('br'), sem ? spokenPreview(msg) : matchLine(msg, term)));
  /** The close ones in meaning, best first; what is far from the best is left out. */
  const byMeaning = async (term, mine) => {
    const sr = await api('GET', `/api/search/semantic?q=${encodeURIComponent(term)}&chat_id=${chatId}`);
    if (mine !== seq) return [];
    const best = sr.results[0]?.score || 0;
    return sr.results.filter((x) => x.score >= Math.max(0.8, best - 0.05)).map((x) => x.message);
  };
  const page = async (term, before) => {
    const mine = ++seq;
    if (meaning?.checked && term.length >= 3 && !before) {
      const found = await byMeaning(term, mine);
      if (mine !== seq) return;
      clear(results);
      if (!found.length) results.append(h('div', { class: 'empty' }, t('list.nothing')));
      for (const msg of found) results.append(line(msg, term, true));
      return;
    }
    let r;
    try { r = await api('GET', `/api/search/messages?q=${encodeURIComponent(term)}&chat_id=${chatId}${before ? `&before=${before}` : ''}`); } catch (e) {
      // no connection: the same search through what is kept on the device (the latest messages of the chat), in any alphabet
      if (e.status !== 0 && navigator.onLine !== false) throw e;
      const kept = ((await snapGet(`m:${S.me.id}:${chatId}`)) || []).filter((x) => x.kind === 'text' && x.text && typeof x.id === 'number');
      const want = queryVariants(term);
      const found = kept.filter((x) => { const n = normalizeForSearch(x.text); return want.some((w) => n.includes(w)); }).sort((a, b) => b.id - a.id);
      r = { messages: found.slice(0, 60), more: false };
      if (mine === seq && !before) toast(t('search.offline'));
    }
    if (mine !== seq) return;
    results.querySelector('.more')?.remove();
    if (!r.messages.length && !before) {
      // nothing by the words: the same by meaning, if it is there
      let near = [];
      if (S.cfg?.semantic && term.length >= 3) { try { near = await byMeaning(term, mine); } catch { /* no meaning search now */ } }
      if (mine !== seq) return;
      if (!near.length) results.append(h('div', { class: 'empty' }, t('list.nothing')));
      for (const msg of near) results.append(line(msg, term, true));
    }
    for (const msg of r.messages) results.append(line(msg, term, false));
    if (r.more) results.append(h('button', { class: 'btn secondary more', type: 'button', onclick: () => page(term, r.messages.at(-1).id).catch(fail) }, t('search.more')));
  };
  const run = debounce(async () => {
    const term = input.value.trim();
    clear(results);
    if (term.length < 2) return;
    try { await page(term, 0); } catch (e) { fail(e); }
  }, 250);
  input.addEventListener('input', run);
  meaning?.addEventListener('change', run);
  if (preset) { input.value = preset; input.dispatchEvent(new Event('input')); }
  input.focus();
}

/** Passing messages on: a card of what goes, a personal note, and several recipients at once. */
export function openForward(msgOrList) {
  const list = Array.isArray(msgOrList) ? msgOrList : [msgOrList];
  const picked = new Map();   // chat id -> chat
  const topicPick = new Map(); // chat id (a group with topics) -> the topic the message goes to (0 = General)
  const all = [...S.chats.values()].filter((c) => c.can_post).sort((a, b) => b.last_message_at - a.last_message_at);
  const first = list[0];
  const preview = h('div', { class: 'fwd-preview' },
    h('div', { class: 'fwd-preview-from' }, `\u21AA ${first.forward_from || S.users.get(first.sender_id)?.name || first.import_author || ''}`),
    h('div', { class: 'fwd-preview-text' }, previewText(first) || ' '),
    list.length > 1 ? h('div', { class: 'muted small' }, t('fwd.more', { n: list.length - 1 })) : null);
  const note = h('textarea', { class: 'input', rows: 2, maxLength: 500, placeholder: t('fwd.note_ph'), 'aria-label': t('fwd.note') });
  const find = h('input', { class: 'input', type: 'search', placeholder: t('fwd.find'), 'aria-label': t('fwd.find') });
  const chips = h('div', { class: 'fwd-chips' });
  const rows = h('div', { class: 'fwd-list' });
  const send = h('button', { class: 'btn', type: 'button', disabled: true }, t('fwd.send'));
  const nameOf = (c) => chatTitle(c);
  const face = (c) => avatar(c.type === 'direct' ? c.peer : { id: c.id, name: c.title, avatar: c.avatar }, 'sm');
  function paint() {
    const term = find.value.trim().toLowerCase();
    // a group with topics: once it is picked, its topics are shown under it and one of them is chosen (like in Telegram)
    const topicStrip = (c) => {
      const mine = c.my_role === 'owner' || c.my_role === 'admin';
      const list = topicsOf(c.id).filter((tp) => !tp.closed || mine);
      if (!list.length) return null;
      const cur = topicPick.get(c.id) ?? 0;
      return h('div', { class: 'fwd-topics', role: 'radiogroup', 'aria-label': t('fwd.topic') },
        h('div', { class: 'fwd-topics-h' }, t('fwd.topic')),
        h('div', { class: 'fwd-topics-grid' }, ...list.map((tp) => h('button', { class: `fwd-topic${tp.id === cur ? ' on' : ''}`, type: 'button', role: 'radio', 'aria-checked': String(tp.id === cur), onclick: () => { topicPick.set(c.id, tp.id); paint(); } },
          h('span', { class: 'fwd-topic-ico', 'aria-hidden': 'true' }, tp.id === 0 ? '#' : tp.emoji || '\u{1F4AC}'),
          h('span', { class: 'fwd-topic-name' }, tp.id === 0 ? t('topic.general') : tp.title),
          tp.id === cur ? h('span', { class: 'fwd-topic-ok', 'aria-hidden': 'true' }, '✓') : null))));
    };
    clear(rows).append(...all.filter((c) => !term || nameOf(c).toLowerCase().includes(term)).flatMap((c) => [h('button', {
      class: `fwd-row${picked.has(c.id) ? ' on' : ''}`, type: 'button', 'aria-pressed': picked.has(c.id) ? 'true' : 'false',
      onclick: () => {
        if (picked.has(c.id)) picked.delete(c.id);
        else {
          picked.set(c.id, c);
          if (c.forum) { if (!topicPick.has(c.id)) topicPick.set(c.id, S.topic.get(c.id) || 0); refreshTopics(c.id, true).then(() => paint()); }
        }
        paint();
      },
    }, face(c), h('span', { class: 'grow' }, nameOf(c)), h('span', { class: 'fwd-check', 'aria-hidden': 'true' }, picked.has(c.id) ? '\u2713' : '')),
    c.forum && picked.has(c.id) ? topicStrip(c) : null].filter(Boolean)));
    clear(chips).append(...[...picked.values()].map((c) => h('button', { class: 'fwd-chip', type: 'button', 'aria-label': `${nameOf(c)} \u2715`, onclick: () => { picked.delete(c.id); paint(); } }, nameOf(c), h('span', { 'aria-hidden': 'true' }, ' \u2715'))));
    send.disabled = picked.size === 0;
    send.textContent = picked.size ? `${t('fwd.send')} \u00B7 ${picked.size}` : t('fwd.send');
  }
  const m = modal({ title: t('fwd.title'), className: 'fwd-modal', body: [preview, find, chips, rows, note, send] });
  find.addEventListener('input', paint);
  send.addEventListener('click', async () => {
    send.disabled = true;
    const text = note.value.trim();
    let failed = 0;
    // pictures of one album stay one album where they are passed on
    const album = list.length > 1 && list[0].album && list.every((x) => x.album === list[0].album) ? `f${uuid()}` : null;
    for (const c of picked.values()) {
      try {
        // the note goes with the first message of each chat
        const opts = c.forum ? { headers: { 'x-topic': String(topicPick.get(c.id) || 0) } } : {};
        for (const [i, msg] of list.entries()) await api('POST', `/api/chats/${c.id}/messages`, { forward_of: msg.id, client_id: uuid(), ...(album ? { album } : {}), ...(i === 0 && text ? { note: text } : {}) }, opts);
      } catch (e) { failed += 1; fail(e); }
    }
    if (failed < picked.size) toast(t('msg.forwarded'));
    m.close();
  });
  paint();
}

export async function openJoin(code) {
  try {
    const r = await api('GET', `/api/invite/${encodeURIComponent(code)}`);
    const c = r.chat;
    const m = modal({
      title: t('join.title'),
      body: h('div', { style: { textAlign: 'center' } },
        h('div', { style: { display: 'inline-block' } }, avatar({ id: c.id, name: c.title, avatar: c.avatar }, 'lg')),
        h('h2', null, c.title), c.description ? h('p', { class: 'muted' }, c.description) : null,
        h('p', { class: 'muted' }, t('common.members_n', { n: c.members_count })),
        r.banned ? h('div', { class: 'err' }, errText('user_banned'))
          : r.already_member ? h('button', { class: 'btn', type: 'button', onclick: () => { m.close(); fire('open-chat', c.id); } }, t('join.already'))
            : r.requested ? h('p', { class: 'muted' }, t('requests.sent'))
              : h('button', { class: 'btn', type: 'button', onclick: async () => {
              try {
                const j = await api('POST', `/api/invite/${encodeURIComponent(code)}/join`);
                if (j.pending) { m.close(); toast(t('requests.sent'), 6000); return; }
                S.chats.set(j.chat.id, j.chat);
                fire('chats');
                m.close();
                fire('open-chat', j.chat.id);
              } catch (e) { fail(e); }
            } }, r.approval ? t('requests.ask') : t('join.join'))),
    });
  } catch {
    toast(t('join.invalid'));
  }
}

// Shown only inside the native apps (Android/iOS/desktop), which load this client from the user's own server.
function shellSection() {
  const ua = navigator.userAgent;
  if (!ua.includes('SuhbatShell/')) return [];
  const body = [h('h3', null, t('settings.server')), h('div', { class: 'muted', style: { marginBottom: '8px' } }, location.origin)];
  if (ua.includes('SuhbatShell/mobile')) {
    const home = /Android/i.test(ua) ? 'https://localhost/?change=1' : 'capacitor://localhost/?change=1';
    body.push(h('button', { class: 'btn secondary', type: 'button', onclick: () => { location.href = home; } }, t('settings.server_change')));
  } else {
    body.push(h('div', { class: 'muted' }, t('settings.server_hint')));
  }
  return body;
}
