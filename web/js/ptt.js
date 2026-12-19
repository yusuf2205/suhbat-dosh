// Walkie-talkie of a group (push to talk). The button is held to speak (mouse, finger, Space or Enter); the voice goes out as short pieces of Opus over the
// WebSocket to the members who are in the air within the chosen distance. The phone's position is sent to the server only while this window is open and
// is never shown to anybody. Playing: live through MediaSource where the browser can, otherwise the whole transmission is played when it ends.
import { h } from './dom.js';
import { t } from './i18n.js';
import { S, chatTitle } from './state.js';
import { wsSend } from './net.js';
import { modal, toast } from './ui.js';

const RANGE_KEY = 'suhbat.ptt.range';

function tone(ctx, freqs, step = 0.07) {
  freqs.forEach((f, i) => {
    const o = ctx.createOscillator(); const g = ctx.createGain();
    o.type = 'sine'; o.frequency.value = f;
    g.gain.setValueAtTime(0.08, ctx.currentTime + i * step);
    g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + (i + 1) * step);
    o.connect(g).connect(ctx.destination);
    o.start(ctx.currentTime + i * step); o.stop(ctx.currentTime + (i + 1) * step);
  });
}

const b64 = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export function openPtt(chat) {
  const chatId = chat.id;
  let ctx = null;                     // Web Audio, for the beeps (made on the first tap: browsers want a gesture)
  let stream = null;                  // the microphone
  let rec = null; let seq = 0; let sending = Promise.resolve();
  let mode = 'idle';                  // idle | tx | rx
  let watch = null; let lastPosAt = 0; let hasPos = false;
  let keep = null;
  let rx = null;                      // the transmission being heard: { audio, ms, sb, queue, parts, started }
  let closed = false;

  const range = h('select', { class: 'input', 'aria-label': t('ptt.range') }, [[0, t('ptt.all')], [1, '1 km'], [3, '3 km'], [10, '10 km']].map(([v, l]) => h('option', { value: v }, l)));
  range.value = localStorage.getItem(RANGE_KEY) || '3';
  range.addEventListener('change', () => localStorage.setItem(RANGE_KEY, range.value));
  const pill = h('div', { class: 'ptt-pill' }, t('ptt.free'));
  const label = h('span', { class: 'ptt-label' }, t('ptt.talk'));
  const sub = h('span', { class: 'ptt-sub' }, t('ptt.hold'));
  const btn = h('button', { class: 'ptt-btn', type: 'button', 'aria-label': t('ptt.talk') }, label, sub);
  const air = h('span', null, '1');
  const hear = h('span', { class: 'muted' }, '');
  const note = h('p', { class: 'muted' }, t('ptt.hint'));

  const ui = (m, name = '') => {
    mode = m;
    btn.classList.toggle('is-tx', m === 'tx'); btn.classList.toggle('is-rx', m === 'rx');
    pill.classList.toggle('tx', m === 'tx'); pill.classList.toggle('rx', m === 'rx');
    pill.textContent = m === 'tx' ? t('ptt.tx') : m === 'rx' ? `${t('ptt.rx')}: ${name}` : t('ptt.free');
    label.textContent = m === 'tx' ? t('ptt.onair') : m === 'rx' ? t('ptt.busy') : t('ptt.talk');
    sub.textContent = m === 'tx' ? t('ptt.release') : m === 'rx' ? name : t('ptt.hold');
    if (m !== 'tx') hear.textContent = '';
  };

  // ---- the position (only for the distance; the server keeps it in memory while this window is open)
  const sendPos = (p) => {
    if (Date.now() - lastPosAt < 12_000 && hasPos) return;
    lastPosAt = Date.now(); hasPos = true;
    wsSend({ type: 'ptt.pos', chat_id: chatId, lat: p.coords.latitude, lon: p.coords.longitude });
  };
  if (navigator.geolocation) {
    watch = navigator.geolocation.watchPosition(sendPos, () => {
      if (!hasPos) { range.value = '0'; for (const o of range.options) if (o.value !== '0') o.disabled = true; toast(t('ptt.no_geo')); }
    }, { enableHighAccuracy: false, maximumAge: 30_000, timeout: 20_000 });
  } else { range.value = '0'; for (const o of range.options) if (o.value !== '0') o.disabled = true; }

  // ---- hearing
  const canLive = typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('audio/webm;codecs=opus');
  const stopRx = (play) => {
    if (!rx) return;
    const r = rx; rx = null;
    if (r.ms) {
      try { if (r.ms.readyState === 'open' && !r.sb?.updating) r.ms.endOfStream(); } catch { /* already closed */ }
      setTimeout(() => { r.audio.pause(); URL.revokeObjectURL(r.audio.src); }, 15_000);
    } else if (play && r.parts.length) {
      const a = new Audio(URL.createObjectURL(new Blob(r.parts, { type: 'audio/webm' })));
      a.play().catch(() => {});
      a.onended = () => URL.revokeObjectURL(a.src);
    }
  };
  const startRx = () => {
    stopRx(false);
    rx = { parts: [], started: false, ms: null, sb: null, queue: [], audio: null };
    if (!canLive) return;
    rx.ms = new MediaSource();
    rx.audio = new Audio(URL.createObjectURL(rx.ms));
    rx.ms.addEventListener('sourceopen', () => {
      try {
        rx.sb = rx.ms.addSourceBuffer('audio/webm;codecs=opus');
        rx.sb.mode = 'sequence';
        rx.sb.addEventListener('updateend', pump);
        pump();
      } catch { rx.ms = null; }
    }, { once: true });
    rx.audio.play().catch(() => {});
  };
  const pump = () => { if (rx?.sb && !rx.sb.updating && rx.queue.length) { try { rx.sb.appendBuffer(rx.queue.shift()); } catch { /* a broken piece is skipped */ } } };
  const piece = (ev) => {
    if (!rx) return;
    if (ev.seq === 0) rx.started = true;
    if (!rx.started) return;   // came in the middle of a transmission: there is no header to decode from
    const bytes = unb64(ev.d);
    if (rx.ms) { rx.queue.push(bytes); pump(); } else rx.parts.push(bytes);
  };

  // ---- speaking
  const press = async () => {
    if (closed || mode !== 'idle') { if (mode === 'rx' && ctx) tone(ctx, [320, 260], 0.08); return; }
    ctx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') ctx.resume();
    if (!stream) {
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } }); } catch { toast(t('ptt.no_mic')); return; }
    }
    if (mode !== 'idle' || closed) return;
    wsSend({ type: 'ptt.talk', chat_id: chatId, range: Number(range.value) });
    tone(ctx, [880], 0.05);
    navigator.vibrate?.(25);
    ui('tx');
    seq = 0; sending = Promise.resolve();
    const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
    rec = new MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 16000 });
    rec.ondataavailable = (e) => {
      if (!e.data.size) return;
      sending = sending.then(async () => { wsSend({ type: 'ptt.audio', chat_id: chatId, seq: seq++, d: b64(new Uint8Array(await e.data.arrayBuffer())) }); });
    };
    rec.onstop = () => { sending.then(() => wsSend({ type: 'ptt.end', chat_id: chatId })); };
    rec.start(250);
  };
  const release = () => {
    if (mode !== 'tx') return;
    if (rec && rec.state !== 'inactive') rec.stop();
    if (ctx) tone(ctx, [1046, 1318], 0.065);
    ui('idle');
  };

  btn.addEventListener('pointerdown', (e) => { e.preventDefault(); btn.setPointerCapture?.(e.pointerId); press(); });
  btn.addEventListener('pointerup', release);
  btn.addEventListener('pointercancel', release);
  const down = (e) => { if (e.repeat || !['Space', 'Enter'].includes(e.code) || e.target?.tagName === 'SELECT') return; e.preventDefault(); press(); };
  const up = (e) => { if (!['Space', 'Enter'].includes(e.code) || e.target?.tagName === 'SELECT') return; e.preventDefault(); release(); };
  document.addEventListener('keydown', down);
  document.addEventListener('keyup', up);

  // ---- what the server says
  S.ptt = (ev) => {
    if (ev.chat_id !== chatId) return;
    switch (ev.type) {
      case 'ptt.state': air.textContent = String(ev.listeners); break;
      case 'ptt.active':
        if (ev.speaker !== S.me.id) { startRx(); ui('rx', ev.name); }
        break;
      case 'ptt.free':
        if (ev.speaker === S.me.id) { if (mode === 'tx') { if (rec?.state !== 'inactive') rec?.stop(); ui('idle'); if (ctx) tone(ctx, [1046, 1318], 0.065); } } else if (mode === 'rx') { stopRx(true); ui('idle'); if (ctx) tone(ctx, [1046, 1318], 0.065); }
        break;
      case 'ptt.busy': if (mode === 'tx') { if (rec?.state !== 'inactive') { rec.onstop = null; rec.stop(); } ui('rx', ev.name); if (ctx) tone(ctx, [320, 260], 0.08); } break;
      case 'ptt.audio': piece(ev); break;
      case 'ptt.reach': if (mode === 'tx') hear.textContent = `${t('ptt.hear')}: ${ev.hear}`; break;
      case 'ptt.error':
        if (ev.code === 'no_position') { toast(t('ptt.no_pos')); if (mode === 'tx') { rec.onstop = null; if (rec.state !== 'inactive') rec.stop(); ui('idle'); } } else if (ev.code === 'forbidden') toast(t('err.forbidden'));
        break;
      default:
    }
  };

  const join = () => wsSend({ type: 'ptt.join', chat_id: chatId });
  join();
  keep = setInterval(join, 20_000);   // after a lost connection the person is in the air again

  const win = modal({
    title: `${t('ptt.title')} · ${chatTitle(chat)}`, className: 'ptt',
    body: [
      h('div', { class: 'row', style: { gap: '8px', alignItems: 'center' } }, h('label', { class: 'grow' }, t('ptt.range')), range),
      h('div', { class: 'ptt-stage' }, pill, btn, hear),
      h('div', { class: 'muted' }, `${t('ptt.in_air')}: `, air),
      note,
    ],
    onClose() {
      closed = true;
      clearInterval(keep);
      if (watch !== null) navigator.geolocation.clearWatch(watch);
      if (rec && rec.state !== 'inactive') { rec.onstop = null; rec.stop(); }
      wsSend({ type: 'ptt.leave', chat_id: chatId });
      stopRx(false);
      stream?.getTracks().forEach((x) => x.stop());
      document.removeEventListener('keydown', down);
      document.removeEventListener('keyup', up);
      S.ptt = null;
    },
  });
  return win;
}
