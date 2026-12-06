// More duties of the NAS bot: the space Docker can give back, the numbers of the messenger (from a copy of the database, so the live one is never
// loaded), updates and vulnerabilities, the copy outside the NAS, and the blocking of an address that guesses passwords (through Cloudflare).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { deleteObject, uploadFile } from './offsite.mjs';

export function createExtras({ CTL, alert, docker, log, logAction = () => {} }) {
  const BACKUP_DIR = process.env.NETBOT_BACKUP_DIR || '/host/volume1/storage/suhbat/backups';
  const tashDay = (t = Date.now()) => new Date(t + 5 * 3600000).toISOString().slice(0, 10);
  const tashHour = () => new Date(Date.now() + 5 * 3600000).getUTCHours();
  const gb = (n) => (n >= 1e11 ? Math.round(n / 1e9) : Math.round(n / 1e8) / 10);

  // ---- small memory of what was done and told (a file, so a restart does not repeat it)
  const stateFile = path.join(CTL, 'extras.json');
  let st = {}; try { st = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* none yet */ }
  const saveState = () => { try { fs.writeFileSync(stateFile, JSON.stringify(st), { mode: 0o666 }); } catch { /* ignore */ } };
  function raise(key, level, text, everySec = 86400, kb) {
    const t = Date.now() / 1000; const told = (st.told ||= {});
    if (told[key] && t - told[key] < everySec) return;
    told[key] = t; saveState(); alert(level, text, kb);
  }
  const lowest = (cmd) => { try { os.setPriority(cmd.pid, 19); } catch { /* not allowed */ } };
  const newestBackup = () => {
    try {
      return fs.readdirSync(BACKUP_DIR).filter((n) => /^db-.*\.db$/.test(n)).map((n) => ({ n, f: path.join(BACKUP_DIR, n), m: fs.statSync(path.join(BACKUP_DIR, n)).mtimeMs }))
        .filter((x) => Date.now() - x.m > 600_000).sort((a, b) => b.m - a.m)[0] || null;
    } catch { return null; }
  };

  // ---- the space Docker can give back: images that no container uses (and are older than 30 days) and the cache of builds
  async function cleanupReport() {
    const r = await docker('GET', '/system/df');
    if (r.status !== 200) throw new Error('docker');
    const j = JSON.parse(r.body); const old = Date.now() / 1000 - 30 * 86400;
    const imgs = (j.Images || []).filter((i) => i.Containers === 0 && i.Created < old);
    const cache = (j.BuildCache || []).filter((c) => !c.InUse);
    const nameOf = (i) => (i.RepoTags?.find((t) => t !== '<none>:<none>') || (i.RepoDigests?.[0] || '').split('@')[0] || `без имени (${i.Id.replace('sha256:', '').slice(0, 12)})`);
    const list = imgs.map((i) => ({ name: nameOf(i), size: i.Size || 0, days: Math.round((Date.now() / 1000 - i.Created) / 86400), tagged: !!i.RepoTags?.some((t) => t !== '<none>:<none>') })).sort((a, b) => b.size - a.size);
    const kinds = {}; for (const c of cache) { const k = ({ regular: 'слои сборки', 'source.local': 'исходные файлы сборки', 'exec.cachemount': 'кэш пакетов (npm, apk)', frontend: 'шаблоны сборки', internal: 'служебное' })[c.Type] || c.Type || 'прочее'; const x = (kinds[k] ||= { n: 0, bytes: 0 }); x.n += 1; x.bytes += c.Size || 0; }
    return { images: { n: imgs.length, bytes: imgs.reduce((a, i) => a + (i.Size || 0), 0), names: list.slice(0, 6).map((x) => x.name), list: list.slice(0, 40), more: Math.max(0, list.length - 40) }, cache: { n: cache.length, bytes: cache.reduce((a, c) => a + (c.Size || 0), 0), kinds: Object.entries(kinds).map(([name, v]) => ({ name, ...v })).sort((a, b) => b.bytes - a.bytes) }, layers: j.LayersSize || 0 };
  }
  async function cleanupRun() {
    const f = encodeURIComponent(JSON.stringify({ dangling: ['false'], until: ['720h'] }));
    const a = await docker('POST', `/images/prune?filters=${f}`);
    const b = await docker('POST', `/build/prune?all=true&filters=${encodeURIComponent(JSON.stringify({ until: ['720h'] }))}`);
    const freed = (JSON.parse(a.body || '{}').SpaceReclaimed || 0) + (JSON.parse(b.body || '{}').SpaceReclaimed || 0);
    logAction('cleanup', `${gb(freed)} GB`);
    return { freed };
  }
  async function cleanupWeekly() {
    const t = new Date(Date.now() + 5 * 3600000);
    if (t.getUTCDay() !== 1 || t.getUTCHours() !== 9 || st.cleanupDay === tashDay()) return;
    st.cleanupDay = tashDay(); saveState();
    const r = await cleanupReport(); const total = r.images.bytes + r.cache.bytes;
    if (total > 5e9) alert('info', `🧹 Docker может отдать до ${gb(total)} ГБ: ${r.images.n} образов, которые не использует ни один контейнер и которым больше 30 дней, и кэш сборки ${gb(r.cache.bytes)} ГБ (оценка с запасом: общие слои считаются повторно). Очистить: /cleanup`);
  }

  // ---- the numbers of the messenger, read from the newest copy of the database in another process of the lowest priority
  const statsFile = path.join(CTL, 'stats.json');
  let stats = null; try { stats = JSON.parse(fs.readFileSync(statsFile, 'utf8')); } catch { /* none yet */ }
  let statsRunning = false;
  const STATS_CODE = `
    const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1],{readOnly:true});
    const one=(s,...a)=>{try{return db.prepare(s).get(...a)}catch{return null}};
    const all=(s,...a)=>{try{return db.prepare(s).all(...a)}catch{return null}};
    const mx=one('SELECT MAX(created_at) AS m FROM messages')?.m||0;const ms=mx>1e12;const now=Date.now();
    const T=(d)=>ms?now-d*864e5:(now-d*864e5)/1000;const DAY=ms?864e5:86400;
    const users={total:one('SELECT COUNT(*) AS c FROM users')?.c,new7:one('SELECT COUNT(*) AS c FROM users WHERE created_at>=?',T(7))?.c,new30:one('SELECT COUNT(*) AS c FROM users WHERE created_at>=?',T(30))?.c,
      active1:one('SELECT COUNT(*) AS c FROM users WHERE last_seen>=?',T(1))?.c,active7:one('SELECT COUNT(*) AS c FROM users WHERE last_seen>=?',T(7))?.c,active30:one('SELECT COUNT(*) AS c FROM users WHERE last_seen>=?',T(30))?.c};
    let perDay=all('SELECT CAST((?-created_at)/? AS INTEGER) AS d, COUNT(*) AS c FROM messages WHERE created_at>=? AND import_key IS NULL GROUP BY d',ms?now:now/1000,DAY,T(14));
    if(!perDay)perDay=all('SELECT CAST((?-created_at)/? AS INTEGER) AS d, COUNT(*) AS c FROM messages WHERE created_at>=? GROUP BY d',ms?now:now/1000,DAY,T(14));
    const days=Array(14).fill(0);for(const r of perDay||[])if(r.d>=0&&r.d<14)days[r.d]=r.c;
    const files=one('SELECT COUNT(*) AS c, COALESCE(SUM(size),0) AS s FROM files');
    console.log(JSON.stringify({users,messages:{total:one('SELECT COUNT(*) AS c FROM messages')?.c,per_day:days},files:{count:files?.c,bytes:files?.s},chats:one('SELECT COUNT(*) AS c FROM chats')?.c}));`;
  async function statsRun() {
    if (statsRunning) return null;
    const b = newestBackup(); if (!b) return null;
    statsRunning = true;
    const res = await new Promise((resolve) => {
      let out = ''; let err = '';
      const p = spawn(process.execPath, ['-e', STATS_CODE, b.f], { stdio: ['ignore', 'pipe', 'pipe'] }); lowest(p);
      const kill = setTimeout(() => p.kill('SIGKILL'), 20 * 60_000);
      p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (err += d));
      p.on('close', () => { clearTimeout(kill); try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch { resolve({ error: (err || 'no result').slice(0, 160) }); } });
    });
    statsRunning = false;
    if (res.error) { log('stats', res.error); return null; }
    stats = { ts: Math.floor(Date.now() / 1000), from: b.n, ...res, db_bytes: fs.statSync(b.f).size };
    const hist = (st.statsHist ||= {}); hist[tashDay()] = { users: res.users.total, active7: res.users.active7, messages: res.messages.total, files: res.files.bytes, db: stats.db_bytes };
    for (const k of Object.keys(hist).sort().slice(0, Math.max(0, Object.keys(hist).length - 400))) delete hist[k];
    saveState();
    try { fs.writeFileSync(statsFile, JSON.stringify({ ...stats, hist }), { mode: 0o666 }); } catch { /* ignore */ }
    return stats;
  }
  const statsNow = () => (stats ? { ...stats, hist: st.statsHist || {} } : null);
  function statsText() {
    const s = stats; if (!s) return 'Цифры мессенджера ещё не собраны (сбор раз в сутки около 5 утра, или: /stats now).';
    const sum7 = s.messages.per_day.slice(0, 7).reduce((a, b) => a + b, 0);
    const h = Object.entries(st.statsHist || {}).sort(([a], [b]) => (a < b ? -1 : 1)); const old = h.find(([d]) => d >= tashDay(Date.now() - 30 * 86400000)); const last = h.at(-1);
    const grow = old && last && old[0] !== last[0] ? ` (за ${Math.round((Date.parse(last[0]) - Date.parse(old[0])) / 86400000)} дн. файлов ${last[1].files >= old[1].files ? '+' : '−'}${gb(Math.abs(last[1].files - old[1].files))} ГБ, база ${last[1].db >= old[1].db ? '+' : '−'}${gb(Math.abs(last[1].db - old[1].db))} ГБ)` : '';
    return [`📈 Мессенджер (по копии ${s.from.replace(/^db-|\.db$/g, '')})`, `Пользователей: ${s.users.total} (новых за неделю ${s.users.new7}, за месяц ${s.users.new30})`, `Заходили: за сутки ${s.users.active1}, за неделю ${s.users.active7}, за месяц ${s.users.active30}`, `Сообщений: всего ${s.messages.total}, за 7 дней ${sum7}, вчера ${s.messages.per_day[1] ?? 0}, сегодня ${s.messages.per_day[0] ?? 0}`, `Чатов: ${s.chats}; файлов: ${s.files.count} (${gb(s.files.bytes)} ГБ); база ${gb(s.db_bytes)} ГБ${grow}`].join('\n');
  }

  // ---- updates: the newest Node of the major version in use, and the known holes in the libraries of the messenger (npm advisories)
  const LOCK = process.env.NETBOT_LOCKFILE || '/app/package-lock.json';
  const vnum = (v) => String(v).replace(/^v/, '').split('.').map(Number);
  const newer = (a, b) => { const x = vnum(a); const y = vnum(b); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };
  async function updatesCheck() {
    const out = { at: Math.floor(Date.now() / 1000), node: null, vulns: null, errors: [] };
    try {
      const idx = await (await fetch('https://nodejs.org/dist/index.json', { signal: AbortSignal.timeout(20000) })).json();
      const major = process.version.split('.')[0];
      const latest = idx.find((x) => x.version.startsWith(`${major}.`))?.version;
      out.node = { current: process.version, latest, outdated: !!latest && newer(latest, process.version) };
    } catch { out.errors.push('Node: нет ответа nodejs.org'); }
    try {
      const lock = JSON.parse(fs.readFileSync(LOCK, 'utf8')); const pk = {};
      for (const [k, v] of Object.entries(lock.packages || {})) {
        if (!k.includes('node_modules/') || v.dev || !v.version) continue;
        const name = k.slice(k.lastIndexOf('node_modules/') + 13); (pk[name] ||= new Set()).add(v.version);
      }
      const body = Object.fromEntries(Object.entries(pk).map(([k, v]) => [k, [...v]]));
      const r = await fetch('https://registry.npmjs.org/-/npm/v1/security/advisories/bulk', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
      const adv = await r.json(); const list = [];
      for (const [name, arr] of Object.entries(adv)) for (const a of arr) list.push({ name, severity: a.severity, title: String(a.title).slice(0, 90) });
      const by = {}; for (const a of list) by[a.severity] = (by[a.severity] || 0) + 1;
      out.vulns = { total: list.length, by, serious: list.filter((a) => ['high', 'critical'].includes(a.severity)).slice(0, 6), packages: Object.keys(body).length };
    } catch (e) { out.errors.push(`Уязвимости: ${e.code === 'ENOENT' ? 'нет файла зависимостей в образе' : 'не удалось проверить'}`); }
    st.updates = out; saveState();
    return out;
  }
  function updatesText(u) {
    if (!u) return 'Проверка обновлений ещё не проводилась (раз в неделю по понедельникам, или /updates now).';
    const L = ['🔄 Обновления'];
    if (u.node) L.push(u.node.outdated ? `• Node.js: у вас ${u.node.current}, вышла ${u.node.latest}. Чтобы обновить, пересоберите мессенджер с --pull` : `• Node.js ${u.node.current}: свежая версия`);
    if (u.vulns) L.push(u.vulns.total ? `• Уязвимости в библиотеках: ${u.vulns.total} (${Object.entries(u.vulns.by).map(([k, v]) => `${k}: ${v}`).join(', ')})${u.vulns.serious.length ? `\n${u.vulns.serious.map((a) => `  – ${a.name}: ${a.title} (${a.severity})`).join('\n')}` : ''}` : `• Известных уязвимостей в ${u.vulns.packages} библиотеках нет`);
    for (const e of u.errors) L.push(`• ${e}`);
    return L.join('\n');
  }
  async function updatesWeekly() {
    const t = new Date(Date.now() + 5 * 3600000);
    if (t.getUTCDay() !== 1 || t.getUTCHours() !== 9 || st.updatesDay === tashDay()) return;
    st.updatesDay = tashDay(); saveState();
    const u = await updatesCheck();
    if (u.node?.outdated || u.vulns?.serious.length) alert('warn', updatesText(u));
  }

  // ---- the copy outside the NAS (S3-compatible storage), once a day; it is off until the keys are put into netbot.env
  const S3 = () => (process.env.OFFSITE_S3_ENDPOINT && process.env.OFFSITE_S3_BUCKET && process.env.OFFSITE_S3_KEY && process.env.OFFSITE_S3_SECRET && process.env.OFFSITE_PASSPHRASE
    ? { endpoint: process.env.OFFSITE_S3_ENDPOINT, bucket: process.env.OFFSITE_S3_BUCKET, key: process.env.OFFSITE_S3_KEY, secret: process.env.OFFSITE_S3_SECRET, region: process.env.OFFSITE_S3_REGION || 'auto', pass: process.env.OFFSITE_PASSPHRASE } : null);
  let offsiteRunning = false;
  async function offsiteRun() {
    const cfg = S3(); if (!cfg || offsiteRunning) return null;
    const b = newestBackup(); if (!b) return null;
    const o = (st.offsite ||= { names: [] });
    if (o.names.includes(b.n)) return { skipped: true };
    offsiteRunning = true; const t0 = Date.now();
    try {
      const r = await uploadFile(cfg, b.f, `suhbat/${b.n}.gz.enc`);
      o.names.push(b.n); o.last_ok = Math.floor(Date.now() / 1000); o.last_name = b.n; o.sent = r.sent; o.bytes = r.bytes; o.error = null;
      const keep = Number(process.env.OFFSITE_KEEP || 14);
      while (o.names.length > keep) { const old = o.names.shift(); await deleteObject(cfg, `suhbat/${old}.gz.enc`).catch(() => {}); }
      saveState(); logAction('offsite', b.n);
      alert('info', `☁️ Копия вне NAS: ${b.n} выгружена (${gb(r.bytes)} ГБ → ${gb(r.sent)} ГБ в сжатом и зашифрованном виде, ${Math.round((Date.now() - t0) / 60000)} мин). Хранится последних: ${o.names.length}`);
      return r;
    } catch (e) {
      o.error = String(e.message).slice(0, 200); saveState();
      raise('offsite:fail', 'warn', `☁️ Копия вне NAS не выгрузилась: ${o.error}`, 6 * 3600);
      return { error: o.error };
    } finally { offsiteRunning = false; }
  }
  function offsiteStatus() {
    const o = st.offsite || {};
    return { configured: !!S3(), running: offsiteRunning, last_ok: o.last_ok || null, last_name: o.last_name || null, bytes: o.bytes || null, sent: o.sent || null, error: o.error || null, count: (o.names || []).length };
  }
  async function offsiteDaily() {
    if (!S3()) return;
    if (tashHour() === 5 && st.offsiteDay !== tashDay()) { st.offsiteDay = tashDay(); saveState(); await offsiteRun(); }
    const o = st.offsite || {};
    if (o.last_ok && Date.now() / 1000 - o.last_ok > 36 * 3600) raise('offsite:old', 'warn', `☁️ Копия вне NAS не обновлялась больше 36 часов (последняя ${o.last_name})`, 86400);
  }

  // ---- an address that guesses passwords is closed in Cloudflare for a day (needs CF_API_TOKEN and CF_ZONE_ID in netbot.env)
  const CF = () => (process.env.CF_API_TOKEN && process.env.CF_ZONE_ID ? { token: process.env.CF_API_TOKEN, zone: process.env.CF_ZONE_ID } : null);
  const NEVER = new Set(String(process.env.NETBOT_NEVER_BLOCK || '').split(',').map((x) => x.trim()).filter(Boolean));
  const isPrivate = (ip) => /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|0\.)/.test(ip) || ip === '::1' || /^(fc|fd|fe80)/i.test(ip);
  const cfCall = async (cf, method, p, body) => {
    const r = await fetch(`https://api.cloudflare.com/client/v4${p}`, { method, headers: { authorization: `Bearer ${cf.token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    if (!j.success) throw new Error(j.errors?.[0]?.message || `Cloudflare ${r.status}`);
    return j.result;
  };
  const blocks = () => (st.blocks ||= {});
  async function blockIp(ip, reason = '') {
    const cf = CF(); ip = String(ip || '').trim();
    if (!cf) return { skipped: 'no_cloudflare' };
    if (!net.isIP(ip) || isPrivate(ip) || NEVER.has(ip)) return { skipped: 'protected' };
    if (blocks()[ip]) return { skipped: 'already' };
    const hours = Number(process.env.NETBOT_BLOCK_HOURS || 24);
    const r = await cfCall(cf, 'POST', `/zones/${cf.zone}/firewall/access_rules/rules`, { mode: 'block', configuration: { target: net.isIPv6(ip) ? 'ip6' : 'ip', value: ip }, notes: `NAS bot: ${String(reason).slice(0, 80)}, until ${new Date(Date.now() + hours * 3600000).toISOString().slice(0, 16)}Z` });
    blocks()[ip] = { id: r.id, until: Date.now() + hours * 3600000, reason: String(reason).slice(0, 80) }; saveState();
    logAction('block', ip);
    alert('warn', `⛔ Адрес ${ip} закрыт в Cloudflare на ${hours} ч: подбор паролей (${reason}). Если это свой человек: /unblock ${ip}`, { inline_keyboard: [[{ text: '🔓 Разблокировать', callback_data: `unb:${ip}` }]] });
    return { ok: true };
  }
  async function unblockIp(ip) {
    const cf = CF(); const b = blocks()[ip];
    if (!cf || !b) return false;
    await cfCall(cf, 'DELETE', `/zones/${cf.zone}/firewall/access_rules/rules/${b.id}`).catch(() => {});
    delete blocks()[ip]; saveState(); logAction('unblock', ip);
    return true;
  }
  async function sweepBlocks() { for (const [ip, b] of Object.entries(blocks())) if (b.until < Date.now()) await unblockIp(ip); }
  const blocksList = () => ({ configured: !!CF(), items: Object.entries(blocks()).map(([ip, b]) => ({ ip, until: b.until, reason: b.reason })) });

  function start() {
    const safe = (fn) => async () => { try { await fn(); } catch (e) { log('extras', e.message); } };
    setInterval(safe(cleanupWeekly), 600_000).unref();
    setInterval(safe(updatesWeekly), 600_000).unref();
    setInterval(safe(offsiteDaily), 600_000).unref();
    setInterval(safe(sweepBlocks), 600_000).unref();
    setInterval(safe(async () => { if (tashHour() === 5 && st.statsDay !== tashDay()) { st.statsDay = tashDay(); saveState(); await statsRun(); } }), 600_000).unref();
    if (!stats) setTimeout(safe(statsRun), 120_000).unref();
  }
  return { start, cleanupReport, cleanupRun, statsRun, statsNow, statsText, updatesCheck, updatesText, updates: () => st.updates || null, offsiteRun, offsiteStatus, blockIp, unblockIp, blocksList };
}
