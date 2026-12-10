// What the bot knows about the NAS itself: disks, the health of the disks (SMART), the UPS, memory and load, and whether the messenger answers.
// Everything is read-only; the only action (restart of the messenger) is offered as a button in a message and needs a confirmation.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

export function createHealth({ CTL, alert, docker, readStatus, log, logAction = () => {} }) {
  const dockerGet = (p, binary) => docker('GET', p, binary);
  const MESSENGER = process.env.NETBOT_MESSENGER || 'suhbat-suhbat-1';
  const MESSENGER_URL = process.env.NETBOT_MESSENGER_URL || 'http://suhbat:3000/healthz';
  const DISKS = String(process.env.NETBOT_DISKS || '/host/volume1=Основной том,/host/volume3=Том 3')
    .split(',').map((x) => { const i = x.indexOf('='); return { path: x.slice(0, i).trim(), label: x.slice(i + 1).trim() }; }).filter((d) => d.path);
  const SILENT = new Set(String(process.env.NETBOT_DISKS_SILENT || '').split(',').map((x) => x.trim()).filter(Boolean));   // shown, never reported (a disk that is full on purpose)

  // ---- reported once, and again after a while if the problem stays
  const stateFile = path.join(CTL, 'alerts.json');
  let told = {};
  try { told = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* none yet */ }
  const save = () => { try { fs.writeFileSync(stateFile, JSON.stringify(told), { mode: 0o666 }); } catch { /* ignore */ } };
  function raise(key, level, text, everySec = 86400, kb) {
    const t = Date.now() / 1000;
    if (told[key] && t - told[key] < everySec) return;
    told[key] = t; save(); alert(level, text, kb);
  }
  function clear(key, text, level = 'info') {
    if (!(key in told)) return;
    delete told[key]; save();
    if (text) alert(level, text);
  }

  // ---- disks
  function disks() {
    return DISKS.map((d) => {
      try {
        const f = fs.statfsSync(d.path);
        const total = f.blocks * f.bsize; const free = f.bavail * f.bsize;
        return { path: d.path, label: d.label, total, free, pct_free: total ? Math.round((free / total) * 1000) / 10 : 0, silent: SILENT.has(d.path), days_left: forecast(d.path, free) };
      } catch { return { path: d.path, label: d.label, total: 0, free: 0, pct_free: 0, error: true, silent: true }; }
    });
  }
  const gb = (n) => (n / 1e9 >= 100 ? Math.round(n / 1e9) : Math.round(n / 1e8) / 10);
  const WARN_PCT = Number(process.env.NETBOT_DISK_WARN) || 15;   // a warning below this share of free space
  const CRIT_PCT = Number(process.env.NETBOT_DISK_CRIT) || 8;
  function checkDisks() {
    for (const d of disks()) {
      if (d.silent) continue;
      const k = `disk:${d.path}`;
      if (d.pct_free < CRIT_PCT) raise(`${k}:crit`, 'crit', `💽 Место на диске «${d.label}» почти закончилось: свободно ${d.pct_free}% (${gb(d.free)} ГБ из ${gb(d.total)})`, 86400);
      else if (d.pct_free < WARN_PCT) { clear(`${k}:crit`); raise(`${k}:warn`, 'warn', `💽 На диске «${d.label}» остаётся мало места: ${d.pct_free}% (${gb(d.free)} ГБ из ${gb(d.total)})`, 86400 * 3); }
      else if (d.pct_free > WARN_PCT + 3) { clear(`${k}:crit`); clear(`${k}:warn`); }
    }
  }

  // ---- SMART (written by the smartwatch container)
  function smart() {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(CTL, 'smart.json'), 'utf8')); } catch { return { ts: 0, devices: [] }; }
    const devices = (j.devices || []).map((r) => {
      const name = r.device?.name || '?';
      const out = { name, model: r.model_name || r.device?.info_name || name, ok: r.smart_status?.passed !== false, temp: r.temperature?.current ?? null, hours: r.power_on_time?.hours ?? null, problems: [] };
      if (!Object.keys(r).length || r.smart_status === undefined) { out.ok = null; out.unknown = true; return out; }
      const nv = r.nvme_smart_health_information_log;
      if (nv) {
        out.kind = 'nvme'; out.used = nv.percentage_used; out.media_errors = nv.media_errors;
        if (nv.critical_warning) out.problems.push(`предупреждение контроллера (код ${nv.critical_warning})`);
        if (nv.media_errors > 0) out.problems.push(`ошибки носителя: ${nv.media_errors}`);
        if (nv.percentage_used >= 80) out.problems.push(`ресурс израсходован на ${nv.percentage_used}%`);
        if ((out.temp ?? 0) >= 75) out.problems.push(`температура ${out.temp}°C`);
      } else {
        out.kind = r.rotation_rate ? 'hdd' : 'ssd';
        const attr = (id) => r.ata_smart_attributes?.table?.find((a) => a.id === id)?.raw?.value;
        out.realloc = attr(5) ?? 0; out.pending = attr(197) ?? 0; out.uncorrectable = attr(198) ?? 0;
        if (out.realloc > 0) out.problems.push(`переназначенных секторов: ${out.realloc}`);
        if (out.pending > 0) out.problems.push(`нестабильных секторов: ${out.pending}`);
        if (out.uncorrectable > 0) out.problems.push(`неисправимых ошибок: ${out.uncorrectable}`);
        if ((out.temp ?? 0) >= (out.kind === 'hdd' ? 55 : 70)) out.problems.push(`температура ${out.temp}°C`);
      }
      if (!out.ok) out.problems.unshift('диск сообщает, что неисправен (SMART)');
      return out;
    });
    return { ts: j.ts || 0, devices: devices.filter((d) => !d.unknown) };   // a card reader or another device without SMART is not shown
  }
  function checkSmart() {
    for (const d of smart().devices) {
      for (const p of d.problems) {
        const crit = !d.ok || /неисправим|сектор/.test(p);
        raise(`smart:${d.name}:${p.replace(/\d+/g, '#')}`, crit ? 'crit' : 'warn', `🩺 Диск ${d.name} (${d.model}): ${p}`, 86400 * 7);
      }
    }
  }

  // ---- the UPS (NUT, on the host)
  const gateway = () => {
    try { for (const l of fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1)) { const f = l.split('\t'); if (f[1] === '00000000') return [6, 4, 2, 0].map((i) => parseInt(f[2].slice(i, i + 2), 16)).join('.'); } } catch { /* no route */ }
    return process.env.NUT_HOST || '172.17.0.1';
  };
  const nut = (cmd) => new Promise((resolve) => {
    const s = net.connect(Number(process.env.NUT_PORT || 3493), process.env.NUT_HOST || gateway());
    let b = ''; s.setTimeout(4000);
    s.on('data', (d) => { b += d; if (/^(END LIST|ERR)/m.test(b)) s.end(); });
    s.on('close', () => resolve(b)); s.on('error', () => resolve('')); s.on('timeout', () => s.destroy());
    s.write(`${cmd}\n`);
  });
  let upsLast = null; let upsFails = 0;
  async function ups() {
    const l = await nut('LIST UPS');
    const name = /UPS (\S+)/.exec(l)?.[1];
    if (!name) { upsFails += 1; return { ok: false }; }
    const v = {};
    for (const line of (await nut(`LIST VAR ${name}`)).split('\n')) { const m = /^VAR \S+ (\S+) "(.*)"$/.exec(line); if (m) v[m[1]] = m[2]; }
    upsFails = 0;
    return { ok: true, name, model: v['ups.model'] || name, status: v['ups.status'] || '?', load: Number(v['ups.load']), runtime_min: v['battery.runtime'] ? Math.round(Number(v['battery.runtime']) / 60) : null, charge: v['battery.charge'] ? Number(v['battery.charge']) : null, input: Number(v['input.voltage']) || null };
  }
  async function checkUps() {
    const u = await ups();
    if (!u.ok) { if (upsFails >= 6) raise('ups:down', 'warn', '🔌 Не удаётся прочитать состояние ИБП (служба NUT не отвечает)', 86400); return; }
    clear('ups:down');
    const onBattery = /\bOB\b/.test(u.status); const low = /\bLB\b/.test(u.status);
    if (onBattery) raise('ups:ob', 'crit', `⚡ Пропало питание от сети, NAS работает от батареи${u.runtime_min ? `, хватит примерно на ${u.runtime_min} мин` : ''}${u.charge != null ? ` (заряд ${u.charge}%)` : ''}`, 600);
    if (low) raise('ups:lb', 'crit', '🪫 Батарея ИБП почти разряжена: скоро выключение', 300);
    if (!onBattery && upsLast?.onBattery) { clear('ups:ob'); clear('ups:lb'); alert('crit', '✅ Питание от сети вернулось'); }
    upsLast = { onBattery };
  }

  // ---- memory and load; a line every 5 minutes for the chart
  const cores = os.cpus().length;
  const meminfo = () => { const m = {}; for (const l of fs.readFileSync('/proc/meminfo', 'utf8').split('\n')) { const x = /^(\w+):\s+(\d+)/.exec(l); if (x) m[x[1]] = Number(x[2]); } return m; };
  let msgr = { ok: true, ms: 0, since: 0, fails: 0, at: 0 };
  function sys() {
    const m = meminfo();
    return {
      cores, load1: Number(fs.readFileSync('/proc/loadavg', 'utf8').split(' ')[0]),
      mem_total: m.MemTotal * 1024, mem_avail_pct: Math.round((m.MemAvailable / m.MemTotal) * 1000) / 10,
      swap_total: m.SwapTotal * 1024, swap_used_pct: m.SwapTotal ? Math.round(((m.SwapTotal - m.SwapFree) / m.SwapTotal) * 1000) / 10 : 0,
    };
  }
  let lowMem = 0; let highSwap = 0; let highLoad = 0;
  function checkSys() {
    const s = sys();
    lowMem = s.mem_avail_pct < 8 ? lowMem + 1 : 0;
    highSwap = s.swap_used_pct > 85 ? highSwap + 1 : 0;
    highLoad = s.load1 > cores * 2.5 ? highLoad + 1 : 0;
    if (lowMem >= 3) raise('sys:mem', 'warn', `🧠 На NAS мало свободной памяти: доступно ${s.mem_avail_pct}%`, 3 * 3600); else if (!lowMem) clear('sys:mem');
    if (highSwap >= 5) raise('sys:swap', 'warn', `🧠 Подкачка заполнена на ${s.swap_used_pct}%: NAS может тормозить`, 3 * 3600); else if (!highSwap) clear('sys:swap');
    if (highLoad >= 5) raise('sys:load', 'warn', `🔥 Высокая нагрузка на NAS: ${s.load1} при ${cores} ядрах`, 3 * 3600); else if (!highLoad) clear('sys:load');
  }
  function logSys() {
    const s = sys();
    const f = path.join(CTL, 'sys.log');
    fs.appendFileSync(f, `${Math.floor(Date.now() / 1000)}|${s.mem_avail_pct}|${s.swap_used_pct}|${s.load1}|${msgr.ok ? msgr.ms : -1}\n`, { mode: 0o666 });
    try { const lines = fs.readFileSync(f, 'utf8').trim().split('\n'); if (lines.length > 3000) fs.writeFileSync(f, `${lines.slice(-2500).join('\n')}\n`); } catch { /* ignore */ }
  }
  function sysHistory(days) {
    const from = Date.now() / 1000 - days * 86400;
    try {
      return fs.readFileSync(path.join(CTL, 'sys.log'), 'utf8').trim().split('\n').map((l) => l.split('|').map(Number)).filter((a) => a[0] >= from)
        .map(([ts, mem, swap, load, ms]) => ({ ts, mem, swap, load, ms }));
    } catch { return []; }
  }


  // ---- when will a disk be full: a straight line through the free space of the last two weeks (a point every hour)
  const diskLog = path.join(CTL, 'disk.log');
  function logDisks() {
    const t = Math.floor(Date.now() / 1000);
    const lines = DISKS.map((d) => { try { const f = fs.statfsSync(d.path); return `${t}|${d.path}|${f.bavail * f.bsize}`; } catch { return null; } }).filter(Boolean);
    fs.appendFileSync(diskLog, lines.join('\n') + '\n', { mode: 0o666 });
    try { const all = fs.readFileSync(diskLog, 'utf8').trim().split('\n'); if (all.length > 4000) fs.writeFileSync(diskLog, all.slice(-3000).join('\n') + '\n'); } catch { /* ignore */ }
  }
  function forecast(p, freeNow) {
    let pts;
    try {
      const from = Date.now() / 1000 - 14 * 86400;
      pts = fs.readFileSync(diskLog, 'utf8').trim().split('\n').map((l) => l.split('|')).filter((a) => a[1] === p && Number(a[0]) >= from).map((a) => [Number(a[0]), Number(a[2])]);
    } catch { return null; }
    if (pts.length < 24 || pts.at(-1)[0] - pts[0][0] < 2 * 86400) return null;
    const n = pts.length; const mt = pts.reduce((a, x) => a + x[0], 0) / n; const mf = pts.reduce((a, x) => a + x[1], 0) / n;
    const num = pts.reduce((a, x) => a + (x[0] - mt) * (x[1] - mf), 0); const den = pts.reduce((a, x) => a + (x[0] - mt) ** 2, 0);
    const slope = den ? num / den : 0;   // bytes per second
    if (slope > -1) return null;         // not shrinking
    return Math.round(freeNow / -slope / 86400);
  }
  function checkForecast() {
    for (const d of disks()) {
      if (d.silent || d.days_left == null) continue;
      if (d.days_left < 7) raise(`fc:${d.path}:crit`, 'crit', `📈 Диск «${d.label}» при нынешнем росте заполнится примерно через ${d.days_left} дн.`, 86400);
      else if (d.days_left < 30) raise(`fc:${d.path}:warn`, 'warn', `📈 Диск «${d.label}» при нынешнем росте заполнится примерно через ${d.days_left} дн.`, 7 * 86400);
      else { clear(`fc:${d.path}:crit`); clear(`fc:${d.path}:warn`); }
    }
  }

  // ---- backups of the messenger: the newest one must be recent, and not suspiciously small
  const BACKUP_DIR = process.env.NETBOT_BACKUP_DIR || '/host/volume1/storage/suhbat/backups';
  const BACKUP_MAX_H = Number(process.env.NETBOT_BACKUP_MAX_H || 6);
  function backups() {
    try {
      const files = fs.readdirSync(BACKUP_DIR).filter((n) => /^db-.*\.db$/.test(n))
        .map((n) => { const st = fs.statSync(path.join(BACKUP_DIR, n)); return { name: n, size: st.size, mtime: st.mtimeMs / 1000 }; }).sort((a, b) => b.mtime - a.mtime);
      if (!files.length) return { ok: false, error: 'нет копий' };
      const prev = files.slice(1, 6).map((f) => f.size).sort((a, b) => a - b);
      return { ok: true, count: files.length, total: files.reduce((a, f) => a + f.size, 0), newest: files[0], age_h: Math.round(((Date.now() / 1000 - files[0].mtime) / 3600) * 10) / 10, prev_median: prev.length ? prev[Math.floor(prev.length / 2)] : 0 };
    } catch { return { ok: false, error: 'папка с копиями недоступна' }; }
  }
  function checkBackups() {
    const b = backups();
    if (!b.ok) { raise('bk:missing', 'crit', `💾 Резервные копии мессенджера: ${b.error}`, 86400); return; }
    clear('bk:missing');
    if (b.age_h > BACKUP_MAX_H * 2) raise('bk:old:crit', 'crit', `💾 Новой резервной копии мессенджера нет уже ${Math.round(b.age_h)} ч (последняя ${b.newest.name})`, 12 * 3600);
    else if (b.age_h > BACKUP_MAX_H) raise('bk:old:warn', 'warn', `💾 Резервная копия мессенджера не обновлялась ${Math.round(b.age_h)} ч (ждём не дольше ${BACKUP_MAX_H})`, 12 * 3600);
    else { clear('bk:old:warn'); clear('bk:old:crit'); }
    if (b.prev_median && b.newest.size < b.prev_median * 0.5) raise(`bk:small:${b.newest.name}`, 'crit', `💾 Последняя копия подозрительно мала: ${gb(b.newest.size)} ГБ против обычных ${gb(b.prev_median)} ГБ`, 86400 * 7);
  }
  const backupLine = () => { const b = backups(); return b.ok ? `💾 Копии мессенджера: последняя ${Math.round(b.age_h)} ч назад, ${gb(b.newest.size)} ГБ; всего ${b.count} (${gb(b.total)} ГБ)` : `💾 Копии мессенджера: ${b.error}`; };

  // ---- every container of the NAS: crashed, restarting in a circle, unhealthy
  const IGNORE = new Set(String(process.env.NETBOT_IGNORE || '').split(',').map((x) => x.trim()).filter(Boolean));
  const AUTOHEAL = new Set(String(process.env.NETBOT_AUTOHEAL || process.env.NETBOT_RESTART || 'suhbat-suhbat-1,suhbat-tgbridge-1,suhbat-cloudflared-1').split(',').map((x) => x.trim()).filter(Boolean));
  const AUTOHEAL_AFTER = 20;   // 20 looks, 30 seconds apart: ten minutes
  const badCount = new Map();
  let badNow = [];
  // a restart of the messenger's own containers (the watchdog restarts a stuck one, a deploy recreates it) is told once, with the reason it was seen
  const started = new Map();
  async function watchRestart(c, name, wasBad) {
    if (c.Labels?.['com.docker.compose.project'] !== (process.env.NETBOT_WATCH_PROJECT || 'suhbat') || c.State !== 'running') return;
    let at;
    try { at = JSON.parse((await dockerGet(`/containers/${c.Id}/json`)).body).State?.StartedAt; } catch { return; }
    const was = started.get(c.Id) ?? told[`start:${c.Id}`];
    started.set(c.Id, at);
    if (told[`start:${c.Id}`] !== at) { told[`start:${c.Id}`] = at; save(); }
    if (was && was !== at) alert('warn', `🔁 Контейнер ${name} перезапущен${wasBad ? ' после сбоя (не проходил проверку здоровья)' : ' (выкладка или перезапуск сторожем)'}.`);
  }
  async function checkContainers() {
    const r = await docker('GET', '/containers/json?all=1');
    if (r.status !== 200) return;
    const bad = new Map();
    for (const c of JSON.parse(r.body)) {
      const name = (c.Names?.[0] || '').replace(/^\//, '');
      await watchRestart(c, name, badCount.has(name));
      if (IGNORE.has(name) || name === 'netbot') continue;
      if (c.State === 'restarting') bad.set(name, 'перезапускается по кругу');
      else if (/\(unhealthy\)/.test(c.Status)) bad.set(name, 'не проходит проверку здоровья (unhealthy)');
      else if (c.State === 'exited') {
        const code = Number(/Exited \((\d+)\)/.exec(c.Status)?.[1] ?? 0);
        if (code !== 0) {
          try {
            const pol = JSON.parse((await dockerGet(`/containers/${c.Id}/json`)).body).HostConfig?.RestartPolicy?.Name;
            if (['always', 'unless-stopped', 'on-failure'].includes(pol)) bad.set(name, `остановился с ошибкой (код ${code}: ${c.Status.replace(/^Exited \(\d+\) /, '')}), хотя должен работать`);
          } catch { /* skip */ }
        }
      }
    }
    for (const [name, why] of bad) {
      const n = (badCount.get(name) || 0) + 1; badCount.set(name, n);
      if (n >= 2) raise(`ct:${name}`, 'warn', `🧩 Контейнер ${name} ${why}`, 86400);
      if (n >= AUTOHEAL_AFTER && /unhealthy/.test(why) && AUTOHEAL.has(name) && Date.now() / 1000 - (told[`heal:${name}`] || 0) > 6 * 3600) {
        told[`heal:${name}`] = Date.now() / 1000; save();
        const r2 = await docker('POST', `/containers/${name}/restart?t=20`).catch(() => ({ status: 0 }));
        logAction('autorestart', `${name} (${r2.status === 204 ? 'ok' : `error ${r2.status}`})`);
        alert('warn', r2.status === 204 ? `🔁 Контейнер ${name} был unhealthy больше ${Math.round(AUTOHEAL_AFTER / 2)} минут, бот перезапустил его сам` : `🔁 Не удалось перезапустить зависший контейнер ${name} (ответ ${r2.status})`);
        badCount.set(name, 0);
      }
    }
    for (const name of [...badCount.keys()]) if (!bad.has(name)) { badCount.delete(name); clear(`ct:${name}`, `✅ Контейнер ${name} снова в порядке`); }
    badNow = [...bad].map(([name, why]) => ({ name, why }));
  }

  // ---- the bridge to Telegram: answers, and the accounts are connected
  const BRIDGE_URL = (process.env.TGBRIDGE_URL || 'http://tgbridge:9200').replace(/\/+$/, '');
  const BRIDGE_TOKEN = process.env.BRIDGE_TOKEN || '';
  let br = { ok: null, fails: 0, accounts: [], linked: 0 }; let brSeen = Number(told['bridge:seen'] || 0); const accDown = new Map();
  async function checkBridge() {
    let h = null;
    try { const r = await fetch(`${BRIDGE_URL}/health`, { signal: AbortSignal.timeout(5000) }); if (r.ok) h = await r.json(); } catch { h = null; }
    if (!h) {
      br.fails += 1; br.ok = false;
      if (br.fails >= 3) raise('bridge:down', 'crit', '🌉 Мост с Телеграмом не отвечает: новые сообщения из Телеграма не приходят', 6 * 3600);
      return;
    }
    br.fails = 0; br.ok = true; br.linked = h.accounts;
    if (told['bridge:down']) { clear('bridge:down', '✅ Мост с Телеграмом снова отвечает', 'crit'); }
    if (h.accounts > brSeen) { brSeen = h.accounts; told['bridge:seen'] = brSeen; save(); }
    else if (h.accounts < brSeen) raise('bridge:lost', 'crit', `🌉 К Телеграму подключено аккаунтов: ${h.accounts}, раньше было ${brSeen}. Возможно, сессия завершена с телефона — нужно войти заново`, 86400);
    else clear('bridge:lost');
    if (BRIDGE_TOKEN) {
      try {
        const a = await (await fetch(`${BRIDGE_URL}/accounts`, { headers: { authorization: `Bearer ${BRIDGE_TOKEN}` }, signal: AbortSignal.timeout(5000) })).json();
        br.accounts = Object.entries(a.accounts || {}).map(([id, v]) => ({ id, connected: v.connected, last_sync: v.last_sync }));
        for (const x of br.accounts) {
          const n = x.connected ? 0 : (accDown.get(x.id) || 0) + 1; accDown.set(x.id, n);
          if (n >= 5) raise(`bridge:acc:${x.id}`, 'warn', `🌉 Аккаунт Телеграма №${x.id} не подключён уже несколько минут`, 6 * 3600); else if (!n) clear(`bridge:acc:${x.id}`);
        }
      } catch { /* accounts unknown */ }
    }
  }

  // ---- the domain (registry of .uz) and the certificate of the site
  const DOMAINS = String(process.env.NETBOT_DOMAINS || 'suhbat-dosh.uz').split(',').map((x) => x.trim()).filter(Boolean);
  let domainInfo = [];
  const whoisUz = (domain) => new Promise((resolve) => {
    const s = net.connect(43, 'whois.cctld.uz'); let b = ''; s.setTimeout(10000);
    s.on('data', (d) => (b += d)); s.on('close', () => resolve(b)); s.on('error', () => resolve('')); s.on('timeout', () => s.destroy());
    s.write(`${domain}\r\n`);
  });
  const certExpiry = (host) => new Promise((resolve) => {
    const s = tls.connect({ host, port: 443, servername: host, timeout: 10000 }, () => { const c = s.getPeerCertificate(); s.end(); resolve(c?.valid_to ? Date.parse(c.valid_to) : null); });
    s.on('error', () => resolve(null)); s.on('timeout', () => { s.destroy(); resolve(null); });
  });
  async function checkDomains() {
    const out = [];
    for (const d of DOMAINS) {
      let expires = null;
      if (d.endsWith('.uz')) { const m = /Expiration Date:\s*(\d{1,2}-\w{3}-\d{4})/i.exec(await whoisUz(d)); if (m) expires = Date.parse(m[1].replace(/-/g, ' ') + ' UTC'); }
      const cert = await certExpiry(d);
      const days = expires ? Math.round((expires - Date.now()) / 86400000) : null;
      const certDays = cert ? Math.round((cert - Date.now()) / 86400000) : null;
      out.push({ domain: d, days, cert_days: certDays });
      if (days != null) {
        if (days <= 7) raise(`dom:${d}:crit`, 'crit', `🌐 Регистрация домена ${d} заканчивается через ${days} дн. Продлите её у регистратора`, 86400);
        else if (days <= 30) raise(`dom:${d}:warn`, 'warn', `🌐 Регистрация домена ${d} заканчивается через ${days} дн. (${new Date(expires).toLocaleDateString('ru-RU')})`, 7 * 86400);
        else { clear(`dom:${d}:crit`); clear(`dom:${d}:warn`); }
      }
      if (certDays != null) {
        if (certDays <= 3) raise(`cert:${d}:crit`, 'crit', `🔒 Сертификат сайта ${d} заканчивается через ${certDays} дн.`, 86400);
        else if (certDays <= 7) raise(`cert:${d}:warn`, 'warn', `🔒 Сертификат сайта ${d} заканчивается через ${certDays} дн.`, 2 * 86400);
        else { clear(`cert:${d}:crit`); clear(`cert:${d}:warn`); }
      }
    }
    domainInfo = out;
  }

  // ---- Tailscale (the way to the NAS from outside): asked inside its container, one fixed command
  const TAILSCALE = process.env.NETBOT_TAILSCALE || 'tailscale';
  let ts = { ok: null, fails: 0 };
  async function checkTailscale() {
    let state = null;
    try {
      const e = JSON.parse((await docker('POST', `/containers/${TAILSCALE}/exec`, false, { AttachStdout: true, AttachStderr: false, Cmd: ['tailscale', 'status', '--json'] })).body);
      const raw = Buffer.from((await docker('POST', `/exec/${e.Id}/start`, true, { Detach: false, Tty: false })).body, 'latin1');
      let i = 0; let txt = '';
      while (i + 8 <= raw.length) { const n = raw.readUInt32BE(i + 4); txt += raw.slice(i + 8, i + 8 + n).toString('utf8'); i += 8 + n; }
      const j = JSON.parse(txt);
      state = { backend: j.BackendState, online: j.Self?.Online !== false };
    } catch { state = null; }
    const st = readStatus();
    const internet = !!st?.ports?.some((p) => p.up);
    ts.ok = !!state && state.backend === 'Running' && state.online;
    if (ts.ok || !internet) { ts.fails = 0; clear('ts:down', ts.ok ? '✅ Tailscale снова в сети' : null); return; }
    ts.fails += 1;
    if (ts.fails >= 3) raise('ts:down', 'warn', `🛰 NAS не в сети Tailscale (${state ? state.backend : 'нет ответа'}), а интернет есть: удалённый доступ по Tailscale не работает`, 6 * 3600);
  }

  // ---- numbers for the report of the month: a sample every 30 seconds into a file with one record a day
  const dailyFile = path.join(CTL, 'daily.json');
  let daily = {}; try { daily = JSON.parse(fs.readFileSync(dailyFile, 'utf8')); } catch { /* none yet */ }
  let lastMeasured = 0; let lastCurrent = null; let dirty = false;
  const tashDay = (t = Date.now()) => new Date(t + 5 * 3600000).toISOString().slice(0, 10);
  function sample() {
    const s = readStatus();
    if (!s || Date.now() / 1000 - s.ts > 90) return;
    const d = (daily[tashDay()] ||= { ports: {}, site_down: 0, switches: 0 });
    for (const p of s.ports) {
      const pd = (d.ports[p.dev] ||= { label: p.label, n: 0, sum: 0, min: null, max: 0, down: 0 });
      if (!p.up) pd.down += 30;
      if (s.measured_at !== lastMeasured && p.up && p.mbps > 0) { pd.n += 1; pd.sum += p.mbps; pd.min = pd.min == null ? p.mbps : Math.min(pd.min, p.mbps); pd.max = Math.max(pd.max, p.mbps); }
    }
    lastMeasured = s.measured_at;
    if (s.site === 'down') d.site_down += 30;
    if (lastCurrent && s.current !== lastCurrent) d.switches += 1;
    lastCurrent = s.current; dirty = true;
    trackOutage(s);
  }
  function saveDaily() {
    if (!dirty) return;
    const keys = Object.keys(daily).sort(); for (const k of keys.slice(0, Math.max(0, keys.length - 400))) delete daily[k];
    try { fs.writeFileSync(dailyFile, JSON.stringify(daily), { mode: 0o666 }); dirty = false; } catch { /* ignore */ }
  }
  function periodText(days, title) {
    const from = tashDay(Date.now() - days * 86400000);
    const rows = Object.entries(daily).filter(([k]) => k >= from).map(([, v]) => v);
    const L = [`📊 ${title}`];
    const devs = [...new Set(rows.flatMap((r) => Object.keys(r.ports)))].sort();
    for (const dev of devs) {
      const ps = rows.map((r) => r.ports[dev]).filter(Boolean);
      const n = ps.reduce((a, p) => a + p.n, 0); const sum = ps.reduce((a, p) => a + p.sum, 0);
      const mins = ps.map((p) => p.min).filter((x) => x != null); const down = ps.reduce((a, p) => a + p.down, 0);
      L.push(`• ${ps[0]?.label || dev}: ${n ? `в среднем ${Math.round(sum / n)} Мбит/с, от ${Math.min(...mins)} до ${Math.max(...ps.map((p) => p.max))}` : 'замеров нет'}; без интернета ${down >= 3600 ? `${Math.round(down / 360) / 10} ч` : `${Math.round(down / 60)} мин`}`);
    }
    L.push(`Сайт недоступен снаружи: ${Math.round(rows.reduce((a, r) => a + r.site_down, 0) / 60)} мин`);
    L.push(`Переключений порта: ${rows.reduce((a, r) => a + r.switches, 0)}`);
    L.push(`Дней в отчёте: ${rows.length}`);
    return L.join('\n');
  }
  const monthText = () => periodText(30, 'Сеть NAS за 30 дней');
  async function periodic() {
    const t = new Date(Date.now() + 5 * 3600000);
    if (t.getUTCHours() !== 9) return;
    const day = t.toISOString().slice(0, 10);
    if (told['daily:last'] !== day) {     // every morning: the copies
      told['daily:last'] = day; save();
      alert('info', morningText());
      if (t.getUTCDate() === 1) alert('info', periodText(30, 'Сеть NAS за прошлый месяц'));
    }
  }

  // ---- devices in the home network (found by the watchman, which has the network of the NAS)
  function lan() {
    try { const j = JSON.parse(fs.readFileSync(path.join(CTL, 'lan.json'), 'utf8')); const names = lanNames(); return { ts: j.ts, devices: (j.devices || []).map((d) => ({ ...d, name: names[String(d.mac).toLowerCase()] || '' })), known: j.known || 0 }; } catch { return { ts: 0, devices: [], known: 0 }; }
  }

  // ---- a report after every break of the internet: when, how long, which port took over
  let outage = null; let outBad = 0; let outGood = 0;
  function trackOutage(s) {
    const cur = s.ports.find((p) => p.dev === s.current);
    const bad = s.site === 'down' || !cur || !cur.up;
    if (bad) { outBad += 1; outGood = 0; } else { outGood += 1; outBad = 0; }
    if (!outage && outBad >= 2) outage = { from: Date.now() - 60000, ports: new Set(), sites: s.site === 'down', start: s.current };
    if (!outage) return;
    outage.ports.add(s.current); if (s.site === 'down') outage.sites = true;
    if (outGood >= 2) {
      const mins = Math.max(1, Math.round((Date.now() - outage.from - 60000) / 60000));
      const t = (ms) => new Date(ms + 5 * 3600000).toISOString().slice(11, 16);
      const lbl = (d) => (d ? (readStatus()?.ports || []).find((p) => p.dev === d)?.label || d : '—');
      const ports = [...outage.ports].map(lbl);
      alert('info', `📋 Сбой интернета закончился. С ${t(outage.from)} до ${t(Date.now())} (около ${mins} мин). ${ports.length > 1 ? `Порты по ходу: ${ports.join(' → ')}.` : `Порт: ${ports[0]}.`}${outage.sites ? ' Сайт снаружи был недоступен.' : ''}`);
      writeOutage(outage, Date.now());
      outage = null;
    }
  }

  // ---- how fast the site answers from the outside (a trip out and back through the tunnel)
  const SITE_URL = (process.env.NETBOT_SITE_URL || 'https://suhbat-dosh.uz').replace(/\/+$/, '');
  const outside = { ok: null, ms: null, at: 0, hist: [] };
  async function probe(name, url) {
    const t0 = Date.now();
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(10000), redirect: 'manual' });
      await r.arrayBuffer();
      return { name, ok: r.status < 400, status: r.status, ms: Date.now() - t0 };
    } catch (e) { return { name, ok: false, status: 0, ms: Date.now() - t0, error: e.name === 'TimeoutError' ? 'нет ответа за 10 с' : 'нет соединения' }; }
  }
  async function checkOutside() {
    const r = await probe('site', `${SITE_URL}/healthz`);
    outside.ok = r.ok; outside.ms = r.ms; outside.at = Math.floor(Date.now() / 1000);
    if (!r.ok) return;    // the watchman reports a site that does not answer at all
    outside.hist.push(r.ms); if (outside.hist.length > 5) outside.hist.shift();
    if (outside.hist.length < 5) return;
    const med = [...outside.hist].sort((a, b) => a - b)[2];
    if (med > 2500) raise('site:slow', 'warn', `🐢 Сайт снаружи отвечает медленно: около ${(med / 1000).toFixed(1)} с (обычно меньше секунды). Интернет или туннель перегружены`, 3 * 3600);
    else if (med < 1500) clear('site:slow', '✅ Сайт снова отвечает быстро');
  }
  async function checkSite() {   // the button "check the site"
    const res = [
      await probe('Главная страница', `${SITE_URL}/`),
      await probe('Проверка здоровья', `${SITE_URL}/healthz`),
      await probe('Мессенджер внутри NAS', MESSENGER_URL),
      await probe('Мост с Телеграмом', `${BRIDGE_URL}/health`),
    ];
    return res;
  }

  // ---- temperature of the processor
  function cpuTemp() {
    try {
      for (const h of fs.readdirSync('/sys/class/hwmon')) {
        const base = `/sys/class/hwmon/${h}`;
        if (fs.readFileSync(`${base}/name`, 'utf8').trim() === 'coretemp') return Math.round(Number(fs.readFileSync(`${base}/temp1_input`, 'utf8')) / 100) / 10;
      }
    } catch { /* no sensor */ }
    return null;
  }
  let hot = 0;
  function checkTemp() {
    const t = cpuTemp(); if (t == null) return;
    hot = t >= 85 ? hot + 1 : 0;
    if (t >= 95) raise('cpu:crit', 'crit', `🌡 Процессор NAS перегрет: ${t}°C. Проверьте вентиляцию`, 3600);
    else if (hot >= 5) raise('cpu:hot', 'warn', `🌡 Процессор NAS горячий: ${t}°C уже несколько минут`, 6 * 3600);
    else if (t < 75) { clear('cpu:hot'); clear('cpu:crit'); }
  }

  // ---- a copy of the settings of the bot and the watchman (small files), a file a day, the last two weeks
  const CFG_DIR = process.env.NETBOT_CFG_BACKUP_DIR || '/host/netctl-backup';
  const CFG_FILES = ['settings.env', 'mode', 'allowed.json', 'chats', 'lan.names', 'lan.known', 'daily.json', 'alerts.json'];
  let cfgState = { ok: null, at: 0 };
  function backupSettings() {
    const day = tashDay();
    const file = path.join(CFG_DIR, `netctl-${day}.json`);
    try {
      if (fs.existsSync(file)) { cfgState = { ok: true, at: fs.statSync(file).mtimeMs / 1000 }; return; }
      const data = {};
      for (const f of CFG_FILES) { try { data[f] = fs.readFileSync(path.join(CTL, f), 'utf8'); } catch { /* not there */ } }
      fs.writeFileSync(file, JSON.stringify({ day, files: data }, null, 1));
      const all = fs.readdirSync(CFG_DIR).filter((n) => /^netctl-\d{4}-\d\d-\d\d\.json$/.test(n)).sort();
      for (const n of all.slice(0, Math.max(0, all.length - 14))) fs.unlinkSync(path.join(CFG_DIR, n));
      cfgState = { ok: true, at: Date.now() / 1000 }; clear('cfg:backup');
    } catch (e) { cfgState = { ok: false, at: 0 }; raise('cfg:backup', 'warn', `💾 Не удаётся сохранить копию настроек бота (${e.code || e.message})`, 86400 * 3); }
  }

  // ---- names of the devices of the home network (mac=name, a line each)
  const namesFile = path.join(CTL, 'lan.names');
  function lanNames() {
    const m = {};
    try { for (const l of fs.readFileSync(namesFile, 'utf8').split('\n')) { const i = l.indexOf('='); if (i > 0) m[l.slice(0, i).toLowerCase()] = l.slice(i + 1); } } catch { /* none yet */ }
    return m;
  }
  function setLanName(mac, name) {
    mac = String(mac || '').toLowerCase();
    if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac)) throw new Error('bad_mac');
    name = String(name || '').replace(/[\r\n=]/g, ' ').trim().slice(0, 30);
    const m = lanNames(); if (name) m[mac] = name; else delete m[mac];
    fs.writeFileSync(namesFile, Object.entries(m).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o666 });
    try { fs.chmodSync(namesFile, 0o666); } catch { /* ignore */ }
    return name;
  }

  // ---- the morning line: everything is fine, or what is not
  function morningText() {
    const s = readStatus(); const problems = [];
    const lbl = (d) => (s?.ports || []).find((p) => p.dev === d)?.label || d;
    for (const d of disks()) if (!d.silent && d.pct_free < 15) problems.push(`диск «${d.label}»: свободно ${d.pct_free}%`);
    for (const d of smart().devices) for (const p of d.problems) problems.push(`диск ${d.name}: ${p}`);
    for (const c of badNow) problems.push(`контейнер ${c.name}: ${c.why}`);
    const b = backups(); if (!b.ok) problems.push(`копии: ${b.error}`); else if (b.age_h > BACKUP_MAX_H) problems.push(`копия мессенджера старая: ${Math.round(b.age_h)} ч`);
    if (br.ok === false) problems.push('мост с Телеграмом не отвечает');
    if (!msgr.ok) problems.push('мессенджер не отвечает');
    if (ts.ok === false) problems.push('Tailscale не в сети');
    for (const d of domainInfo) { if (d.days != null && d.days <= 30) problems.push(`домен ${d.domain}: ${d.days} дн.`); if (d.cert_days != null && d.cert_days <= 7) problems.push(`сертификат ${d.domain}: ${d.cert_days} дн.`); }
    const t = cpuTemp(); if (t != null && t >= 80) problems.push(`процессор ${t}°C`);
    const head = s ? `интернет на ${lbl(s.current)}${s.site === 'down' ? ', сайт снаружи недоступен' : ''}` : 'сторож сети не отвечает';
    const disk1 = disks().find((d) => !d.silent && !d.error);
    const tail = [disk1 ? `диск «${disk1.label}»: свободно ${disk1.pct_free}%` : null, b.ok ? `последняя копия ${Math.round(b.age_h)} ч назад` : null].filter(Boolean).join(', ');
    if (!problems.length) return `☀️ Доброе утро. Всё работает: ${head}${tail ? `, ${tail}` : ''}.`;
    return `☀️ Доброе утро. Есть замечания (${problems.length}):\n${problems.map((x) => `• ${x}`).join('\n')}\nИнтернет на ${lbl(s?.current)}.`;
  }

  // ---- the sign-in of the messenger: a wrong password must be answered with 401 (the server and its database work), not with an error or silence
  const MESSENGER_BASE = MESSENGER_URL.replace(/\/healthz.*$/, '');
  const PROBE_KEY = process.env.NETBOT_SECRET || '';
  let loginState = { ok: null, ms: null, at: 0, fails: 0 };
  async function checkLogin() {
    if (!PROBE_KEY) return;
    const t0 = Date.now(); let ok = false; let why = '';
    try {
      const r = await fetch(`${MESSENGER_BASE}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-probe': PROBE_KEY }, body: JSON.stringify({ login: 'netbot-probe', password: 'x' }), signal: AbortSignal.timeout(8000) });
      ok = r.status === 401; why = `ответ ${r.status}`;
    } catch (e) { why = e.name === 'TimeoutError' ? 'нет ответа за 8 с' : 'нет соединения'; }
    loginState = { ok, ms: Date.now() - t0, at: Math.floor(Date.now() / 1000), fails: ok ? 0 : loginState.fails + 1 };
    if (ok) { if (told['login:down']) clear('login:down', '✅ Вход в мессенджер снова работает', 'crit'); return; }
    if (loginState.fails >= 2) raise('login:down', 'crit', `🚨 Вход в мессенджер не работает (${why}), хотя сайт может открываться. Люди не смогут войти.`, 3600, { inline_keyboard: [[{ text: '🔁 Перезапустить мессенджер', callback_data: `rs:${MESSENGER}` }]] });
  }

  // ---- a copy that cannot be opened is no copy: once a week the newest one is opened and checked in another process, with the lowest priority
  const restoreFile = path.join(CTL, 'restore.json');
  let restore = null; try { restore = JSON.parse(fs.readFileSync(restoreFile, 'utf8')); } catch { /* never checked */ }
  let restoreRunning = false;
  async function restoreCheck(manual = false) {
    if (restoreRunning) return null;
    const files = (() => { try { return fs.readdirSync(BACKUP_DIR).filter((n) => /^db-.*\.db$/.test(n)).map((n) => ({ n, m: fs.statSync(path.join(BACKUP_DIR, n)).mtimeMs })).filter((f) => Date.now() - f.m > 600_000).sort((a, b) => b.m - a.m); } catch { return []; } })();
    if (!files.length) return null;
    restoreRunning = true;
    const file = path.join(BACKUP_DIR, files[0].n); const t0 = Date.now();
    const code = "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1],{readOnly:true});const c=db.prepare('PRAGMA quick_check').all().map((r)=>Object.values(r)[0]);const n=(t)=>{try{return db.prepare('SELECT COUNT(*) AS c FROM '+t).get().c}catch{return null}};console.log(JSON.stringify({check:c.slice(0,3),users:n('users'),messages:n('messages'),chats:n('chats')}))";
    const result = await new Promise((resolve) => {
      let out = ''; let err = '';
      const p = spawn(process.execPath, ['-e', code, file], { stdio: ['ignore', 'pipe', 'pipe'] });
      try { os.setPriority(p.pid, 19); } catch { /* not allowed */ }
      const kill = setTimeout(() => p.kill('SIGKILL'), 45 * 60_000);
      p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (err += d));
      p.on('close', () => { clearTimeout(kill); try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch { resolve({ error: (err || 'проверка не завершилась').trim().slice(0, 200) }); } });
    });
    restoreRunning = false;
    const good = !result.error && result.check?.length === 1 && result.check[0] === 'ok' && result.messages > 0;
    restore = { ts: Math.floor(Date.now() / 1000), file: files[0].n, ok: good, seconds: Math.round((Date.now() - t0) / 1000), users: result.users, messages: result.messages, chats: result.chats, error: result.error || (good ? null : `проверка целостности: ${(result.check || []).join('; ') || 'нет данных'}`) };
    try { fs.writeFileSync(restoreFile, JSON.stringify(restore), { mode: 0o666 }); } catch { /* ignore */ }
    if (good) alert('info', `🧪 Проверка копии: ${files[0].n} открывается и цела (пользователей ${result.users}, сообщений ${result.messages}; заняла ${restore.seconds} с)`);
    else raise('restore:bad', 'crit', `🧪 Копия ${files[0].n} НЕ прошла проверку: ${restore.error}. Восстановиться из неё может не получиться`, 86400);
    if (good) clear('restore:bad');
    return restore;
  }

  // ---- what takes the place: the volumes and the containers of Docker, and how they grew
  const usageFile = path.join(CTL, 'usage.json');
  let usage = { days: {}, top: [] }; try { usage = JSON.parse(fs.readFileSync(usageFile, 'utf8')); } catch { /* none yet */ }
  async function checkUsage() {
    const r = await docker('GET', '/system/df');
    if (r.status !== 200) return;
    const j = JSON.parse(r.body);
    const now = {};
    for (const v of j.Volumes || []) if (v.UsageData?.Size >= 0) now[`том ${v.Name.length > 28 ? `${v.Name.slice(0, 12)}…${v.Name.slice(-8)}` : v.Name}`] = v.UsageData.Size;
    for (const c of j.Containers || []) if (c.SizeRw > 1e6) now[`контейнер ${(c.Names?.[0] || c.Id).replace(/^\//, '')}`] = c.SizeRw;
    now['образы Docker'] = j.LayersSize ?? (j.Images || []).reduce((a, i) => a + (i.Size || 0), 0);
    usage.days[tashDay()] = now;
    const keys = Object.keys(usage.days).sort(); for (const k of keys.slice(0, Math.max(0, keys.length - 40))) delete usage.days[k];
    const old = usage.days[keys.find((k) => k <= tashDay(Date.now() - 6 * 86400000)) || keys[0]] || {};
    const spanDays = Math.max(1, Math.round((Date.parse(tashDay()) - Date.parse(keys.find((k) => k <= tashDay(Date.now() - 6 * 86400000)) || keys[0])) / 86400000));
    usage.top = Object.entries(now).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, size]) => ({ name, size, grew: old[name] != null && spanDays >= 2 ? size - old[name] : null, per: spanDays }));
    usage.at = Math.floor(Date.now() / 1000);
    try { fs.writeFileSync(usageFile, JSON.stringify(usage), { mode: 0o666 }); } catch { /* ignore */ }
  }

  // ---- the journal of the breaks of the internet (the line is written when a break ends): "from ms|to ms|ports|site was down"
  const outagesFile = path.join(CTL, 'outages.log');
  function writeOutage(o, end) {
    try {
      fs.appendFileSync(outagesFile, `${o.from}|${end}|${[...o.ports].join(',')}|${o.sites ? 1 : 0}\n`, { mode: 0o666 });
      const all = fs.readFileSync(outagesFile, 'utf8').trim().split('\n'); if (all.length > 3000) fs.writeFileSync(outagesFile, all.slice(-2000).join('\n') + '\n');
    } catch { /* ignore */ }
  }
  function outages(days = 365) {
    const from = Date.now() - days * 86400000;
    let rows = [];
    try { rows = fs.readFileSync(outagesFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => { const [a, b, p, s] = l.split('|'); return { from: Number(a), to: Number(b), ports: p, site: s === '1' }; }).filter((r) => r.to >= from); } catch { /* none */ }
    const months = {};
    for (const r of rows) { const m = new Date(r.from + 5 * 3600000).toISOString().slice(0, 7); const x = (months[m] ||= { n: 0, minutes: 0 }); x.n += 1; x.minutes += Math.max(1, Math.round((r.to - r.from) / 60000)); }
    return { items: rows.slice(-60).reverse(), months, total: rows.length, minutes: rows.reduce((a, r) => a + Math.max(1, Math.round((r.to - r.from) / 60000)), 0) };
  }
  function outagesText() {
    const o = outages();
    if (!o.total) return '📋 Сбоев интернета за год не записано.';
    const t = (ms) => new Date(ms + 5 * 3600000).toISOString().slice(0, 16).replace('T', ' ');
    return [`📋 Сбои интернета за год: ${o.total}, всего ${o.minutes >= 120 ? `${Math.round(o.minutes / 6) / 10} ч` : `${o.minutes} мин`}`, ...Object.entries(o.months).map(([m, x]) => `${m}: ${x.n} шт., ${x.minutes} мин`), '', 'Последние:', ...o.items.slice(0, 8).map((r) => `${t(r.from)} — ${Math.max(1, Math.round((r.to - r.from) / 60000))} мин${r.site ? ', сайт был недоступен' : ''}`)].join('\n');
  }

  // ---- the UPS over time: a line every five minutes
  const upsLog = path.join(CTL, 'ups.log');
  async function logUps() {
    const u = await ups(); if (!u.ok) return;
    fs.appendFileSync(upsLog, `${Math.floor(Date.now() / 1000)}|${u.load}|${u.charge ?? ''}|${u.runtime_min ?? ''}|${u.input ?? ''}|${/\bOB\b/.test(u.status) ? 1 : 0}\n`, { mode: 0o666 });
    try { const all = fs.readFileSync(upsLog, 'utf8').trim().split('\n'); if (all.length > 3500) fs.writeFileSync(upsLog, all.slice(-3000).join('\n') + '\n'); } catch { /* ignore */ }
  }
  function upsHistory(days) {
    const from = Date.now() / 1000 - days * 86400;
    try { return fs.readFileSync(upsLog, 'utf8').trim().split('\n').map((l) => l.split('|').map((x) => (x === '' ? null : Number(x)))).filter((a) => a[0] >= from).map(([ts, load, charge, runtime, input, ob]) => ({ ts, load, charge, runtime, input, ob })); } catch { return []; }
  }

  // ---- a restart of the NAS itself: the boot time changed since the last look
  const bootFile = path.join(CTL, 'boot.json');
  let bootSaved = null; try { bootSaved = JSON.parse(fs.readFileSync(bootFile, 'utf8')); } catch { /* first start */ }
  const bootTime = () => { try { return Math.round(Date.now() / 1000 - Number(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0])); } catch { return null; } };
  function checkBoot() {
    const b = bootTime(); if (b == null) return;
    const nowS = Math.floor(Date.now() / 1000);
    if (bootSaved && Math.abs(b - bootSaved.boot) > 180) {
      const t = new Date(b * 1000 + 5 * 3600000).toISOString().slice(11, 16);
      const away = bootSaved.seen ? Math.max(1, Math.round((nowS - bootSaved.seen) / 60)) : null;
      alert('warn', `🔄 NAS перезагружался: включился в ${t}${away ? `, не работал около ${away} мин` : ''}. Если вы его не перезагружали, проверьте питание и ИБП`);
    }
    bootSaved = { boot: b, seen: nowS };
    try { fs.writeFileSync(bootFile, JSON.stringify(bootSaved), { mode: 0o666 }); } catch { /* ignore */ }
  }

  // ---- does the messenger answer
  async function messengerDetails() {
    const lines = [];
    try {
      const st = JSON.parse((await dockerGet(`/containers/${MESSENGER}/stats?stream=false`)).body);
      const dcpu = st.cpu_stats.cpu_usage.total_usage - st.precpu_stats.cpu_usage.total_usage;
      const dsys = st.cpu_stats.system_cpu_usage - st.precpu_stats.system_cpu_usage;
      if (dsys > 0) lines.push(`Процессор: ${Math.round((dcpu / dsys) * (st.cpu_stats.online_cpus || cores) * 100)}% одного ядра`);
      lines.push(`Память: ${Math.round(st.memory_stats.usage / 1e6)} МБ`);
    } catch { /* no stats */ }
    try {
      const raw = Buffer.from((await dockerGet(`/containers/${MESSENGER}/logs?stdout=1&stderr=1&tail=80`, true)).body, 'binary');
      const out = []; let i = 0;
      while (i + 8 <= raw.length) { const n = raw.readUInt32BE(i + 4); out.push(raw.slice(i + 8, i + 8 + n).toString('utf8').trim()); i += 8 + n; }
      const tail = out.filter((l) => l && !l.includes('/bridge/in') && !l.includes('/healthz')).slice(-3).map((l) => l.slice(0, 140));
      if (tail.length) lines.push('Последнее в журнале:', ...tail);
    } catch { /* no logs */ }
    return lines.join('\n');
  }
  async function checkMessenger() {
    const t0 = Date.now();
    let ok = false;
    try { ok = (await fetch(MESSENGER_URL, { signal: AbortSignal.timeout(8000) })).ok; } catch { ok = false; }
    msgr.at = Math.floor(Date.now() / 1000); msgr.ms = Date.now() - t0;
    if (ok) {
      if (!msgr.ok && msgr.fails >= 3) alert('crit', `✅ Мессенджер снова отвечает (не отвечал около ${Math.max(1, Math.round((Date.now() / 1000 - msgr.since) / 60))} мин)`);
      msgr = { ...msgr, ok: true, fails: 0 };
      return;
    }
    msgr.fails += 1;
    if (msgr.fails === 1) msgr.since = Date.now() / 1000;
    msgr.ok = false;
    if (msgr.fails === 3) {
      const details = await messengerDetails();
      alert('crit', `🚨 Мессенджер не отвечает на проверку больше 40 секунд.\n${details}`.trim(), { inline_keyboard: [[{ text: '🔁 Перезапустить мессенджер', callback_data: `rs:${MESSENGER}` }]] });
    }
  }

  function start() {
    const safe = (fn) => async () => { try { await fn(); } catch (e) { log('health', e.message); } };
    setInterval(safe(checkMessenger), 15_000).unref();
    setInterval(safe(checkSys), 60_000).unref();
    setInterval(safe(logSys), 300_000).unref();
    setInterval(safe(checkDisks), 600_000).unref();
    setInterval(safe(checkSmart), 1_800_000).unref();
    setInterval(safe(checkUps), 30_000).unref();
    setTimeout(safe(checkDisks), 20_000).unref();
    setTimeout(safe(checkSmart), 40_000).unref();
    setTimeout(safe(logSys), 10_000).unref();
    setInterval(safe(logDisks), 3_600_000).unref(); setTimeout(safe(logDisks), 15_000).unref();
    setInterval(safe(checkForecast), 3_600_000).unref(); setTimeout(safe(checkForecast), 60_000).unref();
    setInterval(safe(checkBackups), 600_000).unref(); setTimeout(safe(checkBackups), 25_000).unref();
    setInterval(safe(checkContainers), 30_000).unref(); setTimeout(safe(checkContainers), 5_000).unref();
    setInterval(safe(checkBridge), 60_000).unref(); setTimeout(safe(checkBridge), 8_000).unref();
    setInterval(safe(checkDomains), 12 * 3_600_000).unref(); setTimeout(safe(checkDomains), 30_000).unref();
    setInterval(safe(checkTailscale), 60_000).unref(); setTimeout(safe(checkTailscale), 12_000).unref();
    setInterval(safe(async () => sample()), 30_000).unref(); setInterval(safe(async () => saveDaily()), 300_000).unref();
    setInterval(safe(periodic), 600_000).unref();
    setInterval(safe(checkLogin), 300_000).unref(); setTimeout(safe(checkLogin), 30_000).unref();
    setInterval(safe(checkUsage), 6 * 3_600_000).unref(); setTimeout(safe(checkUsage), 90_000).unref();
    setInterval(safe(logUps), 300_000).unref(); setTimeout(safe(logUps), 20_000).unref();
    setTimeout(safe(async () => checkBoot()), 20_000).unref(); setInterval(safe(async () => checkBoot()), 60_000).unref();
    setInterval(safe(async () => { const t = new Date(Date.now() + 5 * 3600000); const day = t.toISOString().slice(0, 10); if (t.getUTCDay() === 0 && t.getUTCHours() === 4 && told['restore:last'] !== day) { told['restore:last'] = day; save(); await restoreCheck(); } }), 600_000).unref();
    setInterval(safe(checkOutside), 60_000).unref(); setTimeout(safe(checkOutside), 20_000).unref();
    setInterval(safe(async () => checkTemp()), 60_000).unref();
    setInterval(safe(async () => backupSettings()), 3_600_000).unref(); setTimeout(safe(async () => backupSettings()), 45_000).unref();
  }

  async function snapshot() {
    return { disks: disks(), smart: smart(), ups: await ups().catch(() => ({ ok: false })), sys: { ...sys(), cpu_temp: cpuTemp() }, login: loginState, restore, restore_running: restoreRunning, usage: { top: usage.top, at: usage.at }, router: readStatus()?.router ?? null, outside: { ok: outside.ok, ms: outside.ms, at: outside.at }, cfg_backup: cfgState, messenger: { ok: msgr.ok, ms: msgr.ms, at: msgr.at }, backups: backups(), containers_bad: badNow, bridge: br, tailscale: ts, domains: domainInfo, lan: lan() };
  }
  return { start, snapshot, restoreCheck, outages, outagesText, upsHistory, sysHistory, monthText, backupLine, lan, checkSite, setLanName, morningText };
}
