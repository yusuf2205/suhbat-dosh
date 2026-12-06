// Warnings about sign-ins that look wrong go to the NAS bot (a separate container), which passes them on to the administrators in Telegram.
// Nothing is sent unless NETBOT_SECRET is set; a failure to deliver never touches the sign-in itself.
const URL_ = process.env.NETBOT_URL || 'http://netbot:3900';
const SECRET = process.env.NETBOT_SECRET || '';

export function netAlert(level, text, extra = {}) {
  if (!SECRET) return;
  fetch(`${URL_}/internal/alert`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-secret': SECRET }, body: JSON.stringify({ level, text: String(text).slice(0, 900), ...extra }), signal: AbortSignal.timeout(5000),
  }).catch(() => {});
}

const WINDOW = 600_000;
const BLOCK_AT = Number(process.env.NETBOT_BLOCK_AT) || 15;   // so many failures from one address in ten minutes: the bot may close it in Cloudflare (when it is set up)
const byIp = new Map();      // ip -> times of failed sign-ins
const byLogin = new Map();   // an administrator's login -> times
const told = new Map();      // what was already reported, and when (once an hour)

function recent(map, key, t) {
  const list = (map.get(key) || []).filter((x) => t - x < WINDOW);
  list.push(t);
  map.set(key, list);
  if (map.size > 5000) for (const [k, v] of map) if (!v.length || t - v[v.length - 1] > WINDOW) map.delete(k);
  return list.length;
}
function once(key, t) {
  if (t - (told.get(key) || 0) < 3_600_000) return false;
  told.set(key, t);
  return true;
}

/** A failed sign-in. Many from one address, or several against an administrator, are reported. */
export function loginFailed(ip, login, adminTarget) {
  const t = Date.now();
  const n = recent(byIp, ip || '?', t);
  if (n >= 8 && once(`ip:${ip}`, t)) netAlert('warn', `🚨 Много неудачных входов с IP ${ip || '—'}: ${n} за 10 минут (последний логин: ${String(login).slice(0, 40)})`, n >= BLOCK_AT ? { ip, block: true, reason: `${n} неудачных входов за 10 минут` } : {});
  if (adminTarget) {
    const m = recent(byLogin, String(login).toLowerCase(), t);
    if (m >= 3 && once(`adm:${login}`, t)) netAlert('crit', `🚨 Подбирают пароль администратора «${String(login).slice(0, 40)}»: ${m} неудачных входов за 10 минут, IP ${ip || '—'}`);
  }
}

export function adminNewDevice(user, device, ip) {
  netAlert('crit', `🔐 Вход администратора ${user.name || user.username || user.id} с нового устройства\nУстройство: ${String(device).slice(0, 90) || '—'}\nIP: ${ip || '—'}\nЕсли это были не вы — завершите сессию в админке.`);
}
