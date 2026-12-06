// What the bot knows about the NAS itself: disks, the health of the disks (SMART), the UPS, memory and load, and whether the messenger answers.
// Everything is read-only; the only action (restart of the messenger) is offered as a button in a message and needs a confirmation.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export function createHealth({ CTL, alert, dockerGet, log }) {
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
        return { path: d.path, label: d.label, total, free, pct_free: total ? Math.round((free / total) * 1000) / 10 : 0, silent: SILENT.has(d.path) };
      } catch { return { path: d.path, label: d.label, total: 0, free: 0, pct_free: 0, error: true, silent: true }; }
    });
  }
  const gb = (n) => (n / 1e9 >= 100 ? Math.round(n / 1e9) : Math.round(n / 1e8) / 10);
  function checkDisks() {
    for (const d of disks()) {
      if (d.silent) continue;
      const k = `disk:${d.path}`;
      if (d.pct_free < 8) raise(`${k}:crit`, 'crit', `💽 Место на диске «${d.label}» почти закончилось: свободно ${d.pct_free}% (${gb(d.free)} ГБ из ${gb(d.total)})`, 86400);
      else if (d.pct_free < 15) { clear(`${k}:crit`); raise(`${k}:warn`, 'warn', `💽 На диске «${d.label}» остаётся мало места: ${d.pct_free}% (${gb(d.free)} ГБ из ${gb(d.total)})`, 86400 * 3); }
      else if (d.pct_free > 18) { clear(`${k}:crit`); clear(`${k}:warn`); }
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
  }

  async function snapshot() {
    return { disks: disks(), smart: smart(), ups: await ups().catch(() => ({ ok: false })), sys: sys(), messenger: { ok: msgr.ok, ms: msgr.ms, at: msgr.at } };
  }
  return { start, snapshot, sysHistory, text: null };
}
