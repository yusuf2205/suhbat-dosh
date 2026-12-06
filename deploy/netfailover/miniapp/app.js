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

function render({ status: s, events, now }) {
  $('error').hidden = true;
  if (!s) { $('current').textContent = 'нет данных'; return; }
  $('age').textContent = now - s.ts > 60 ? `⚠️ сторож молчит ${now - s.ts} с` : 'обновляется';
  $('current').textContent = label(s.current, s.ports);
  $('ports').innerHTML = s.ports.map((p) => `
    <div class="port ${p.dev === s.current ? 'cur' : ''}">
      <b><span class="dot ${p.up ? '' : 'off'}"></span>${p.label}</b>
      <div class="v">${p.up ? (p.mbps ? p.mbps + ' Мбит/с' : '—') : 'нет сети'}</div>
      <div class="s">${p.up ? `задержка ${p.rtt || '?'} мс · линк ${p.link}` : 'нет интернета'}</div>
    </div>`).join('');
  const m = s.mode === 'auto' ? 'auto' : (s.ports[0].dev === s.mode ? 'lan1' : 'lan2');
  document.querySelectorAll('#mode button').forEach((b) => b.classList.toggle('on', b.dataset.mode === m));
  $('modeHint').textContent = m === 'auto' ? 'Сторож сам выбирает лучший порт.' : `Порт закреплён вручную. Если на нём пропадёт интернет, включится автоматический режим.`;
  const c = s.settings || {};
  const set = (id, v) => { if (document.activeElement !== $(id)) $(id).value = String(v); };
  set('s_every', c.SPEED_EVERY); set('s_gain', c.GAIN); set('s_bonus', c.PRIMARY_BONUS);
  $('s_notify').checked = c.NOTIFY !== 'off';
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
const save = () => act(() => send('settings', { values: { SPEED_EVERY: $('s_every').value, GAIN: $('s_gain').value, PRIMARY_BONUS: $('s_bonus').value, NOTIFY: $('s_notify').checked ? 'on' : 'off' } }));
['s_every', 's_gain', 's_bonus', 's_notify'].forEach((id) => $(id).addEventListener('change', save));

refresh();
setInterval(refresh, 5000);
