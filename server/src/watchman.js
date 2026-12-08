// "Дежурный": a built-in agent that watches what must not stop (the Telegram bridge, the linked accounts, the copies, the disks),
// writes to the main administrator only (in the messenger and, when signed in with the Telegram bot, there too), and does something only
// after a button is pressed. No AI: plain checks.
// Switched on with WATCHMAN=on.
import fs from 'node:fs';
import path from 'node:path';
import { q, tx } from './db.js';
import { EVENTS } from '../../shared/contracts.js';
import { config } from './config.js';
import { getSetting, setSetting } from './access.js';
import { bridgeAvailable, bridgeBackfill, bridgeConfigured, bridgeLiveAccounts, bridgeRestart, bridgeResync, bridgeSessionGone } from './bridge.js';
import { cleanMarkup, getHost, wireWatchmanCallbacks } from './bots.js';
import { counters, createBackup, filesMirror, listBackups, offsite } from './ops.js';
import { emit } from './realtime.js';
import { editTelegramMessage, getBotUsername, sendTelegramButtons, setTelegramCommands, telegramEnabled, wireTelegramWatchman } from './telegram.js';
import { serviceMessage } from './notify.js';
import { ADMIN_COMMANDS, RECONNECT, USER_COMMANDS, WATCHMAN_PHONE as PHONE } from './watchcommands.js';
import { audit, directKey, getMessage, getUser, memberIds, messageOut } from './service.js';
import { log, now, rateLimit } from './util.js';

const HOUR = 3600_000;
const GB = 1024 ** 3;
const enabled = () => process.env.WATCHMAN === 'on';
const every = () => Number(process.env.WATCHMAN_INTERVAL_MS) || 5 * 60_000;
const CONFIRM = 2;              // a problem is told only when two checks in a row see it
const REMIND = 24 * HOUR;       // still there (or declined): said again after a day

export function ensureWatchman() {
  let u = q.get('SELECT * FROM users WHERE phone = ?', PHONE);
  if (!u) {
    q.run('INSERT INTO users (phone, username, name, bio, last_seen, created_at, is_bot, bot_commands) VALUES (?,?,?,?,?,?,1,?)',
      PHONE, 'dezhurnybot', 'Дежурный', 'Следит за сервером и спрашивает разрешение', now(), now(), JSON.stringify(USER_COMMANDS));
    u = q.get('SELECT * FROM users WHERE phone = ?', PHONE);
  }
  if (u.bot_commands !== JSON.stringify(USER_COMMANDS)) {
    q.run('UPDATE users SET bot_commands = ? WHERE id = ?', JSON.stringify(USER_COMMANDS), u.id);
    u = q.get('SELECT * FROM users WHERE phone = ?', PHONE);
  }
  return u;
}

const owners = () => q.all('SELECT id FROM users WHERE admin_owner = 1 AND is_bot = 0 AND banned_at IS NULL').map((r) => r.id);
const isOwner = (id) => owners().includes(id);
const telegramOf = (uid) => (telegramEnabled() ? getUser(uid)?.telegram_id || null : null);

// ------------------------------------------------------------------ talking
function chatWith(userId) {
  const me = ensureWatchman();
  const key = directKey(me.id, userId);
  let chat = q.get('SELECT * FROM chats WHERE direct_key = ?', key);
  if (chat) return { chat, fresh: false };
  tx(() => {
    const r = q.run("INSERT INTO chats (type, direct_key, last_message_at, created_at) VALUES ('direct', ?, ?, ?)", key, now(), now());
    for (const uid of [me.id, userId]) q.run("INSERT INTO members (chat_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)", Number(r.lastInsertRowid), uid, now());
  });
  chat = q.get('SELECT * FROM chats WHERE direct_key = ?', key);
  return { chat, fresh: true };
}

const keyboard = (rows) => (rows?.length ? cleanMarkup({ inline_keyboard: rows }) : null);

function say(userId, text, rows = null) {
  const { chat, fresh } = chatWith(userId);
  const out = getHost().postMessage({ chat, user: ensureWatchman(), text: text.slice(0, 4000), markup: keyboard(rows) });
  if (fresh) getHost().pushChat?.(chat.id);
  return out.message.id;
}

/** Rewrites an earlier message (the buttons go away unless new ones are given). */
function rewrite(messageId, text, rows = null) {
  const m = getMessage(messageId);
  if (!m) return;
  q.run('UPDATE messages SET text = ?, markup = ?, edited_at = ? WHERE id = ?', text.slice(0, 4000), keyboard(rows), now(), m.id);
  emit(memberIds(m.chat_id), { type: EVENTS.MESSAGE_UPDATE, message: messageOut(getMessage(m.id)) });
}

// ------------------------------------------------------------------ looking
const load = () => { try { return JSON.parse(getSetting('watchman', '')) || {}; } catch { return {}; } };
const save = (s) => setSetting('watchman', JSON.stringify(s));
const nameOf = (uid) => getUser(uid)?.name || `ID ${uid}`;
const list = (ids) => ids.map((u) => `${nameOf(u)} (ID ${u})`).join(', ');
const ago = (t) => `${Math.max(1, Math.round((now() - t) / HOUR))} ч`;
const room = (dir) => { try { const s = fs.statfsSync(dir); return { free: s.bavail * s.bsize, total: s.blocks * s.bsize }; } catch { return null; } };
const low = (d) => d && d.total && (d.free < 20 * GB || d.free / d.total < 0.05);
const gb = (n) => `${(n / GB).toFixed(1)} ГБ`;

/** What the administrator may allow. Nothing here deletes anything or writes to people. */
const ACTIONS = {
  restart: { label: 'перезапустить мост', run: async () => { await bridgeRestart(); return 'Мост перезапускается, сохранённые подключения восстановятся сами.'; } },
  resync: { label: 'досинхронизировать', run: async (p) => each(p.users, bridgeResync, 'Синхронизация запущена') },
  backfill: { label: 'докачать историю', run: async (p) => each(p.users, bridgeBackfill, 'Копирование истории запущено') },
  backup: { label: 'сделать копию базы', run: async () => { await new Promise((r) => setTimeout(r, 400)); const b = await createBackup('manual'); return `Копия сделана: ${b.name} (${gb(b.size)}).`; } },
  remind: { label: 'напомнить ещё раз', run: async (p) => { await remind(p.users, true); return `Напоминание отправлено.\n${await delivery(p.users)}`; } },
  recheck: { label: 'проверить заново', run: null },   // looks again, changes nothing
};
const passive = (actions) => actions.every((a) => a === 'recheck' || a === 'remind');   // the agent cannot repair these itself

async function each(users, fn, done) {
  const ok = [];
  const bad = [];
  for (const u of users) { try { await fn(u); ok.push(u); } catch (e) { bad.push(`${nameOf(u)}: ${e.code || e.message}`); } }
  return [ok.length ? `${done}: ${list(ok)}.` : '', bad.length ? `Не получилось: ${bad.join('; ')}.` : ''].filter(Boolean).join('\n');
}

/** Every problem that exists right now: { key, text, actions: [], users: [] }. */
export async function look(state) {
  const found = [];
  const add = (key, text, actions = ['recheck'], users = []) => found.push({ key, text, actions, users });

  if (bridgeConfigured()) {
    const gone = [];
    let accounts = null;
    if (await bridgeAvailable()) { try { accounts = await bridgeLiveAccounts(); } catch { /* busy: reported below */ } }
    if (!accounts) add('bridge-down', 'Мост с Телеграмом не отвечает. Новые сообщения из Телеграма не приходят.');
    else {
      const linked = q.all('SELECT user_id FROM tg_bridge ORDER BY user_id').map((r) => r.user_id);
      const away = linked.filter((u) => !accounts[u]?.connected);
      // a session ended from the phone is not repaired by a restart: only the person can link again
      for (const u of away) { try { if (await bridgeSessionGone(u)) gone.push(u); } catch { /* busy: counted as not connected */ } }
      const off = away.filter((u) => !gone.includes(u));
      const running = linked.filter((u) => ['running', 'queued'].includes(accounts[u]?.progress?.state));
      if (off.length) {
        add(`offline:${off.join(',')}`, `Не синхронизируются аккаунты: ${list(off)}.${running.length ? `\n⚠️ Перезапуск прервёт копирование истории у: ${list(running)}.` : ''}`, ['restart'], off);
      }
      // a history copy that was going on and is not any more without having finished (a restart, an error)
      const copying = new Set(state.copying || []);
      for (const u of linked) {
        const st = accounts[u]?.progress?.state;
        if (st === 'running' || st === 'queued') copying.add(u);
        else if (st === 'done') copying.delete(u);
      }
      state.copying = [...copying].filter((u) => linked.includes(u));
      const stopped = state.copying.filter((u) => accounts[u]?.connected && !['running', 'queued'].includes(accounts[u]?.progress?.state));
      if (stopped.length) add(`copy:${stopped.join(',')}`, `Копирование истории прервалось и само не продолжится: ${list(stopped)}.`, ['backfill', 'resync'], stopped);
    }
    // chats of a person are kept but the link is gone: only the person can link again
    const lost = q.all(`SELECT DISTINCT t.user_id FROM tg_chats t JOIN users u ON u.id = t.user_id
      WHERE u.banned_at IS NULL AND NOT EXISTS (SELECT 1 FROM tg_bridge b WHERE b.user_id = t.user_id)
      AND NOT EXISTS (SELECT 1 FROM tg_denied d WHERE d.user_id = t.user_id) ORDER BY 1`).map((r) => r.user_id).concat(gone).sort((a, b) => a - b);
    if (lost.length) add(`lost:${lost.join(',')}`, `Телеграм отключён, нужно подключить заново по QR (это делает сам человек): ${list(lost)}.`, ['remind'], lost);
  }

  const newest = listBackups().find((b) => b.kind === 'auto' || b.kind === 'manual');
  const limit = Math.max(6, config.backupHours * 3) * HOUR;
  if (!newest || now() - newest.created_at > limit) {
    add('backup-stale', `${newest ? `Копия базы не делалась ${ago(newest.created_at)}.` : 'Нет ни одной копии базы.'}\nПока копия делается, сайт может замереть на минуту-две.`, ['backup']);
  }

  const o = offsite();
  if (o.configured) {
    if (!o.found) add('offsite-missing', 'Диск для вторых копий не найден (отключён или не смонтирован).');
    else {
      const d = room(o.dir) || room(path.dirname(o.dir));
      if (low(d)) add('offsite-full', `Диск для вторых копий почти заполнен: свободно ${gb(d.free)} из ${gb(d.total)}. Нужно освободить место или поставить диск больше.`);
      let last = 0;
      try { for (const n of fs.readdirSync(o.dir)) if (n.endsWith('.db')) last = Math.max(last, fs.statSync(path.join(o.dir, n)).mtimeMs); } catch { /* no folder yet */ }
      if (now() - last > 36 * HOUR) add('offsite-stale', last ? `Свежей копии базы на втором диске нет уже ${ago(last)}.` : 'На втором диске нет ни одной копии базы.');
    }
    if (filesMirror.last?.error) add('files-mirror', `Вторая копия файлов не пишется: ${String(filesMirror.last.error).slice(0, 200)}`);
  }

  // the status folder of the backup of the whole NAS, when it is mounted into the container
  const dir = process.env.WATCHMAN_NAS_BACKUP_DIR;
  if (dir && fs.existsSync(dir)) {
    let last = 0;
    try { last = Date.parse(fs.readFileSync(path.join(dir, 'last-success'), 'utf8').trim().split(/\s/)[0]) || 0; } catch { /* never succeeded */ }
    if (now() - last > 36 * HOUR) add('nas-backup', last ? `Общая резервная копия NAS не удавалась уже ${ago(last)}.` : 'Общая резервная копия NAS ни разу не удалась.');
  }

  for (const [key, label, where] of [['disk-files', 'с файлами', config.filesDir], ['disk-db', 'с базой', path.dirname(config.dbFile)]]) {
    const d = room(where);
    if (low(d)) add(key, `Заканчивается место на диске ${label}: свободно ${gb(d.free)} из ${gb(d.total)}.`);
  }
  return found;
}

// ------------------------------------------------------------------ the people whose Telegram came off
const reminded = () => { try { return JSON.parse(getSetting('watchman.reminded', '')) || {}; } catch { return {}; } };
const WEEK = 7 * 24 * HOUR;

/** The instruction to the person: in the messenger and, where the bot may write to them, in Telegram. Once per loss, unless asked again. */
async function remind(users, again = false) {
  for (const u of users) {
    const done = reminded()[u] || {};
    // said in the last week already (by a button): not repeated by itself
    const already = done.app || q.get("SELECT 1 AS x FROM messages m JOIN members mb ON mb.chat_id = m.chat_id JOIN users s ON s.id = m.sender_id WHERE mb.user_id = ? AND s.phone = 'system:suhbat' AND m.created_at > ? AND m.text LIKE 'Ваш Телеграм отключён%' LIMIT 1", u, now() - WEEK);
    if (again || !already) serviceMessage(u, RECONNECT);
    let sent = !!done.tg;
    const tg = telegramOf(u);
    if (tg && (again || !sent)) sent = !!(await sendTelegramButtons(tg, RECONNECT));   // not sent (no network): tried at the next check
    const all = reminded();
    all[u] = { app: true, tg: sent, at: now() };
    setSetting('watchman.reminded', JSON.stringify(all));
  }
}

/** For the administrator: who got the instruction where, and the link to pass on to those the bot may not write to. */
async function delivery(users) {
  const sent = reminded();
  const lines = users.map((u) => `${nameOf(u)}: в Suhbat-dosh — отправлено; в Телеграм — ${sent[u]?.tg ? 'отправлено ботом' : telegramOf(u) ? 'пока не дошло, повторю' : 'бот не может написать первым'}`);
  if (users.some((u) => !sent[u]?.tg && !telegramOf(u))) {
    const bot = await getBotUsername();
    if (bot) lines.push(`Перешлите этим людям ссылку, бот сразу даст инструкцию:\nhttps://t.me/${bot}?start=connect`);
  }
  return lines.join('\n');
}

async function tellThePeople(found) {
  const known = load().incidents || {};
  // whoever is connected again is told anew the next time it comes off
  const all = reminded();
  for (const u of Object.keys(all)) {
    const lostNow = found.some((f) => f.key.startsWith('lost:') && f.users.includes(Number(u)));
    const unknown = found.some((f) => f.key === 'bridge-down');
    if (!lostNow && !unknown) delete all[u];
  }
  setSetting('watchman.reminded', JSON.stringify(all));
  for (const f of found) {
    if (!f.key.startsWith('lost:')) continue;
    // like every problem, only when seen twice: a user is counted once any earlier check saw them among the lost
    const before = Object.entries(known).filter(([k]) => k.startsWith('lost:')).flatMap(([, i]) => i.users || []);
    const sure = f.users.filter((u) => before.includes(u));
    if (!sure.length) continue;
    await remind(sure);
    f.text = `${f.text}\n\n${await delivery(sure)}`;
  }
}

// ------------------------------------------------------------------ telling
const rowsFor = (inc) => [
  ...inc.actions.map((a) => [{ text: `✅ Разрешить: ${ACTIONS[a].label}`, callback_data: `w:ok:${inc.id}:${a}` }]),
  [{ text: passive(inc.actions) ? '✖ Отклонить (не напоминать неделю)' : '✖ Отклонить', callback_data: `w:no:${inc.id}` }],
];

let busy = null;
export function runWatch() {
  busy ||= watch().catch((e) => log('error', 'watchman', { err: e.message })).finally(() => { busy = null; });
  return busy;
}

async function watch() {
  const seen = { copying: [...(load().copying || [])] };
  const found = await look(seen);
  await tellThePeople(found);
  const state = load();   // read after the looking: a button pressed meanwhile is not overwritten
  state.incidents ||= {};
  state.copying = seen.copying;
  const keys = new Set(found.map((f) => f.key));
  for (const f of found) {
    const inc = (state.incidents[f.key] ||= { id: (state.seq = (state.seq || 0) + 1), since: now(), seen: 0, told: 0, messages: [] });
    Object.assign(inc, { text: f.text, actions: f.actions, users: f.users });
    inc.seen += 1;
    if (inc.told && inc.sig !== f.actions.join()) inc.told = 0;   // the buttons of this problem changed: asked again
    if (inc.seen < CONFIRM || now() - inc.told < REMIND) continue;
    show(inc, `${f.text}\n(напоминание ниже)`);
    inc.handled = false;
    pressed.delete(inc.id);
    inc.messages = owners().map((u) => ({ user: u, id: say(u, `⚠️ ${f.text}`, rowsFor(inc)) }));
    inc.told = now();
    inc.sig = f.actions.join();
  }
  for (const [key, inc] of Object.entries(state.incidents)) {
    if (keys.has(key)) continue;
    // while the bridge does not answer, nothing is known about its accounts: their problems are not "solved"
    if (/^(offline|copy):/.test(key) && keys.has('bridge-down')) continue;
    if (inc.told) show(inc, `✅ Больше не наблюдается: ${inc.text}`);
    delete state.incidents[key];
  }
  state.checked = now();
  save(state);
  await toTelegram();
}

/** Rewrites the messages of a problem in the messenger and in Telegram (the buttons go away unless given). */
function show(inc, text, rows = null) {
  for (const m of inc.messages) {
    rewrite(m.id, text, rows);
    if (m.tg) editTelegramMessage(telegramOf(m.user), m.tg, text, rows).catch(() => {});
  }
}

/** Sends to Telegram what is not there yet; what could not be sent (no network) is tried again at the next check. */
async function toTelegram() {
  for (const [key, snapshot] of Object.entries(load().incidents || {})) {
    for (const m of snapshot.messages || []) {
      if (m.tg || !telegramOf(m.user)) continue;
      const inc = load().incidents?.[key];
      if (!inc || inc.handled) continue;
      const sent = await sendTelegramButtons(telegramOf(m.user), `⚠️ Дежурный Suhbat-dosh\n${inc.text}`, rowsFor(inc));
      if (!sent) continue;
      const state = load();
      const target = state.incidents?.[key]?.messages.find((x) => x.id === m.id);
      if (target) { target.tg = sent; save(state); }
    }
  }
}

function report() {
  const state = load();
  const open = Object.values(state.incidents || {}).filter((i) => i.seen >= CONFIRM);
  if (!open.length) return '✅ Сейчас проблем не вижу.';
  return `Сейчас не так (${open.length}):\n\n${open.map((i) => `⚠️ ${i.text}`).join('\n\n')}`;
}

const pressed = new Set();   // incidents whose button was already used (pressed here and in Telegram at the same moment)

/** A press in the messenger. */
async function onCallback(user, message, data) {
  if (/^w:[cx]:/.test(data)) { await confirm(user.id, data, (text) => rewrite(message.id, `${message.text}\n\n${text}`)); return; }
  await press(user.id, (m) => m.id === message.id, data, () => rewrite(message.id, `${message.text}\n\nСитуация уже изменилась, действие не выполнялось.`));
}

const ownerByTelegram = (tgId) => owners().find((u) => String(getUser(u)?.telegram_id || '') === tgId) || null;

/** A press in Telegram: counts only from the Telegram account of the main administrator, on a message sent to it. */
async function onTelegramCallback(tgId, messageId, data) {
  const uid = ownerByTelegram(tgId);
  if (!uid) return;
  if (/^w:[cx]:/.test(data)) { await confirm(uid, data, (text) => editTelegramMessage(tgId, messageId, text)); return; }
  await press(uid, (m) => m.tg === messageId, data, () => editTelegramMessage(tgId, messageId, 'Ситуация уже изменилась, действие не выполнялось.'));
}

async function press(userId, isThis, data, stale) {
  // only the main administrator, only on their own message from the agent
  if (!enabled() || !isOwner(userId)) return;
  const [, verdict, rawId, action] = data.split(':');
  const state = load();
  const entry = Object.entries(state.incidents || {}).find(([, i]) => i.id === Number(rawId) && i.messages.some((m) => m.user === userId && isThis(m)));
  if (!entry) { await stale(); return; }
  const [key, inc] = entry;
  if (inc.handled || pressed.has(inc.id)) return;   // one press only
  if (verdict !== 'no' && (verdict !== 'ok' || !inc.actions.includes(action))) return;
  if (verdict === 'ok' && action === 'recheck') {   // changes nothing, so the buttons stay
    const still = (await look({ copying: [...(state.copying || [])] })).find((f) => f.key === key);
    if (still) show(inc, `⚠️ ${still.text}\n\nПроверено ${clock()}: проблема остаётся.`, rowsFor(inc));
    else show(inc, `✅ Проверено ${clock()}: проблемы уже нет.\n${inc.text}`);
    audit(userId, 'watchman.recheck', { details: { problem: key, solved: !still } });
    return;
  }
  pressed.add(inc.id);
  inc.handled = true;
  if (verdict === 'no') inc.told = now() + (passive(inc.actions) ? 6 * REMIND : 0);   // a week for what the agent cannot repair
  save(state);
  const done = (line) => show(inc, `⚠️ ${inc.text}\n\n${line}`);
  if (verdict === 'no') {
    audit(userId, 'watchman.decline', { details: { problem: key } });
    done(`✖ Отклонено. Напомню через ${passive(inc.actions) ? 'неделю' : 'сутки'}, если не исправится.`);
    return;
  }
  // is it still so? the situation may have changed since the message was written
  if (!(await look({ copying: [...(state.copying || [])] })).some((f) => f.key === key)) { done('Проблемы уже нет, действие не выполнялось.'); return; }
  done(`⏳ Разрешено: ${ACTIONS[action].label}…`);
  audit(userId, 'watchman.allow', { details: { problem: key, action, users: inc.users } });
  try {
    done(`✅ ${await ACTIONS[action].run(inc)}`);
  } catch (e) {
    log('error', 'watchman action', { action, err: e.message });
    done(`❌ Не получилось (${ACTIONS[action].label}): ${e.code || e.message}`);
  }
}

// ------------------------------------------------------------------ commands
const clock = (t = now()) => new Intl.DateTimeFormat('ru-RU', { timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(t);
const when = (t) => (t ? clock(t) : 'нет');
const linkedIds = () => q.all('SELECT user_id FROM tg_bridge ORDER BY user_id').map((r) => r.user_id);
const lostIds = () => q.all('SELECT DISTINCT t.user_id FROM tg_chats t WHERE NOT EXISTS (SELECT 1 FROM tg_bridge b WHERE b.user_id = t.user_id) ORDER BY 1').map((r) => r.user_id);
const lastMessage = (uid) => q.get('SELECT MAX(c.last_message_at) AS t FROM tg_chats t JOIN chats c ON c.id = t.chat_id WHERE t.user_id = ?', uid)?.t || 0;
const live = async () => { if (!bridgeConfigured() || !(await bridgeAvailable())) return null; try { return await bridgeLiveAccounts(); } catch { return null; } };
const copyState = (a) => {
  const p = a?.progress || {};
  if (p.state === 'running') return `идёт ${p.done ?? 0} из ${p.total ?? '?'}`;
  if (p.state === 'queued') return 'в очереди';
  if (p.state === 'done') return 'завершена';
  return p.state === 'error' || p.state === 'stopped' ? 'прервана' : 'не идёт';
};
const NO_BRIDGE = { text: 'Мост с Телеграмом сейчас не отвечает.' };
const questions = () => { try { return JSON.parse(getSetting('watchman.questions', '')) || {}; } catch { return {}; } };

/** A question with buttons under the answer to a command: nothing happens until one is pressed; each question works once, for half an hour. */
function question(userId, text, choices) {
  const all = questions();
  all.open ||= {};
  for (const [k, v] of Object.entries(all.open)) if (now() - v.at > HOUR / 2) delete all.open[k];
  const id = (all.seq = (all.seq || 0) + 1);
  all.open[id] = { user: userId, at: now(), choices };
  setSetting('watchman.questions', JSON.stringify(all));
  const buttons = choices.map((c, k) => ({ text: c.label, callback_data: `w:c:${id}:${k}` }));
  const perRow = buttons.length > 6 ? 2 : 1;
  const rows = [];
  for (let i = 0; i < buttons.length; i += perRow) rows.push(buttons.slice(i, i + perRow));
  return { text, rows: [...rows.slice(0, 7), [{ text: '✖ Отклонить', callback_data: `w:x:${id}` }]] };
}

async function confirm(userId, data, reply) {
  if (!enabled() || !isOwner(userId)) return;
  const [, verdict, id, k] = data.split(':');
  const all = questions();
  const asked = all.open?.[id];
  if (!asked || asked.user !== userId || now() - asked.at > HOUR / 2) { await reply('Вопрос устарел, отправьте команду ещё раз.'); return; }
  delete all.open[id];          // one press only
  setSetting('watchman.questions', JSON.stringify(all));
  if (verdict === 'x') { await reply('✖ Отклонено.'); return; }
  const choice = asked.choices[Number(k)];
  if (verdict !== 'c' || !choice) return;
  if (choice.op === 'mute') {
    const state = load();
    const inc = state.incidents?.[choice.key];
    if (!inc) { await reply('Этой проблемы уже нет.'); return; }
    inc.told = now() + 6 * REMIND;
    inc.handled = true;
    save(state);
    show(inc, `⚠️ ${inc.text}\n\n🔕 Не напоминать неделю.`);
    audit(userId, 'watchman.decline', { details: { problem: choice.key, week: true } });
    await reply('🔕 Не буду напоминать неделю.');
    return;
  }
  audit(userId, 'watchman.allow', { details: { action: choice.op, users: choice.users || [] } });
  await reply(`⏳ Разрешено: ${ACTIONS[choice.op].label}…`);
  try { await reply(`✅ ${await ACTIONS[choice.op].run({ users: choice.users || [] })}`); } catch (e) {
    log('error', 'watchman command', { op: choice.op, err: e.message });
    await reply(`❌ Не получилось: ${e.code || e.message}`);
  }
}

const help = (admin) => `Команды:\n${(admin ? ADMIN_COMMANDS : USER_COMMANDS).map((c) => `/${c.command} — ${c.description}`).join('\n')}`;

async function myStatus(userId) {
  if (!q.get('SELECT 1 AS x FROM tg_bridge WHERE user_id = ?', userId)) {
    const had = q.get('SELECT 1 AS x FROM tg_chats WHERE user_id = ?', userId);
    return { text: had ? 'Ваш Телеграм отключён: новые сообщения не копируются. Как подключить: /connect' : 'Ваш Телеграм не подключён. Как подключить: /connect' };
  }
  const a = (await live())?.[userId];
  return { text: `${a?.connected ? '✅ Ваш Телеграм на связи.' : '⚠️ Ваш Телеграм сейчас не на связи.'}\nПоследнее сообщение в копиях: ${when(lastMessage(userId))}\nКопирование истории: ${copyState(a)}` };
}

function backupText() {
  const lines = [`Копия базы на сервере: ${when(listBackups().find((b) => b.kind === 'auto' || b.kind === 'manual')?.created_at)}`];
  const o = offsite();
  if (o.configured) {
    let last = 0;
    try { for (const n of fs.readdirSync(o.dir)) if (n.endsWith('.db')) last = Math.max(last, fs.statSync(path.join(o.dir, n)).mtimeMs); } catch { /* none */ }
    lines.push(`Копия базы на втором диске: ${o.found ? when(last) : 'диск не найден'}`);
    lines.push(`Вторая копия файлов: ${filesMirror.last?.error ? `ошибка — ${String(filesMirror.last.error).slice(0, 120)}` : 'ошибок после запуска не было'}`);
  } else lines.push('Второй диск для копий не настроен.');
  const dir = process.env.WATCHMAN_NAS_BACKUP_DIR;
  if (dir && fs.existsSync(dir)) {
    let last = 0;
    try { last = Date.parse(fs.readFileSync(path.join(dir, 'last-success'), 'utf8').trim().split(/\s/)[0]) || 0; } catch { /* never */ }
    lines.push(`Общая копия NAS: ${when(last)}`);
  }
  return lines.join('\n');
}

/** Commands of the main administrator. */
const COMMANDS = {
  status: async () => { await runWatch(); return { text: report() }; },
  accounts: async () => {
    const accounts = await live();
    if (!accounts) return NO_BRIDGE;
    const lines = linkedIds().map((u) => `${accounts[u]?.connected ? '✅' : '⚠️'} ${nameOf(u)} (ID ${u}) — последнее: ${when(lastMessage(u))}`);
    for (const u of lostIds()) lines.push(`⛔ ${nameOf(u)} (ID ${u}) — отключён, нужен QR`);
    return { text: lines.join('\n') || 'Подключённых аккаунтов нет.' };
  },
  sync: async (userId) => {
    const accounts = await live();
    if (!accounts) return NO_BRIDGE;
    const users = linkedIds().filter((u) => accounts[u]?.connected);
    if (!users.length) return { text: 'Нет аккаунтов на связи.' };
    return question(userId, `Досинхронизировать свежие сообщения? Аккаунтов на связи: ${users.length}.`, [{ label: '✅ Разрешить', op: 'resync', users }]);
  },
  history: async (userId, arg) => {
    const accounts = await live();
    if (!accounts) return NO_BRIDGE;
    const ids = linkedIds();
    const free = ids.filter((u) => accounts[u]?.connected && !['running', 'queued'].includes(accounts[u]?.progress?.state));
    const text = `Докачка истории:\n${ids.map((u) => `${nameOf(u)} (ID ${u}): ${copyState(accounts[u])}`).join('\n') || 'нет аккаунтов'}`;
    if (arg && !free.includes(Number(arg))) return { text: `${text}\n\nДля ID ${String(arg).slice(0, 12)} сейчас запустить нельзя.` };
    const targets = arg ? [Number(arg)] : free.slice(0, 14);
    if (!targets.length) return { text };
    return question(userId, `${text}\n\nЗапустить копирование всей истории заново? Это долго. Выберите аккаунт.`, targets.map((u) => ({ label: `✅ ${nameOf(u)}`.slice(0, 60), op: 'backfill', users: [u] })));
  },
  backup: async () => ({ text: backupText() }),
  backupnow: async (userId) => question(userId, 'Сделать копию базы сейчас? Пока копия делается, сайт может замереть на минуту-две.', [{ label: '✅ Разрешить', op: 'backup' }]),
  disk: async () => {
    const o = offsite();
    const places = [['Файлы', config.filesDir], ['База', path.dirname(config.dbFile)], ['Копии', config.backupDir], ...(o.configured && o.found ? [['Второй диск', path.dirname(o.dir)]] : [])];
    return { text: places.map(([label, dir]) => { const d = room(dir); return d ? `${low(d) ? '⚠️' : '✅'} ${label}: свободно ${gb(d.free)} из ${gb(d.total)}` : `${label}: нет данных`; }).join('\n') };
  },
  server: async () => {
    const pub = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
    let site = null;
    if (pub) { try { site = (await fetch(`${pub}/healthz`, { signal: AbortSignal.timeout(8000) })).ok; } catch { site = false; } }
    const up = process.uptime();
    return { text: [`Сервер работает ${Math.floor(up / 3600)} ч ${Math.floor((up % 3600) / 60)} мин`,
      ...(pub ? [`Сайт снаружи: ${site ? '✅ открывается' : '⚠️ не открывается'}`] : []),
      `Мост: ${bridgeConfigured() ? ((await bridgeAvailable()) ? '✅ отвечает' : '⚠️ не отвечает') : 'не настроен'}`,
      `Ошибок сервера после запуска: ${counters.errors}`].join('\n') };
  },
  restartbridge: async (userId) => {
    const accounts = await live();
    const running = accounts ? linkedIds().filter((u) => ['running', 'queued'].includes(accounts[u]?.progress?.state)) : [];
    return question(userId, `Перезапустить мост с Телеграмом?${running.length ? `\n⚠️ Прервётся копирование истории у: ${list(running)}.` : ''}`, [{ label: '✅ Разрешить', op: 'restart' }]);
  },
  today: async () => {
    const since = now() - 24 * HOUR;
    const n = q.get('SELECT COUNT(*) AS n FROM messages m WHERE m.chat_id IN (SELECT id FROM chats WHERE last_message_at > ?) AND m.created_at > ?', since, since).n;
    const acts = q.all("SELECT action, COUNT(*) AS n FROM audit_log WHERE action LIKE 'watchman.%' AND ts > ? GROUP BY action", since);
    const of = (a) => acts.find((x) => x.action === `watchman.${a}`)?.n || 0;
    return { text: `За сутки:\nсообщений: ${n}\nразрешено действий: ${of('allow')}\nотклонено: ${of('decline')}\nповторных проверок: ${of('recheck')}\n\n${report()}` };
  },
  mute: async (userId) => {
    const open = Object.entries(load().incidents || {}).filter(([, i]) => i.seen >= CONFIRM).slice(0, 7);
    if (!open.length) return { text: 'Открытых проблем нет.' };
    return question(userId, `О какой проблеме не напоминать неделю?\n\n${open.map(([, i], k) => `${k + 1}. ${i.text.split('\n')[0]}`).join('\n')}`, open.map(([key], k) => ({ label: `🔕 ${k + 1}`, op: 'mute', key })));
  },
};

/** Commands of everybody, about their own Telegram only. */
const MINE = {
  mystatus: myStatus,
  connect: async () => ({ text: 'Как подключить Телеграм:\n1. В Suhbat-dosh откройте настройки → «Мост с Телеграмом».\n2. Нажмите «Подключить».\n3. В Телеграме на телефоне: Настройки → Устройства → Подключить устройство, и наведите камеру на QR-код.' }),
};

/** The answer to what a known person wrote. */
async function answer(userId, text) {
  const [head = '', arg] = String(text).trim().split(/\s+/);
  const cmd = head.startsWith('/') ? head.slice(1).split('@')[0].toLowerCase() : '';
  if (!rateLimit(`watchcmd:${userId}`, 30, 60_000)) return { text: 'Слишком много команд, подождите минуту.' };
  const admin = isOwner(userId);
  if (Object.hasOwn(MINE, cmd)) return MINE[cmd](userId);
  if (Object.hasOwn(COMMANDS, cmd)) return admin ? COMMANDS[cmd](userId, arg) : { text: 'Эта команда только для главного администратора.' };
  return { text: help(admin) };
}

// ------------------------------------------------------------------ listening
export function handleWatchmanMessage(chat, row) {
  if (!enabled() || chat.type !== 'direct' || !row.sender_id) return;
  const me = ensureWatchman();
  if (row.sender_id === me.id || !q.get('SELECT 1 AS x FROM members WHERE chat_id = ? AND user_id = ?', chat.id, me.id)) return;
  const user = getUser(row.sender_id);
  if (!user || user.is_bot) return;
  answer(user.id, row.text || '')
    .then((a) => say(user.id, a.text, a.rows))
    .catch((e) => log('error', 'watchman', { err: e.message }));
}

/** A command written to the Telegram bot. /start and /update stay with the bot itself. */
async function onTelegramCommand(tgId, text) {
  if (!enabled()) return null;
  const cmd = String(text).trim().split(/\s+/)[0].slice(1).split('@')[0].toLowerCase();
  if (cmd === 'start' || cmd === 'update') return null;
  const user = ownerByTelegram(tgId) || q.get('SELECT id FROM users WHERE telegram_id = ? AND is_bot = 0 AND banned_at IS NULL', tgId)?.id;
  if (!user) return { text: 'Сначала войдите в Suhbat-dosh через Telegram: в приложении нажмите «Войти через Telegram».' };
  return answer(user, text);
}

/** The "/" menus in Telegram; tried again until Telegram is reached (the connection drops now and then). */
async function telegramMenus(left = 30) {
  let ok = await setTelegramCommands(USER_COMMANDS);
  for (const u of owners()) if (telegramOf(u)) ok = (await setTelegramCommands(ADMIN_COMMANDS, telegramOf(u))) && ok;
  if (!ok && left > 0) setTimeout(() => telegramMenus(left - 1), 60_000).unref();
}

export function startWatchman() {
  if (!enabled()) return;
  ensureWatchman();
  wireWatchmanCallbacks({ callback: onCallback });
  wireTelegramWatchman({ callback: onTelegramCallback, command: onTelegramCommand });
  telegramMenus();
  // the bridge needs a few minutes after a start to connect everybody
  setTimeout(() => { runWatch(); setInterval(runWatch, every()).unref(); }, Number(process.env.WATCHMAN_FIRST_MS) || 6 * 60_000).unref();
}
