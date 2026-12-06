// The bot and the mini app for the NAS network (no dependencies).
//  - Telegram commands: /status /auto /lan1 /lan2 /speed /settings, with buttons and a button that opens the mini app
//  - the mini app: a page on /netctl/ (the messenger site passes it through), opened from Telegram; every request carries Telegram's signed
//    initData, which is checked here against the bot token and the allowed user id
//  - it talks to the watchman (netfailover.sh) only through files in CTL: mode, settings.env, measure_now (in) and status.json, events.log (out)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHealth } from './health.mjs';
import { createExtras } from './extras.mjs';

const TOKEN = process.env.NETBOT_TOKEN || '';
const OWNERS = String(process.env.NETBOT_ALLOWED || '').split(',').map((s) => s.trim()).filter(Boolean);   // the first one may add and remove others
const DOCKER_SOCK = process.env.DOCKER_SOCK || '/var/run/docker.sock';
const RESTARTABLE = new Set((process.env.NETBOT_RESTART || 'suhbat-suhbat-1,suhbat-tgbridge-1,suhbat-cloudflared-1').split(',').map((x) => x.trim()).filter(Boolean));
const CTL = process.env.CTL || '/ctl';
const PORT = Number(process.env.NETBOT_PORT || 3900);
const APP_URL = process.env.MINIAPP_URL || '';
const PUBLIC_DIR = process.env.PUBLIC_DIR || '/miniapp';
const PRIMARY = process.env.PRIMARY || 'eth0';
const BACKUP = process.env.BACKUP || 'eth1';
if (!TOKEN || !OWNERS.length) { console.error('NETBOT_TOKEN and NETBOT_ALLOWED are required'); process.exit(1); }

const log = (...a) => console.log(new Date().toISOString(), ...a);
const OWNER = OWNERS[0];
function extraUsers() { try { return JSON.parse(fs.readFileSync(path.join(CTL, 'allowed.json'), 'utf8')).map(String); } catch { return []; } }
const allAllowed = () => [...new Set([...OWNERS, ...extraUsers()])];
const isAllowed = (id) => allAllowed().includes(String(id));
// the watchman sends its notices to these ids too
const syncChats = () => put('chats', allAllowed().join('\n') + '\n');
// who did what with the bot or the panel: a file the messenger reads into the journal of the administrators
const who = new AsyncLocalStorage();
const personName = (u) => [u?.first_name, u?.last_name].filter(Boolean).join(' ') || u?.username || String(u?.id ?? '?');
function logAction(action, detail = '') {
  const w = who.getStore()?.who || '?';
  try { fs.appendFileSync(path.join(CTL, 'actions.log'), `${Date.now()}|${w}|${action}|${String(detail).replace(/[|\n]/g, ' ').slice(0, 120)}\n`, { mode: 0o666 }); } catch { /* the journal must never stop an action */ }
}
const label = (dev) => (dev === PRIMARY ? 'LAN1' : dev === BACKUP ? 'LAN2' : dev || '—');
const devOf = (name) => (name === 'lan1' ? PRIMARY : name === 'lan2' ? BACKUP : name === 'auto' ? 'auto' : null);

// ---- files shared with the watchman
function readStatus() {
  try { return JSON.parse(fs.readFileSync(path.join(CTL, 'status.json'), 'utf8')); } catch { return null; }
}
function readEvents(n = 8) {
  try {
    return fs.readFileSync(path.join(CTL, 'events.log'), 'utf8').trim().split('\n').filter(Boolean).slice(-n).reverse()
      .map((l) => { const [ts, from, to, why] = l.split('|'); return { ts: Number(ts), from, to, why }; });
  } catch { return []; }
}
const put = (name, text) => { const f = path.join(CTL, name); fs.writeFileSync(f, text, { mode: 0o666 }); try { fs.chmodSync(f, 0o666); } catch { /* ignore */ } };

const LIMITS = { SPEED_EVERY: [300, 86400], GAIN: [110, 400], PRIMARY_BONUS: [100, 200], QUIET_FROM: [0, 23], QUIET_TO: [0, 23] };
function setMode(m) {
  const dev = devOf(m) || (m === PRIMARY || m === BACKUP ? m : null);
  if (!dev) throw new Error('bad_mode');
  put('mode', dev);
  logAction('mode', label(dev === 'auto' ? '' : dev) || 'auto');
  return dev;
}
function setSettings(v) {
  let cur = {};
  try { for (const l of fs.readFileSync(path.join(CTL, 'settings.env'), 'utf8').split('\n')) { const m = /^([A-Z_]+)=([0-9a-z]+)$/.exec(l); if (m) cur[m[1]] = m[2]; } } catch { /* none yet */ }
  for (const [k, val] of Object.entries(v || {})) {
    if (k === 'QUIET') { if (!['on', 'off'].includes(val)) throw new Error('bad_value'); cur.QUIET = val; continue; }
    if (k === 'VACATION') { if (!['on', 'off'].includes(val)) throw new Error('bad_value'); cur.VACATION = val; continue; }
    if (k === 'NOTIFY') { if (!['on', 'off'].includes(val)) throw new Error('bad_value'); cur.NOTIFY = val; continue; }
    const lim = LIMITS[k];
    const n = Number(val);
    if (!lim || !Number.isInteger(n) || n < lim[0] || n > lim[1]) throw new Error('bad_value');
    cur[k] = String(n);
  }
  logAction('settings', Object.entries(v || {}).map(([k, x]) => `${k}=${x}`).join(' '));
  put('settings.env', Object.entries(cur).map(([k, x]) => `${k}=${x}`).join('\n') + '\n');
}
const askMeasure = () => { logAction('measure'); put('measure_now', String(Date.now())); };
function disablePort(name, minutes) {
  const dev = devOf(name);
  const m = Number(minutes);
  if (!dev || dev === 'auto' || !Number.isInteger(m) || m < 1 || m > 30) throw new Error('bad_value');
  logAction('disable_port', `${label(dev)} на ${m} мин`);
  put('disable', `${dev} ${Math.floor(Date.now() / 1000) + m * 60}\n`);
}
const enablePorts = () => { logAction('enable_port'); try { fs.unlinkSync(path.join(CTL, 'disable')); } catch { /* none */ } };

async function waitMeasured(since, ms = 60000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const s = readStatus();
    if (s && s.measured_at * 1000 >= since) return s;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return readStatus();
}

// ---- containers (Docker Engine API over its socket; only the listed ones can be restarted)
function docker(method, p, binary = false, payload = null) {
  return new Promise((resolve, reject) => {
    const data = payload ? JSON.stringify(payload) : null;
    const r = http.request({ socketPath: DOCKER_SOCK, path: p, method, timeout: 30000, headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {} }, (res) => {
      const parts = []; res.on('data', (c) => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(parts).toString(binary ? 'latin1' : 'utf8') }));
    });
    r.on('error', reject); r.on('timeout', () => r.destroy(new Error('docker timeout'))); r.end(data);
  });
}
const dockerGet = (p, binary) => docker('GET', p, binary);
async function listContainers() {
  const r = await docker('GET', '/containers/json?all=1');
  if (r.status !== 200) throw new Error('docker_unavailable');
  return JSON.parse(r.body).map((c) => ({
    name: (c.Names?.[0] || '').replace(/^\//, ''), project: c.Labels?.['com.docker.compose.project'] || '', state: c.State, status: c.Status,
    restartable: RESTARTABLE.has((c.Names?.[0] || '').replace(/^\//, '')),
  })).sort((a, b) => (a.project + a.name).localeCompare(b.project + b.name));
}
async function restartContainer(name) {
  if (!RESTARTABLE.has(name)) throw new Error('bad_value');
  logAction('restart', name);
  const r = await docker('POST', `/containers/${encodeURIComponent(name)}/restart?t=10`);
  if (r.status !== 204) throw new Error('docker_failed');
}

// ---- history and the weekly report
function readHistory(days) {
  const from = Date.now() / 1000 - days * 86400;
  try {
    return fs.readFileSync(path.join(CTL, 'history.log'), 'utf8').trim().split('\n').map((l) => l.split('|')).filter((a) => Number(a[0]) >= from)
      .map(([ts, dev, mbps, rtt]) => ({ ts: Number(ts), dev, mbps: Number(mbps), rtt: Number(rtt) }));
  } catch { return []; }
}
function reportText(days = 7) {
  const h = readHistory(days);
  const lines = [`📊 Сеть NAS за ${days === 7 ? 'неделю' : `${days} дн.`}`];
  for (const dev of [PRIMARY, BACKUP]) {
    const v = h.filter((x) => x.dev === dev).map((x) => x.mbps);
    lines.push(v.length ? `• ${label(dev)}: в среднем ${Math.round(v.reduce((a, b) => a + b, 0) / v.length)} Мбит/с, от ${Math.min(...v)} до ${Math.max(...v)} (${v.length} замеров)` : `• ${label(dev)}: замеров нет`);
  }
  const from = Date.now() / 1000 - days * 86400;
  const sw = readEvents(30).filter((e) => e.ts >= from);
  lines.push(`Переключений: ${sw.length}`);
  for (const e of sw.slice(0, 5)) lines.push(`  ${when(e.ts)}  ${e.from} → ${e.to}: ${e.why}`);
  return lines.join('\n');
}

// ---- texts
const when = (ts) => new Date(ts * 1000).toLocaleString('ru-RU', { timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
function statusText(s) {
  if (!s) return 'Сторож сети не отвечает: нет файла состояния.';
  const age = Math.round(Date.now() / 1000 - s.ts);
  const lines = [`🌐 Сейчас: ${label(s.current)}`, `Режим: ${s.mode === 'auto' ? 'автоматический' : `закреплён ${label(s.mode)}`}`];
  for (const p of s.ports) {
    lines.push(p.up ? `• ${p.label}: ${p.mbps ? `${p.mbps} Мбит/с` : '? Мбит/с'}, ${p.rtt || '?'} мс (линк ${p.link} Мбит)` : `• ${p.label}: нет интернета`);
  }
  if (s.disabled?.dev) lines.push(`🧪 Тест: ${label(s.disabled.dev)} отключён до ${new Date(s.disabled.until * 1000).toLocaleTimeString('ru-RU', { timeZone: 'Asia/Tashkent', hour: '2-digit', minute: '2-digit' })}`);
  if (s.site) lines.push(`Сайт снаружи: ${s.site === 'ok' ? '✅ доступен' : '🚨 недоступен'}`);
  if (s.measured_at) lines.push(`Последний замер: ${when(s.measured_at)}`);
  const ev = readEvents(3);
  if (ev.length) lines.push('', 'Переключения:', ...ev.map((e) => `${when(e.ts)}  ${e.from} → ${e.to}: ${e.why}`));
  if (age > 60) lines.push('', `⚠️ Сторож не обновлял состояние ${age} с`);
  return lines.join('\n');
}
function settingsText(s) {
  const c = s?.settings || {};
  return [
    '⚙️ Настройки',
    `Замер скорости: каждые ${Math.round((c.SPEED_EVERY || 900) / 60)} мин`,
    `Порог переключения: порт должен быть быстрее в ${(c.GAIN || 150) / 100} раза`,
    `Предпочтение LAN1: ×${(c.PRIMARY_BONUS || 120) / 100}`,
    `Уведомления: ${c.NOTIFY === 'off' ? 'выключены' : 'включены'}`,
    `Отпуск: ${c.VACATION === 'on' ? 'включён (приходит только важное)' : 'выключен'}`,
    `Тихий режим: ${c.QUIET === 'on' ? `включён, ${c.QUIET_FROM ?? 23}:00–${c.QUIET_TO ?? 7}:00 (Ташкент)` : 'выключен'}`,
  ].join('\n');
}

function healthText(h) {
  const L = ['🩺 Состояние NAS'];
  for (const d of h.disks) L.push(`• ${d.label}: свободно ${d.pct_free}%${d.silent && !d.error ? ' (без предупреждений)' : ''}${d.error ? ' (недоступен)' : ''}`);
  const bad = h.smart.devices.filter((d) => d.problems.length);
  L.push(h.smart.devices.length ? `Диски (SMART): ${bad.length ? bad.map((d) => `${d.name}: ${d.problems.join(', ')}`).join('; ') : 'все в порядке'}` : 'Диски (SMART): данных пока нет');
  const temps = h.smart.devices.filter((d) => d.temp != null).map((d) => `${d.name} ${d.temp}°`).join(', ');
  if (temps) L.push(`Температура: ${temps}`);
  L.push(h.ups.ok ? `ИБП: ${/\bOB\b/.test(h.ups.status) ? '⚡ от батареи' : 'питание есть'}, нагрузка ${h.ups.load}%${h.ups.runtime_min ? `, запас ${h.ups.runtime_min} мин` : ''}` : 'ИБП: нет данных');
  L.push(`Память: доступно ${h.sys.mem_avail_pct}%, подкачка занята ${h.sys.swap_used_pct}%, нагрузка ${h.sys.load1} (ядер ${h.sys.cores})`);
  if (h.sys.cpu_temp != null) L.push(`Процессор: ${h.sys.cpu_temp}°C`);
  if (h.outside?.ms != null) L.push(`Сайт снаружи: ${h.outside.ok ? `отвечает за ${h.outside.ms} мс` : '🚨 не отвечает'}`);
  if (h.router) L.push(`Роутер: ${h.router === 'ok' ? 'отвечает' : '🚨 не отвечает'}`);
  if (h.login?.ok != null) L.push(`Вход в мессенджер: ${h.login.ok ? `работает (${h.login.ms} мс)` : '🚨 не работает'}`);
  if (h.restore) L.push(`Проверка копии: ${h.restore.ok ? `✅ ${new Date(h.restore.ts * 1000).toLocaleDateString('ru-RU')}, сообщений ${h.restore.messages}` : '🚨 последняя проверка не прошла'}`);
  if (h.usage?.top?.length) L.push(`Больше всего места: ${h.usage.top.slice(0, 3).map((x) => `${x.name} ${(x.size / 1e9).toFixed(1)} ГБ`).join('; ')}`);
  L.push(`Мессенджер: ${h.messenger.ok ? `отвечает за ${h.messenger.ms} мс` : '🚨 не отвечает'}`);
  if (h.backups.ok) L.push(`Копии: последняя ${Math.round(h.backups.age_h)} ч назад, ${(h.backups.newest.size / 1e9).toFixed(1)} ГБ, всего ${h.backups.count}`); else L.push(`Копии: ${h.backups.error}`);
  const fc = h.disks.filter((d) => d.days_left != null && d.days_left < 365 && !d.silent).map((d) => `${d.label} ~${d.days_left} дн.`);
  if (fc.length) L.push(`Диск заполнится через: ${fc.join(', ')}`);
  if (h.containers_bad.length) L.push(`⚠️ Контейнеры: ${h.containers_bad.map((c) => `${c.name} (${c.why})`).join('; ')}`);
  L.push(`Мост Telegram: ${h.bridge.ok === null ? 'ещё проверяется' : h.bridge.ok ? `работает, аккаунтов ${h.bridge.linked}` : '🚨 не отвечает'}`);
  L.push(`Tailscale: ${h.tailscale.ok === null ? 'ещё проверяется' : h.tailscale.ok ? 'в сети' : '⚠️ не в сети'}`);
  for (const d of h.domains) L.push(`Домен ${d.domain}: ${d.days != null ? `${d.days} дн. до продления` : 'срок не определён'}${d.cert_days != null ? `, сертификат ${d.cert_days} дн.` : ''}`);
  L.push(`Устройств в домашней сети: ${h.lan.devices.length}`);
  return L.join('\n');
}

// ---- Telegram
const api = async (method, body) => {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(40000) });
  return r.json();
};
const mainKeyboard = () => {
  const rows = [
    [{ text: '🔄 Статус', callback_data: 'status' }, { text: '⚡ Замер', callback_data: 'speed' }],
    [{ text: 'LAN1', callback_data: 'mode:lan1' }, { text: 'LAN2', callback_data: 'mode:lan2' }, { text: '🤖 Авто', callback_data: 'mode:auto' }],
    [{ text: '⚙️ Настройки', callback_data: 'settings' }, { text: '📊 Отчёт', callback_data: 'report' }],
    [{ text: '🩺 Здоровье NAS', callback_data: 'health' }, { text: '🧩 Проекты', callback_data: 'projects' }],
    [{ text: '🌐 Проверить сайт', callback_data: 'check' }, { text: '📈 Цифры', callback_data: 'stats' }],
    [{ text: '🔕 Тишина 1 ч', callback_data: 'snooze:60' }, { text: '🔔 Вернуть звук', callback_data: 'snooze:0' }],
    [{ text: '☁️ Копия вне NAS', callback_data: 'offsite' }, { text: '🧹 Docker', callback_data: 'cleanup' }],
  ];
  if (APP_URL) rows.push([{ text: '📱 Открыть панель', web_app: { url: APP_URL } }]);
  return { inline_keyboard: rows };
};
const settingsKeyboard = () => ({
  inline_keyboard: [
    [{ text: 'Замер: 5 мин', callback_data: 'set:SPEED_EVERY:300' }, { text: '15 мин', callback_data: 'set:SPEED_EVERY:900' }, { text: '1 час', callback_data: 'set:SPEED_EVERY:3600' }],
    [{ text: 'Порог ×1.3', callback_data: 'set:GAIN:130' }, { text: '×1.5', callback_data: 'set:GAIN:150' }, { text: '×2', callback_data: 'set:GAIN:200' }],
    [{ text: '🔔 Уведомления вкл', callback_data: 'set:NOTIFY:on' }, { text: '🔕 выкл', callback_data: 'set:NOTIFY:off' }],
    [{ text: '🌙 Тихий режим вкл (23–7)', callback_data: 'set:QUIET:on' }, { text: 'выкл', callback_data: 'set:QUIET:off' }],
    [{ text: '🏖 Я в отпуске', callback_data: 'set:VACATION:on' }, { text: 'Я вернулся', callback_data: 'set:VACATION:off' }],
    [{ text: '← Назад', callback_data: 'status' }],
  ],
});

async function reply(chat, text, kb, edit) {
  if (edit) {
    const r = await api('editMessageText', { chat_id: chat, message_id: edit, text, reply_markup: kb });
    if (r.ok || /not modified/.test(r.description || '')) return;
  }
  await api('sendMessage', { chat_id: chat, text, reply_markup: kb });
}

async function doAction(action, chat, edit) {
  if (action === 'status' || action === 'start') return reply(chat, statusText(readStatus()), mainKeyboard(), edit);
  if (action === 'month') return reply(chat, health.monthText(), mainKeyboard(), edit);
  if (action === 'lan') { const l = health.lan(); return reply(chat, l.devices.length ? `📡 Устройства в сети (${l.devices.length}):\n${l.devices.map((d) => `${d.name ? `${d.name} · ` : ''}${d.ip}  ${d.mac}${d.new ? '  🆕' : ''}`).join('\n')}\n\nИмя устройству: /name <ip или mac> <имя>` : 'Список устройств пока пуст: сторож ещё не просканировал сеть.', mainKeyboard(), edit); }
  if (action === 'mailtest') return reply(chat, (await sendMail('NAS: проверка почты', 'Это пробное письмо от бота NAS. Если вы его читаете, почта работает.')) ? `✉️ Пробное письмо отправлено на ${MAIL_TO.replace(/^(.).*(@.*)$/, '$1***$2')}` : '🚨 Письмо не отправилось: проверьте RESEND_API_KEY, EMAIL_FROM и NETBOT_MAIL_TO в netbot.env.', mainKeyboard(), edit);
  if (action.startsWith('snooze:')) { const m = Number(action.slice(7)); const u = setSnooze(m); return reply(chat, m ? `🔕 Тишина до ${new Date(u * 1000).toLocaleTimeString('ru-RU', { timeZone: 'Asia/Tashkent', hour: '2-digit', minute: '2-digit' })}: приходит только срочное.` : '🔔 Звук возвращён, уведомления приходят как обычно.', mainKeyboard(), edit); }
  if (action === 'stats') return reply(chat, extras.statsText(), mainKeyboard(), edit);
  if (action === 'updates') return reply(chat, extras.updatesText(extras.updates()), mainKeyboard(), edit);
  if (action === 'cleanup') {
    const r = await extras.cleanupReport(); const tot = r.images.bytes + r.cache.bytes;
    const text = [`🧹 Docker: можно удалить (всё это не используется ни одним контейнером)`, `Старые образы (больше 30 дней): ${r.images.n}, до ${(r.images.bytes / 1e9).toFixed(1)} ГБ (оценка с запасом, общие слои считаются повторно)`, ...r.images.list.slice(0, 12).map((x) => `  – ${x.name}: ${(x.size / 1e9).toFixed(2)} ГБ, ${x.days} дн.`), r.images.n > 12 ? `  … и ещё ${r.images.n - 12}` : '', `Кэш сборки: ${(r.cache.bytes / 1e9).toFixed(1)} ГБ`, ...r.cache.kinds.map((k) => `  – ${k.name}: ${k.n} шт., ${(k.bytes / 1e9).toFixed(1)} ГБ`), 'Образы работающих и остановленных контейнеров не трогаются.'].filter(Boolean).join(String.fromCharCode(10));
    return reply(chat, text, tot > 1e8 ? { inline_keyboard: [[{ text: '🧹 Очистить', callback_data: 'cl:ask' }]] } : mainKeyboard(), edit);
  }
  if (action === 'cl:ask') return reply(chat, 'Удалить неиспользуемые старые образы и кэш сборки? Вернуть их можно только пересборкой или загрузкой заново.', { inline_keyboard: [[{ text: 'Да, очистить', callback_data: 'cl:yes' }, { text: 'Отмена', callback_data: 'cleanup' }]] }, edit);
  if (action === 'cl:yes') { const r = await extras.cleanupRun(); return reply(chat, `✅ Освобождено ${(r.freed / 1e9).toFixed(1)} ГБ`, mainKeyboard(), edit); }
  if (action === 'offsite') {
    const o = extras.offsiteStatus();
    return reply(chat, !o.configured ? '☁️ Копия вне NAS не настроена: нужны ключи хранилища в netbot.env (OFFSITE_S3_*).' : `☁️ Копия вне NAS\nПоследняя: ${o.last_name ? `${o.last_name}, ${new Date(o.last_ok * 1000).toLocaleString('ru-RU', { timeZone: 'Asia/Tashkent' })}` : 'ещё не выгружалась'}\nХранится копий: ${o.count}${o.error ? `\n🚨 Ошибка: ${o.error}` : ''}${o.running ? '\nСейчас идёт выгрузка…' : ''}`, o.running ? mainKeyboard() : { inline_keyboard: [[{ text: '☁️ Выгрузить сейчас', callback_data: 'offsite:run' }]] }, edit);
  }
  if (action === 'offsite:run') { logAction('offsite_now'); extras.offsiteRun().catch(() => {}); return reply(chat, '☁️ Выгрузка началась. О результате сообщу сообщением.', mainKeyboard(), edit); }
  if (action === 'blocks') { const b = extras.blocksList(); return reply(chat, !b.configured ? '⛔ Автоблокировка не настроена: нужны CF_API_TOKEN и CF_ZONE_ID в netbot.env.' : b.items.length ? `⛔ Закрыты в Cloudflare:\n${b.items.map((x) => `${x.ip} до ${new Date(x.until).toLocaleString('ru-RU', { timeZone: 'Asia/Tashkent' })}`).join('\n')}\nСнять: /unblock <ip>` : '⛔ Сейчас никто не заблокирован.', mainKeyboard(), edit); }
  if (action.startsWith('unb:')) { const ok = await extras.unblockIp(action.slice(4)); return reply(chat, ok ? `🔓 Адрес ${action.slice(4)} разблокирован` : 'Такого адреса в блокировках нет.', mainKeyboard(), edit); }
  if (action === 'outages') return reply(chat, health.outagesText(), mainKeyboard(), edit);
  if (action === 'restorecheck') {
    await reply(chat, '🧪 Проверяю последнюю копию мессенджера, это займёт несколько минут. Результат пришлю сообщением.', mainKeyboard(), edit);
    logAction('restorecheck');
    health.restoreCheck(true).then((r) => { if (!r) return api('sendMessage', { chat_id: chat, text: 'Проверка уже идёт или копий нет.' }); }).catch(() => {});
    return;
  }
  if (action === 'check') {
    const r = await health.checkSite();
    return reply(chat, `🌐 Проверка сайта\n${r.map((x) => `${x.ok ? '✅' : '🚨'} ${x.name}: ${x.ok ? `${x.ms} мс` : x.error || `ответ ${x.status}`}`).join('\n')}\n(Запрос идёт из NAS наружу и обратно через туннель Cloudflare.)`, mainKeyboard(), edit);
  }
  if (action === 'health') return reply(chat, healthText(await health.snapshot()), mainKeyboard(), edit);
  if (action === 'report') return reply(chat, reportText(7), mainKeyboard(), edit);
  if (action === 'projects') {
    const list = await listContainers();
    const bad = list.filter((c) => c.state !== 'running');
    const rows = list.filter((c) => c.restartable).map((c) => [{ text: `🔁 ${c.name}`, callback_data: `rs:${c.name}` }]);
    rows.push([{ text: '← Назад', callback_data: 'status' }]);
    const text = [`🧩 Контейнеров: ${list.length}, работает ${list.length - bad.length}`, ...bad.map((c) => `⚠️ ${c.name}: ${c.state}`), '', 'Перезапуск:'].join('\n');
    return reply(chat, text, { inline_keyboard: rows }, edit);
  }
  if (action.startsWith('rs:')) {
    const name = action.slice(3);
    if (!RESTARTABLE.has(name)) return;
    return reply(chat, `Перезапустить ${name}? Сервис будет недоступен около минуты.`, { inline_keyboard: [[{ text: 'Да, перезапустить', callback_data: `rsy:${name}` }, { text: 'Отмена', callback_data: 'projects' }]] }, edit);
  }
  if (action.startsWith('rsy:')) {
    const name = action.slice(4);
    await restartContainer(name);
    return reply(chat, `🔁 ${name} перезапускается…`, mainKeyboard(), edit);
  }
  if (action === 'settings') return reply(chat, settingsText(readStatus()), settingsKeyboard(), edit);
  if (action === 'speed') {
    const since = Date.now();
    askMeasure();
    await reply(chat, '⏳ Меряю скорость обоих портов, это займёт до минуты…', mainKeyboard(), edit);
    const s = await waitMeasured(since);
    return reply(chat, statusText(s), mainKeyboard());
  }
  if (action.startsWith('mode:')) {
    const dev = devOf(action.slice(5));
    if (!dev) return;
    setMode(dev);
    await new Promise((r) => setTimeout(r, 7000)); // the watchman looks every few seconds
    const s = readStatus();
    return reply(chat, `${dev === 'auto' ? 'Включён автоматический режим.' : `Закреплён ${label(dev)}.`}\n\n${statusText(s)}`, mainKeyboard(), edit);
  }
  if (action.startsWith('set:')) {
    const [, k, v] = action.split(':');
    try { setSettings({ [k]: v }); } catch { return; }
    await new Promise((r) => setTimeout(r, 7000));
    return reply(chat, settingsText(readStatus()), settingsKeyboard(), edit);
  }
}

const COMMANDS = { stats: 'stats', updates: 'updates', cleanup: 'cleanup', offsite: 'offsite', blocks: 'blocks', mailtest: 'mailtest', outages: 'outages', restorecheck: 'restorecheck', check: 'check', health: 'health', disks: 'health', month: 'month', lan: 'lan', report: 'report', projects: 'projects', containers: 'projects', start: 'start', status: 'status', speed: 'speed', settings: 'settings', auto: 'mode:auto', lan1: 'mode:lan1', lan2: 'mode:lan2' };

async function userCommand(cmd, arg, from, chat) {
  if (from !== OWNER) return api('sendMessage', { chat_id: chat, text: 'Это может только главный администратор.' });
  const id = String(arg || '').replace(/\D/g, '');
  const extra = extraUsers();
  if (cmd === 'adduser' && id && !OWNERS.includes(id) && !extra.includes(id)) extra.push(id);
  if (cmd === 'removeuser' && id) extra.splice(0, extra.length, ...extra.filter((x) => x !== id));
  if (cmd !== 'users' && id) logAction(cmd, id);
  if (cmd !== 'users') { put('allowed.json', JSON.stringify(extra)); syncChats(); }
  await api('sendMessage', { chat_id: chat, text: `Доступ к панели: ${[...OWNERS, ...extra].join(', ')}\n\n/adduser <id> — добавить, /removeuser <id> — убрать.\nНовый человек должен нажать Start у @lan_nasbot (и у бота уведомлений, чтобы получать сообщения о переключениях).` });
}

async function handle(u) {
  const m = u.message;
  const cb = u.callback_query;
  const from = String((m || cb)?.from?.id ?? '');
  if (!isAllowed(from)) { log('ignored a user that is not allowed'); return; }
  who.enterWith({ who: `${personName((m || cb).from)} (${from})` });
  try {
    if (cb) {
      await api('answerCallbackQuery', { callback_query_id: cb.id });
      await doAction(cb.data || '', cb.message.chat.id, cb.message.message_id);
    } else if (m?.text?.startsWith('/')) {
      const cmd = m.text.slice(1).split(/[@\s]/)[0].toLowerCase();
      if ((cmd === 'stats' || cmd === 'updates') && /\bnow\b/.test(m.text)) {
        await api('sendMessage', { chat_id: m.chat.id, text: 'Собираю, это займёт до минуты…' });
        if (cmd === 'stats') await extras.statsRun(); else await extras.updatesCheck();
        await doAction(cmd, m.chat.id);
      } else if (COMMANDS[cmd]) await doAction(COMMANDS[cmd], m.chat.id);
      else if (cmd === 'test') {
        const [, who, mins] = m.text.split(/\s+/);
        if (who === 'off') { enablePorts(); await api('sendMessage', { chat_id: m.chat.id, text: 'Тест отменён, порт возвращается.' }); }
        else { try { disablePort(who || '', mins || 5); await api('sendMessage', { chat_id: m.chat.id, text: `🧪 Отключаю ${who} на ${mins || 5} мин: сеть должна уйти на второй порт. Остановить: /test off` }); } catch { await api('sendMessage', { chat_id: m.chat.id, text: 'Формат: /test lan1 5 (порт и минуты, до 30), /test off — отменить.' }); } }
      } else if (cmd === 'snooze') {
        const mins = Number(m.text.split(/\s+/)[1]) || 60; await doAction(`snooze:${Math.min(1440, Math.max(1, mins))}`, m.chat.id);
      } else if (cmd === 'unsnooze') {
        await doAction('snooze:0', m.chat.id);
      } else if (cmd === 'unblock') {
        const ip = m.text.split(/\s+/)[1] || ''; await doAction(`unb:${ip}`, m.chat.id);
      } else if (cmd === 'name') {
        const [, key, ...rest] = m.text.split(/\s+/); const nm = rest.join(' ');
        const dev = health.lan().devices.find((d) => d.ip === key || String(d.mac).toLowerCase() === String(key).toLowerCase());
        if (!dev) await api('sendMessage', { chat_id: m.chat.id, text: 'Формат: /name 192.168.1.50 Телефон Ферузы (ip или mac из списка /lan). Пустое имя — стереть.' });
        else { const set = health.setLanName(dev.mac, nm); logAction('lanname', `${dev.mac} ${set}`); await api('sendMessage', { chat_id: m.chat.id, text: set ? `Устройство ${dev.ip} теперь называется «${set}».` : `Имя устройства ${dev.ip} стёрто.` }); }
      } else if (['adduser', 'removeuser', 'users'].includes(cmd)) await userCommand(cmd, m.text.split(/\s+/)[1], from, m.chat.id);
    }
  } catch (e) { log('handler error', e.message); }
}

async function poll() {
  await api('setMyCommands', { commands: [
    { command: 'status', description: 'Какой порт сейчас, скорость' },
    { command: 'speed', description: 'Измерить скорость сейчас' },
    { command: 'auto', description: 'Автоматический выбор порта' },
    { command: 'lan1', description: 'Закрепить LAN1' },
    { command: 'lan2', description: 'Закрепить LAN2' },
    { command: 'settings', description: 'Настройки' },
    { command: 'report', description: 'Отчёт за неделю' },
    { command: 'projects', description: 'Проекты и перезапуск' },
    { command: 'users', description: 'Кто имеет доступ' },
    { command: 'health', description: 'Диски, ИБП, память, мессенджер, копии' },
    { command: 'month', description: 'Отчёт сети за 30 дней' },
    { command: 'lan', description: 'Устройства в домашней сети' },
    { command: 'name', description: 'Назвать устройство: /name <ip или mac> <имя>' },
    { command: 'check', description: 'Проверить сайт снаружи' },
    { command: 'snooze', description: 'Тишина на N минут: /snooze 120' },
    { command: 'unsnooze', description: 'Вернуть уведомления' },
    { command: 'stats', description: 'Цифры мессенджера: люди, сообщения, рост' },
    { command: 'updates', description: 'Обновления и уязвимости' },
    { command: 'cleanup', description: 'Очистить старые образы Docker' },
    { command: 'offsite', description: 'Копия вне NAS (облако)' },
    { command: 'blocks', description: 'Заблокированные адреса' },
    { command: 'mailtest', description: 'Пробное письмо на почту' },
    { command: 'outages', description: 'Журнал сбоев интернета за год' },
    { command: 'restorecheck', description: 'Проверить, что копия открывается' },
    { command: 'test', description: 'Проверка: отключить порт на время' },
  ] }).catch(() => {});
  if (APP_URL) await api('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Панель', web_app: { url: APP_URL } } }).catch(() => {});
  let offset = 0;
  for (;;) {
    try {
      const r = await api('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] });
      if (!r.ok) { log('getUpdates', r.description); await new Promise((x) => setTimeout(x, 10000)); continue; }
      for (const u of r.result) { offset = u.update_id + 1; await handle(u); }
    } catch (e) {
      log('poll error', e.message);
      await new Promise((x) => setTimeout(x, 10000));
    }
  }
}

// ---- the mini app
function checkInitData(raw) {
  if (!raw || raw.length > 4096) return null;
  const p = new URLSearchParams(raw);
  const hash = p.get('hash');
  if (!hash) return null;
  p.delete('hash');
  const str = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(TOKEN).digest();
  const calc = crypto.createHmac('sha256', secret).update(str).digest('hex');
  const a = Buffer.from(calc); const b = Buffer.from(hash);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  if (Date.now() / 1000 - Number(p.get('auth_date') || 0) > 86400) return null;
  try { const u = JSON.parse(p.get('user') || '{}'); return isAllowed(u.id) ? u : null; } catch { return null; }
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const body = (req) => new Promise((res, rej) => { let b = ''; req.on('data', (c) => { b += c; if (b.length > 8192) { rej(new Error('big')); req.destroy(); } }); req.on('end', () => res(b)); });
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'POST' && url.pathname === '/internal/alert') {
      // from the messenger server (suspicious sign-ins): a shared secret, not Telegram's signature
      const given = Buffer.from(String(req.headers['x-secret'] || '')); const want = Buffer.from(process.env.NETBOT_SECRET || '');
      if (!want.length || given.length !== want.length || !crypto.timingSafeEqual(given, want)) return json(res, 401, { error: 'unauthorized' });
      const c = JSON.parse((await body(req)) || '{}');
      await alert(c.level === 'crit' ? 'crit' : 'warn', String(c.text || '').slice(0, 900));
      if (c.block && c.ip) extras.blockIp(String(c.ip), String(c.reason || 'много неудачных входов')).catch((e) => log('block', e.message));
      return json(res, 200, { ok: true });
    }
    if (url.pathname.startsWith('/api/')) {
      const au = checkInitData(req.headers['x-init-data']);
      if (!au) return json(res, 401, { error: 'unauthorized' });
      who.enterWith({ who: `${personName(au)} (${au.id}), панель` });
      if (req.method === 'GET' && url.pathname === '/api/status') return json(res, 200, { status: readStatus(), events: readEvents(10), now: Math.floor(Date.now() / 1000), snooze_until: snoozeUntil() });
      if (req.method === 'GET' && url.pathname === '/api/history') return json(res, 200, { points: readHistory(Math.min(30, Number(url.searchParams.get('days')) || 7)) });
      if (req.method === 'GET' && url.pathname === '/api/health') return json(res, 200, await health.snapshot());
      if (req.method === 'GET' && url.pathname === '/api/syshistory') return json(res, 200, { points: health.sysHistory(Math.min(14, Number(url.searchParams.get('days')) || 2)) });
      if (req.method === 'GET' && url.pathname === '/api/extras') return json(res, 200, { stats: extras.statsNow(), updates: extras.updates(), offsite: extras.offsiteStatus(), blocks: extras.blocksList() });
      if (req.method === 'GET' && url.pathname === '/api/cleanup') return json(res, 200, await extras.cleanupReport());
      if (req.method === 'POST' && url.pathname === '/api/cleanup') return json(res, 200, await extras.cleanupRun());
      if (req.method === 'POST' && url.pathname === '/api/offsite') { logAction('offsite_now'); extras.offsiteRun().catch(() => {}); return json(res, 200, { ok: true }); }
      if (req.method === 'POST' && url.pathname === '/api/unblock') { const c = JSON.parse((await body(req)) || '{}'); return json(res, 200, { ok: await extras.unblockIp(String(c.ip)) }); }
      if (req.method === 'GET' && url.pathname === '/api/outages') return json(res, 200, health.outages(365));
      if (req.method === 'GET' && url.pathname === '/api/upshistory') return json(res, 200, { points: health.upsHistory(Math.min(14, Number(url.searchParams.get('days')) || 7)) });
      if (req.method === 'POST' && url.pathname === '/api/restorecheck') { logAction('restorecheck'); health.restoreCheck(true).catch(() => {}); return json(res, 200, { ok: true }); }
      if (req.method === 'POST' && url.pathname === '/api/check') return json(res, 200, { results: await health.checkSite() });
      if (req.method === 'GET' && url.pathname === '/api/containers') return json(res, 200, { containers: await listContainers() });
      if (req.method === 'POST' && url.pathname === '/api/restart') {
        const c = JSON.parse((await body(req)) || '{}');
        await restartContainer(String(c.name));
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/api/cmd') {
        const c = JSON.parse((await body(req)) || '{}');
        if (c.cmd === 'mode') setMode(String(c.value));
        else if (c.cmd === 'measure') askMeasure();
        else if (c.cmd === 'settings') setSettings(c.values);
        else if (c.cmd === 'disable') disablePort(String(c.value), c.minutes);
        else if (c.cmd === 'enable') enablePorts();
        else if (c.cmd === 'snooze') setSnooze(c.minutes);
        else if (c.cmd === 'lanname') { const set = health.setLanName(String(c.mac), String(c.name ?? '')); logAction('lanname', `${c.mac} ${set}`); }
        else return json(res, 400, { error: 'bad_cmd' });
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: 'not_found' });
    }
    if (url.pathname === '/healthz') return json(res, 200, { ok: true });
    const file = url.pathname === '/' ? 'index.html' : path.basename(url.pathname);
    const f = path.join(PUBLIC_DIR, file);
    if (!TYPES[path.extname(file)] || !fs.existsSync(f)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)], 'cache-control': 'no-cache' });
    res.end(fs.readFileSync(f));
  } catch (e) {
    json(res, ['bad_mode', 'bad_value'].includes(e.message) ? 400 : 500, { error: e.message });
  }
}).listen(PORT, '0.0.0.0', () => log(`mini app on :${PORT}`));

// every message of the bot to the administrators goes through here: in quiet hours only the important ones come at once
function settingsEnv() {
  const o = {};
  try { for (const l of fs.readFileSync(path.join(CTL, 'settings.env'), 'utf8').split('\n')) { const m = /^([A-Z_]+)=([0-9a-z]+)$/.exec(l); if (m) o[m[1]] = m[2]; } } catch { /* defaults */ }
  return o;
}
const snoozeUntil = () => { try { return Number(fs.readFileSync(path.join(CTL, 'snooze'), 'utf8')) || 0; } catch { return 0; } };
function setSnooze(minutes) {
  const m = Number(minutes);
  if (!Number.isInteger(m) || m < 0 || m > 1440) throw new Error('bad_value');
  if (m === 0) { try { fs.unlinkSync(path.join(CTL, 'snooze')); } catch { /* not set */ } logAction('snooze', 'off'); return 0; }
  const until = Math.floor(Date.now() / 1000) + m * 60;
  put('snooze', String(until)); logAction('snooze', `${m} min`);
  return until;
}
function quietNow() {
  if (snoozeUntil() > Date.now() / 1000) return true;   // a pause for an hour or so: only the important ones
  const c = settingsEnv();
  if (c.VACATION === 'on') return true;   // on holiday: only the important ones, the whole day
  if (c.QUIET !== 'on') return false;
  const from = Number(c.QUIET_FROM ?? 23); const to = Number(c.QUIET_TO ?? 7);
  const h = (new Date().getUTCHours() + 5) % 24;
  return from > to ? h >= from || h < to : h >= from && h < to;
}
// everything the bot says is also written to a file the messenger reads into the journal of the administrators: when Telegram is not reachable the messages are still there
const noticesFile = path.join(CTL, 'notices.log');
function notice(level, text) {
  try { fs.appendFileSync(noticesFile, `${Date.now()}|${level}|${String(text).replace(/[\r\n]+/g, ' / ').replace(/\|/g, '¦').slice(0, 400)}\n`, { mode: 0o666 }); } catch { /* never stops a message */ }
}
setInterval(() => { try { const l = fs.readFileSync(noticesFile, 'utf8').trim().split('\n'); if (l.length > 600) fs.writeFileSync(noticesFile, l.slice(-400).join('\n') + '\n'); } catch { /* none */ } }, 3_600_000).unref();
// a message that Telegram did not take is kept and tried again every minute for a day
const outbox = [];
async function deliver(id, text, kb) {
  try {
    const r = await api('sendMessage', { chat_id: id, text, ...(kb ? { reply_markup: kb } : {}) });
    return !!r.ok || [400, 403].includes(r.error_code);   // blocked by the person or a bad request: no use to repeat
  } catch { return false; }
}
// when Telegram has not taken a message for five minutes it goes by e-mail too (the same Resend service the messenger uses), one letter for all of them
const MAIL_TO = process.env.NETBOT_MAIL_TO || '';
async function sendMail(subject, text) {
  if (!MAIL_TO || !process.env.RESEND_API_KEY || !process.env.EMAIL_FROM) return false;
  try {
    const r = await fetch(`${process.env.RESEND_API_BASE || 'https://api.resend.com'}/emails`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.RESEND_API_KEY}` }, body: JSON.stringify({ from: process.env.EMAIL_FROM, to: [MAIL_TO], subject, text }), signal: AbortSignal.timeout(15000) });
    return r.ok;
  } catch { return false; }
}
setInterval(async () => {
  const late = outbox.filter((m) => !m.mailed && Date.now() - m.at > 300_000);
  if (late.length && await sendMail('NAS: сообщения не дошли в Telegram', ['Telegram не принимает сообщения больше 5 минут. Вот что не дошло:', ...new Set(late.map((m) => m.text.split(String.fromCharCode(10)).slice(1).join(String.fromCharCode(10))))].join(String.fromCharCode(10, 10)))) for (const m of late) m.mailed = true;
}, 60_000).unref();
setInterval(async () => {
  for (let i = 0; i < outbox.length;) {
    const m = outbox[i];
    if (Date.now() - m.at > 86_400_000 || await deliver(m.id, m.text, m.kb)) outbox.splice(i, 1); else i += 1;
  }
}, 60_000).unref();
async function alert(level, text, kb) {
  notice(level, text);
  if (level !== 'crit' && quietNow()) {
    const hh = String((new Date().getUTCHours() + 5) % 24).padStart(2, '0');
    fs.appendFileSync(path.join(CTL, 'quiet.bot'), `${hh}:${String(new Date().getUTCMinutes()).padStart(2, '0')} ${text.split('\n')[0]}\n`, { mode: 0o666 });
    return;
  }
  for (const id of allAllowed()) if (!(await deliver(id, text, kb)) && outbox.length < 200) outbox.push({ id, text: `⏳ (доставлено с опозданием)\n${text}`, kb, at: Date.now() });
}
setInterval(async () => {
  const f = path.join(CTL, 'quiet.bot');
  if (quietNow() || !fs.existsSync(f)) return;
  const text = fs.readFileSync(f, 'utf8').trim();
  fs.unlinkSync(f);
  if (text) await tellAll(`🌙 Пока был тихий режим:\n${text.split('\n').slice(-30).join('\n')}`);
}, 60000).unref();
const health = createHealth({ CTL, alert, docker, readStatus, log, logAction: (a, d) => who.run({ who: 'бот (сам)' }, () => logAction(a, d)) });
health.start();
const extras = createExtras({ CTL, alert, docker, log, logAction: (a, d) => who.run({ who: 'бот (сам)' }, () => logAction(a, d)) });
extras.start();

// the watchman must keep writing its state; if it goes quiet everybody with access is told (and told again when it is back)
let silent = false;
async function tellAll(text) { notice('crit', text); for (const id of allAllowed()) if (!(await deliver(id, text)) && outbox.length < 200) outbox.push({ id, text: `⏳ (доставлено с опозданием)
${text}`, at: Date.now() }); }
setInterval(async () => {
  const st = readStatus();
  const age = st ? Math.round(Date.now() / 1000 - st.ts) : 9999;
  if (age > 90 && !silent) { silent = true; await tellAll(`🚨 Сторож сети молчит ${age > 9000 ? '' : `${age} с`}. Автопереключение портов не работает. Проверьте контейнер netfailover.`); }
  else if (age <= 30 && silent) { silent = false; await tellAll('✅ Сторож сети снова работает'); }
}, 15000).unref();
// every Monday at 9:00 (Tashkent) a report of the week
setInterval(async () => {
  const t = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tashkent' }));
  const day = t.toISOString().slice(0, 10);
  if (t.getDay() !== 1 || t.getHours() !== 9) return;
  let last = ''; try { last = fs.readFileSync(path.join(CTL, 'report.last'), 'utf8'); } catch { /* never */ }
  if (last === day) return;
  put('report.last', day);
  await tellAll(reportText(7));
}, 5 * 60000).unref();
try { syncChats(); } catch (e) { log('could not write the list of recipients', e.message); }

if (process.env.NO_POLL !== '1') poll();
