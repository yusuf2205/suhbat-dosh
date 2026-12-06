const tg = window.Telegram?.WebApp;
if (tg) { tg.ready(); tg.expand(); document.documentElement.dataset.tg = '1'; }
const $ = (id) => document.getElementById(id);
const initData = tg?.initData || '';
const base = location.pathname.replace(/[^/]*$/, '');
const label = (dev, ports) => (ports.find((p) => p.dev === dev)?.label) || dev || '—';
const when = (ts) => new Date(ts * 1000).toLocaleString('ru-RU', { timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
let busy = false;

async function call(path, opts = {}) {
  const r = await fetch(base + path, { ...opts, headers: { 'x-init-data': initData, 'content-type': 'application/json' } });
  if (r.status === 401) throw new Error('Откройте панель из Telegram: бот проверяет, что это вы.');
  if (!r.ok) throw new Error('Ошибка ' + r.status);
  return r.json();
}
const send = (cmd, extra) => call('api/cmd', { method: 'POST', body: JSON.stringify({ cmd, ...extra }) });

let snoozeUntil = 0;
function render({ status: s, events, now, snooze_until: sn }) {
  snoozeUntil = sn || 0;
  $('error').hidden = true;
  if (!s) { $('current').textContent = 'нет данных'; return; }
  { const sn = $('qSnooze'); const on = !!snoozeUntil && snoozeUntil > now; sn.classList.toggle('on', on); sn.querySelector('span').textContent = on ? `до ${new Date(snoozeUntil * 1000).toLocaleTimeString('ru-RU', { timeZone: 'Asia/Tashkent', hour: '2-digit', minute: '2-digit' })}` : 'Тишина 1 ч'; }
  $('age').textContent = now - s.ts > 60 ? `⚠️ сторож молчит ${now - s.ts} с` : 'обновляется';
  $('current').textContent = label(s.current, s.ports);
  $('site').textContent = (s.site ? (s.site === 'ok' ? '✅ Сайт suhbat-dosh.uz доступен снаружи' : '🚨 Сайт suhbat-dosh.uz недоступен снаружи') : '') + (s.router === 'down' ? ' · 🚨 роутер не отвечает' : '');
  $('ports').innerHTML = s.ports.map((p) => `
    <div class="port ${p.dev === s.current ? 'cur' : p.up ? 'click' : ''}" data-dev="${p.dev}" data-label="${p.label}">
      <b><span class="dot ${p.up ? '' : 'off'}"></span>${p.label}</b>
      <div class="v">${p.up ? (p.mbps ? p.mbps + ' Мбит/с' : '—') : 'нет сети'}</div>
      <div class="s">${p.up ? `задержка ${p.rtt || '?'} мс · линк ${p.link}` : 'нет интернета'}</div>
      ${p.dev !== s.current && p.up ? '<div class="hint">нажмите, чтобы переключить сюда</div>' : ''}
    </div>`).join('');
  const m = s.mode === 'auto' ? 'auto' : (s.ports[0].dev === s.mode ? 'lan1' : 'lan2');
  document.querySelectorAll('#mode button').forEach((b) => b.classList.toggle('on', b.dataset.mode === m));
  $('modeHint').textContent = m === 'auto' ? 'Сторож сам выбирает лучший порт.' : `Порт закреплён вручную. Если на нём пропадёт интернет, включится автоматический режим.`;
  const c = s.settings || {};
  const set = (id, v) => { if (document.activeElement !== $(id)) $(id).value = String(v); };
  set('s_every', c.SPEED_EVERY); set('s_gain', c.GAIN); set('s_bonus', c.PRIMARY_BONUS);
  $('s_notify').checked = c.NOTIFY !== 'off';
  $('s_quiet').checked = c.QUIET === 'on';
  $('s_vacation').checked = c.VACATION === 'on';
  set('s_qfrom', c.QUIET_FROM ?? 23); set('s_qto', c.QUIET_TO ?? 7);
  $('quietHours').hidden = c.QUIET !== 'on';
  // test of a port
  const dis = s.disabled && s.disabled.dev;
  $('testNow').hidden = !dis; $('testOff').hidden = !dis;
  if (dis) $('testNow').textContent = `🧪 ${label(s.disabled.dev, s.ports)} отключён до ${new Date(s.disabled.until * 1000).toLocaleTimeString('ru-RU', { timeZone: 'Asia/Tashkent', hour: '2-digit', minute: '2-digit' })}`;
  $('events').innerHTML = events.length ? events.map((e) => `<li>${e.from} → ${e.to}: ${e.why}<span class="t">${when(e.ts)}</span></li>`).join('') : '<li class="muted">Переключений не было</li>';
}

async function refresh() {
  if (busy) return;
  try { render(await call('api/status')); } catch (e) { $('error').textContent = e.message; $('error').hidden = false; }
}
async function act(fn) {
  busy = true;
  try { await fn(); await new Promise((r) => setTimeout(r, 6500)); } catch (e) { $('error').textContent = e.message; $('error').hidden = false; }
  busy = false;
  refresh();
}

document.querySelectorAll('#mode button').forEach((b) => b.addEventListener('click', () => act(() => send('mode', { value: b.dataset.mode }))));
$('measure').addEventListener('click', async () => {
  const btn = $('measure'); btn.disabled = true; btn.textContent = '⏳ Измеряю…';
  const since = Date.now();
  try { await send('measure'); } catch (e) { $('error').textContent = e.message; $('error').hidden = false; }
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    try { const d = await call('api/status'); if (d.status && d.status.measured_at * 1000 >= since) { render(d); break; } } catch { /* try again */ }
  }
  btn.disabled = false; btn.textContent = '⚡ Измерить скорость сейчас';
});
const save = () => act(() => send('settings', { values: { SPEED_EVERY: $('s_every').value, GAIN: $('s_gain').value, PRIMARY_BONUS: $('s_bonus').value, NOTIFY: $('s_notify').checked ? 'on' : 'off', QUIET: $('s_quiet').checked ? 'on' : 'off', VACATION: $('s_vacation').checked ? 'on' : 'off', QUIET_FROM: $('s_qfrom').value, QUIET_TO: $('s_qto').value } }));
for (const id of ['s_qfrom', 's_qto']) $(id).innerHTML = Array.from({ length: 24 }, (_, i) => `<option value="${i}">${String(i).padStart(2, '0')}:00</option>`).join('');
['s_every', 's_gain', 's_bonus', 's_notify', 's_quiet', 's_vacation', 's_qfrom', 's_qto'].forEach((id) => $(id).addEventListener('change', save));

// ---- quick actions and tappable cards
const say = (t) => (tg?.showAlert ? tg.showAlert(t) : window.alert(t));
const ask = (t, yes) => (tg?.showConfirm ? tg.showConfirm(t, (ok) => ok && yes()) : window.confirm(t) && yes());
$('ports').addEventListener('click', (e) => {
  const c = e.target.closest('.port.click'); if (!c) return;
  ask(`Переключить интернет на ${c.dataset.label}? Связь может пропасть на пару секунд. Порт будет закреплён, вернуть автоматический выбор можно кнопкой «Авто».`, () => act(() => send('mode', { value: c.dataset.dev })));
});
$('qMeasure').addEventListener('click', () => $('measure').click());
$('qRefresh').addEventListener('click', () => { refresh(); loadChart(); loadContainers(); loadHealth(); loadSysChart(); loadOutages(); loadUps(); loadExtras(); });
$('qSite').addEventListener('click', async () => {
  const b = $('qSite'); b.disabled = true;
  try { const { results } = await call('api/check', { method: 'POST', body: '{}' }); say(results.map((x) => `${x.ok ? '✅' : '🚨'} ${x.name}: ${x.ok ? `${x.ms} мс` : x.error || `ответ ${x.status}`}`).join('\n')); } catch (e) { say(e.message); }
  b.disabled = false;
});
$('qSnooze').addEventListener('click', async () => {
  const on = $('qSnooze').classList.contains('on');
  try { await send('snooze', { minutes: on ? 0 : 60 }); refresh(); } catch (e) { say(e.message); }
});

// ---- chart of the speed of both ports
function chart(points) {
  const el = $('chart');
  if (!points.length) { el.innerHTML = '<p class="muted" style="padding:12px">Замеров пока нет</p>'; return; }
  const W = 480, H = 150, L = 34, B = 16, T = 8;
  const t0 = Math.min(...points.map((p) => p.ts)), t1 = Math.max(Date.now() / 1000, t0 + 1);
  const max = Math.max(10, ...points.map((p) => p.mbps)) * 1.1;
  const x = (t) => L + ((t - t0) / (t1 - t0)) * (W - L - 6), y = (v) => T + (1 - v / max) * (H - T - B);
  const line = (dev, col) => { const pts = points.filter((p) => p.dev === dev).map((p) => `${x(p.ts).toFixed(1)},${y(p.mbps).toFixed(1)}`); return pts.length ? `<polyline fill="none" stroke="${col}" stroke-width="2" points="${pts.join(' ')}"/>` : ''; };
  const devs = [...new Set(points.map((p) => p.dev))].sort();
  const ticks = [0, 0.5, 1].map((f) => `<line class="grid" x1="${L}" x2="${W}" y1="${y(max * f / 1.1).toFixed(1)}" y2="${y(max * f / 1.1).toFixed(1)}"/><text x="2" y="${(y(max * f / 1.1) + 3).toFixed(1)}">${Math.round(max * f / 1.1)}</text>`).join('');
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${ticks}${line(devs[0], 'var(--c1)')}${line(devs[1], 'var(--c2)')}<text x="${L}" y="${H - 3}">${new Date(t0 * 1000).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' })}</text><text x="${W - 60}" y="${H - 3}">сейчас, Мбит/с</text></svg>`;
}
async function loadChart() { try { chart((await call('api/history?days=7')).points); } catch { /* shown by refresh */ } }

// ---- containers
async function loadContainers() {
  try {
    const { containers } = await call('api/containers');
    $('containers').innerHTML = containers.map((c) => `<li class="ct"><span><span class="dot ${c.state === 'running' ? '' : 'off'}"></span>${c.name}<small>${c.status}</small></span>${c.restartable ? `<button data-name="${c.name}">Перезапуск</button>` : ''}</li>`).join('');
    document.querySelectorAll('#containers button').forEach((b) => b.addEventListener('click', () => {
      const n = b.dataset.name;
      const go = () => call('api/restart', { method: 'POST', body: JSON.stringify({ name: n }) }).then(() => { b.textContent = '…'; setTimeout(loadContainers, 8000); }).catch((e) => { $('error').textContent = e.message; $('error').hidden = false; });
      if (tg?.showConfirm) tg.showConfirm(`Перезапустить ${n}? Сервис будет недоступен около минуты.`, (ok) => ok && go()); else if (confirm(`Перезапустить ${n}?`)) go();
    }));
  } catch { $('containers').innerHTML = '<li class="muted">Список проектов недоступен</li>'; }
}

// ---- test of a port
document.querySelectorAll('#test button').forEach((b) => b.addEventListener('click', () => {
  const go = () => act(() => send('disable', { value: b.dataset.test, minutes: Number($('testMin').value) }));
  const q = `Отключить ${b.dataset.test.toUpperCase()} на ${$('testMin').value} мин? Сеть уйдёт на второй порт, на пару секунд связь может пропасть.`;
  if (tg?.showConfirm) tg.showConfirm(q, (ok) => ok && go()); else if (confirm(q)) go();
}));
$('testOff').addEventListener('click', () => act(() => send('enable')));

// ---- check of the site from the outside
$('checkSite').addEventListener('click', async () => {
  const b = $('checkSite'); b.disabled = true; b.textContent = 'Проверяю…';
  try {
    const { results } = await call('api/check', { method: 'POST', body: '{}' });
    $('checkRes').innerHTML = results.map((x) => `<li>${x.ok ? '✅' : '🚨'} ${x.name}: ${x.ok ? `${x.ms} мс` : esc(x.error || `ответ ${x.status}`)}</li>`).join('');
  } catch (e) { $('checkRes').innerHTML = `<li class="bad-t">${esc(e.message)}</li>`; }
  b.disabled = false; b.textContent = '🌐 Проверить сайт';
});
// ---- names of the devices
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-mac]'); if (!b) return;
  const name = window.prompt(`Название для устройства ${b.dataset.mac}`, b.dataset.name || '');
  if (name == null) return;
  try { await send('lanname', { mac: b.dataset.mac, name }); loadHealth(); } catch (err) { $('error').textContent = err.message; $('error').hidden = false; }
});
// ---- journal of the breaks of the internet and the UPS over time
async function loadOutages() {
  try {
    const o = await call('api/outages');
    const mt = Object.entries(o.months).map(([m, x]) => `<tr><td>${m}</td><td>${x.n}</td><td>${x.minutes} мин</td></tr>`).join('');
    const t = (ms) => new Date(ms).toLocaleString('ru-RU', { timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    $('outages').innerHTML = o.total ? `<p class="muted">За год: ${o.total} сбоев, ${o.minutes} мин.</p><table class="tbl"><tr><th>Месяц</th><th>Сбоев</th><th>Всего</th></tr>${mt}</table><ul class="events">${o.items.slice(0, 12).map((r) => `<li>${t(r.from)} · ${Math.max(1, Math.round((r.to - r.from) / 60000))} мин${r.site ? ' · сайт недоступен' : ''}</li>`).join('')}</ul>` : '<p class="muted">Сбоев интернета пока не записано.</p>';
  } catch { /* shown by refresh */ }
}
async function loadUps() {
  try {
    const { points } = await call('api/upshistory?days=7');
    const el = $('upschart');
    if (points.length < 2) { el.innerHTML = '<p class="muted" style="padding:12px">Данные накапливаются</p>'; return; }
    const W = 480, H = 130, L = 30, B = 14, T = 6;
    const t0 = points[0].ts, t1 = Math.max(Date.now() / 1000, t0 + 1);
    const x = (t) => L + ((t - t0) / (t1 - t0)) * (W - L - 6);
    const line = (get, max, col) => { const pts = points.filter((p) => get(p) != null); return pts.length ? `<polyline fill="none" stroke="${col}" stroke-width="2" points="${pts.map((p) => `${x(p.ts).toFixed(1)},${(T + (1 - Math.min(1, get(p) / max)) * (H - T - B)).toFixed(1)}`).join(' ')}"/>` : ''; };
    const maxRun = Math.max(60, ...points.map((p) => p.runtime || 0)) * 1.1;
    const ob = points.filter((p) => p.ob).map((p) => `<line x1="${x(p.ts).toFixed(1)}" x2="${x(p.ts).toFixed(1)}" y1="${T}" y2="${H - B}" stroke="var(--bad,#dc2626)" stroke-width="2" opacity=".35"/>`).join('');
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><line class="grid" x1="${L}" x2="${W}" y1="${T}" y2="${T}"/><line class="grid" x1="${L}" x2="${W}" y1="${H - B}" y2="${H - B}"/><text x="2" y="${T + 8}">100% / ${Math.round(maxRun)} мин</text>${ob}${line((p) => p.load, 100, 'var(--c2)')}${line((p) => p.runtime, maxRun, 'var(--c1)')}</svg>`;
  } catch { /* shown by refresh */ }
}
document.addEventListener('click', async (e) => {
  if (e.target.id !== 'restoreBtn') return;
  e.target.disabled = true; e.target.textContent = 'идёт проверка…';
  try { await call('api/restorecheck', { method: 'POST', body: '{}' }); } catch (err) { $('error').textContent = err.message; $('error').hidden = false; }
});
// ---- numbers of the messenger, updates, the copy outside the NAS, Docker, blocked addresses
async function loadExtras() {
  try {
    const x = await call('api/extras');
    const items = [];
    const s = x.stats;
    if (s) {
      const max = Math.max(1, ...s.messages.per_day);
      const bars = [...s.messages.per_day].reverse().map((v, i) => `<i title="${v}" style="height:${Math.max(2, Math.round((v / max) * 36))}px"></i>`).join('');
      items.push(`<div class="item"><b>📈 Мессенджер</b>людей: ${s.users.total} (новых за неделю ${s.users.new7}) · заходили за сутки ${s.users.active1}, за неделю ${s.users.active7}<br>сообщений: ${Number(s.messages.total).toLocaleString('ru-RU')} · за 7 дней ${s.messages.per_day.slice(0, 7).reduce((a, b) => a + b, 0)}<br>файлов ${s.files.count} (${fmtGb(s.files.bytes)}) · база ${fmtGb(s.db_bytes)}<div class="spark">${bars}</div><small class="muted">сообщений в день, 14 дней</small></div>`);
    }
    const o = x.offsite;
    items.push(`<div class="item"><b>☁️ Копия вне NAS</b>${!o.configured ? 'не настроена (нужны ключи облачного хранилища)' : `${o.last_ok ? `<span class="${Date.now() / 1000 - o.last_ok > 36 * 3600 ? 'bad-t' : 'ok-t'}">${when(o.last_ok)}</span> · ${o.last_name} · хранится ${o.count}` : 'ещё не выгружалась'}${o.error ? `<br><span class="bad-t">${esc(o.error)}</span>` : ''}<br><button class="mini" id="offsiteBtn" ${o.running ? 'disabled' : ''}>${o.running ? 'идёт выгрузка…' : 'Выгрузить сейчас'}</button>`}</div>`);
    const u = x.updates;
    items.push(`<div class="item"><b>🔄 Обновления</b>${u ? `${u.node ? (u.node.outdated ? `<span class="bad-t">Node ${u.node.current} → ${u.node.latest}</span>` : `Node ${u.node.current}: свежая`) : ''}${u.vulns ? `<br>${u.vulns.total ? `<span class="bad-t">уязвимостей в библиотеках: ${u.vulns.total}</span>` : '<span class="ok-t">уязвимостей нет</span>'}` : ''}<br><small class="muted">проверено ${when(u.at)}</small>` : 'ещё не проверялось (по понедельникам)'}</div>`);
    items.push(`<div class="item"><b>🧹 Docker</b><span id="cleanInfo" class="muted">считаю…</span><details id="cleanDet" class="more" hidden><summary>Показать, что именно удалится</summary><div id="cleanList"></div></details><button class="mini" id="cleanBtn" hidden>Очистить старое</button></div>`);
    if (x.blocks.configured) items.push(`<div class="item"><b>⛔ Заблокированные адреса</b>${x.blocks.items.length ? x.blocks.items.map((b) => `<div class="dev"><span>${esc(b.ip)}</span><small>до ${when(b.until / 1000)}</small><button class="mini" data-unb="${esc(b.ip)}">снять</button></div>`).join('') : 'никого'}</div>`);
    $('extras').innerHTML = items.join('');
    call('api/cleanup').then((r) => {
      const tot = r.images.bytes + r.cache.bytes;
      $('cleanInfo').textContent = `можно освободить до ${fmtGb(tot)} (${r.images.n} старых образов, кэш ${fmtGb(r.cache.bytes)})`;
      $('cleanList').innerHTML = `<div class="muted">Образы без контейнеров, старше 30 дней:</div>${r.images.list.map((x) => `<div class="dev"><span>${esc(x.name)}</span><small>${x.days} дн.</small><b>${fmtGb(x.size)}</b></div>`).join('')}${r.images.more ? `<div class="muted">… и ещё ${r.images.more}</div>` : ''}<div class="muted" style="margin-top:8px">Кэш сборки (${fmtGb(r.cache.bytes)}):</div>${r.cache.kinds.map((k) => `<div class="dev"><span>${esc(k.name)}</span><small>${k.n} шт.</small><b>${fmtGb(k.bytes)}</b></div>`).join('')}<div class="muted" style="margin-top:6px">Образы работающих и остановленных контейнеров не трогаются.</div>`;
      $('cleanDet').hidden = false;
      if (tot > 1e8) $('cleanBtn').hidden = false;
    }).catch(() => { $('cleanInfo').textContent = 'нет данных'; });
  } catch { /* shown by refresh */ }
}
document.addEventListener('click', async (e) => {
  const t = e.target;
  try {
    if (t.id === 'offsiteBtn') { t.disabled = true; t.textContent = 'идёт выгрузка…'; await call('api/offsite', { method: 'POST', body: '{}' }); }
    else if (t.id === 'cleanBtn') { if (!window.confirm('Удалить неиспользуемые старые образы Docker и кэш сборки? Вернуть их можно только пересборкой.')) return; t.disabled = true; t.textContent = 'очищаю…'; const r = await call('api/cleanup', { method: 'POST', body: '{}' }); t.textContent = `освобождено ${fmtGb(r.freed)}`; setTimeout(loadExtras, 3000); }
    else if (t.dataset?.unb) { await call('api/unblock', { method: 'POST', body: JSON.stringify({ ip: t.dataset.unb }) }); loadExtras(); }
  } catch (err) { $('error').textContent = err.message; $('error').hidden = false; }
});
// ---- health of the NAS
const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtGb = (n) => (n >= 1e12 ? (n / 1e12).toFixed(1) + ' ТБ' : Math.round(n / 1e9) + ' ГБ');
async function loadHealth() {
  try {
    const h = await call('api/health');
    const items = [];
    for (const d of h.disks) {
      const cls = d.error ? 'bad' : d.pct_free < 8 ? 'bad' : d.pct_free < 15 ? 'warn' : '';
      items.push(`<div class="item"><b>💽 ${d.label}</b>${d.error ? 'недоступен' : `свободно ${d.pct_free}% (${fmtGb(d.free)} из ${fmtGb(d.total)})${d.silent ? ' · без предупреждений' : ''}`}<div class="bar ${cls}"><i style="width:${Math.min(100, 100 - d.pct_free)}%"></i></div></div>`);
    }
    items.push(`<div class="item"><b>🩺 Диски (SMART)</b>${h.smart.devices.length ? h.smart.devices.map((d) => `<div>${d.problems.length ? '<span class="bad-t">⚠️</span>' : '<span class="ok-t">✓</span>'} ${d.name.replace('/dev/', '')} · ${d.model}${d.temp != null ? ` · ${d.temp}°C` : ''}${d.problems.length ? `<br><span class="bad-t">${d.problems.join(', ')}</span>` : ''}</div>`).join('') : 'данных пока нет'}</div>`);
    const u = h.ups;
    items.push(`<div class="item"><b>🔌 ИБП</b>${u.ok ? `${/\bOB\b/.test(u.status) ? '<span class="bad-t">⚡ работает от батареи</span>' : '<span class="ok-t">питание от сети есть</span>'} · нагрузка ${u.load}%${u.runtime_min ? ` · запас ${u.runtime_min} мин` : ''}${u.input ? ` · ${u.input} В` : ''}` : 'нет данных'}</div>`);
    const s = h.sys;
    items.push(`<div class="item"><b>🧠 Память и нагрузка</b>доступно ${s.mem_avail_pct}% · подкачка занята ${s.swap_used_pct}% · нагрузка ${s.load1} (ядер: ${s.cores})${s.cpu_temp != null ? ` · процессор ${s.cpu_temp}°C` : ''}</div>`);
    if (h.outside?.ms != null) items.push(`<div class="item"><b>🌐 Сайт снаружи</b>${h.outside.ok ? `<span class="${h.outside.ms > 2500 ? 'bad-t' : 'ok-t'}">отвечает за ${h.outside.ms} мс</span>` : '<span class="bad-t">не отвечает</span>'}</div>`);
    if (h.login?.ok != null) items.push(`<div class="item"><b>🔑 Вход в мессенджер</b>${h.login.ok ? `<span class="ok-t">работает</span> (${h.login.ms} мс)` : '<span class="bad-t">не работает</span>'}</div>`);
    if (h.router) items.push(`<div class="item"><b>📡 Роутер</b>${h.router === 'ok' ? '<span class="ok-t">отвечает</span>' : '<span class="bad-t">не отвечает</span>'}</div>`);
    items.push(`<div class="item"><b>🧪 Проверка копии</b>${h.restore ? `<span class="${h.restore.ok ? 'ok-t' : 'bad-t'}">${h.restore.ok ? 'копия открывается и цела' : 'не прошла проверку'}</span> · ${when(h.restore.ts)} · сообщений ${h.restore.messages ?? '—'}${h.restore.error ? `<br><span class="bad-t">${esc(h.restore.error)}</span>` : ''}` : 'ещё не проводилась (раз в неделю по воскресеньям)'}<br><button class="mini" id="restoreBtn" ${h.restore_running ? 'disabled' : ''}>${h.restore_running ? 'идёт проверка…' : 'Проверить сейчас'}</button></div>`);
    if (h.usage?.top?.length) items.push(`<div class="item"><b>🗄 Что занимает место (Docker)</b>${h.usage.top.map((x) => `<div class="dev"><span>${esc(x.name)}</span><small>${x.grew != null ? `${x.grew >= 0 ? '+' : '−'}${fmtGb(Math.abs(x.grew))} за ${x.per} дн.` : ''}</small><b>${fmtGb(x.size)}</b></div>`).join('')}</div>`);
    if (h.cfg_backup?.ok != null) items.push(`<div class="item"><b>🗂 Копия настроек бота</b>${h.cfg_backup.ok ? `<span class="ok-t">есть</span> (раз в сутки)` : '<span class="bad-t">не сохраняется</span>'}</div>`);
    items.push(`<div class="item"><b>💬 Мессенджер</b>${h.messenger.ok ? `<span class="ok-t">отвечает</span> за ${h.messenger.ms} мс` : '<span class="bad-t">не отвечает</span>'}</div>`);
    if (h.backups) items.push(`<div class="item"><b>💾 Копии мессенджера</b>${h.backups.ok ? `<span class="${h.backups.age_h > 6 ? 'bad-t' : 'ok-t'}">последняя ${Math.round(h.backups.age_h)} ч назад</span> · ${(h.backups.newest.size / 1e9).toFixed(1)} ГБ · всего ${h.backups.count} (${fmtGb(h.backups.total)})` : `<span class="bad-t">${h.backups.error}</span>`}</div>`);
    const fc = h.disks.filter((d) => d.days_left != null && d.days_left < 365 && !d.silent);
    if (fc.length) items.push(`<div class="item"><b>📈 Прогноз заполнения</b>${fc.map((d) => `${d.label}: ~${d.days_left} дн.`).join('<br>')}</div>`);
    if (h.containers_bad?.length) items.push(`<div class="item"><b class="bad-t">🧩 Проблемы с контейнерами</b>${h.containers_bad.map((c) => `${c.name}: ${c.why}`).join('<br>')}</div>`);
    if (h.bridge) items.push(`<div class="item"><b>🌉 Мост Telegram</b>${h.bridge.ok === null ? 'проверяется' : h.bridge.ok ? `<span class="ok-t">работает</span> · аккаунтов ${h.bridge.linked}${h.bridge.accounts?.some((x) => !x.connected) ? ' · <span class="bad-t">есть неподключённый</span>' : ''}` : '<span class="bad-t">не отвечает</span>'}</div>`);
    if (h.tailscale) items.push(`<div class="item"><b>🛰 Tailscale</b>${h.tailscale.ok === null ? 'проверяется' : h.tailscale.ok ? '<span class="ok-t">в сети</span>' : '<span class="bad-t">не в сети</span>'}</div>`);
    for (const d of h.domains || []) items.push(`<div class="item"><b>🌐 ${d.domain}</b>${d.days != null ? `регистрация: ещё ${d.days} дн.` : 'срок регистрации не определён'}${d.cert_days != null ? `<br>сертификат: ещё ${d.cert_days} дн.` : ''}</div>`);
    if (h.lan) items.push(`<div class="item"><b>📡 Домашняя сеть</b>устройств: ${h.lan.devices.length}${h.lan.devices.map((x) => `<div class="dev">${x.new ? '🆕 ' : ''}<span>${esc(x.name || x.ip)}</span><small>${x.name ? `${x.ip} · ` : ''}${x.mac}</small><button class="mini" data-mac="${x.mac}" data-name="${esc(x.name || '')}">✏️</button></div>`).join('')}</div>`);
    $('health').innerHTML = items.join('');
  } catch { $('health').innerHTML = '<div class="item muted">Данные о NAS недоступны</div>'; }
}
async function loadSysChart() {
  try {
    const { points } = await call('api/syshistory?days=2');
    const el = $('syschart');
    if (points.length < 2) { el.innerHTML = '<p class="muted" style="padding:12px">Данные накапливаются</p>'; return; }
    const W = 480, H = 130, L = 30, B = 14, T = 6;
    const t0 = points[0].ts, t1 = Math.max(Date.now() / 1000, t0 + 1);
    const maxLoad = Math.max(2, ...points.map((p) => p.load)) * 1.1;
    const x = (t) => L + ((t - t0) / (t1 - t0)) * (W - L - 6);
    const line = (get, max, col) => `<polyline fill="none" stroke="${col}" stroke-width="2" points="${points.map((p) => `${x(p.ts).toFixed(1)},${(T + (1 - get(p) / max) * (H - T - B)).toFixed(1)}`).join(' ')}"/>`;
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><line class="grid" x1="${L}" x2="${W}" y1="${T}" y2="${T}"/><line class="grid" x1="${L}" x2="${W}" y1="${H - B}" y2="${H - B}"/><text x="2" y="${T + 8}">100% / ${maxLoad.toFixed(0)}</text>${line((p) => p.mem, 100, 'var(--c1)')}${line((p) => p.load, maxLoad, 'var(--c2)')}</svg>`;
  } catch { /* shown by refresh */ }
}

refresh(); loadChart(); loadContainers(); loadHealth(); loadSysChart(); loadOutages(); loadUps(); loadExtras();
setInterval(refresh, 5000);
setInterval(loadChart, 300000);
setInterval(loadContainers, 30000);
setInterval(loadHealth, 30000);
setInterval(loadSysChart, 300000);
setInterval(loadOutages, 300000);
setInterval(loadExtras, 120000);
setInterval(loadUps, 300000);
