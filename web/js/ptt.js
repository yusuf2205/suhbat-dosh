// Walkie-talkie (push to talk) of a group or of a chat of two. Left: the channels (my chats) with who is in the air; middle: the people of the channel,
// the button (hold, Space or Enter; or tap on and tap off in "hands-free"), a wave; right: the feed of transmissions with the transcripts.
// The voice goes out as short pieces of Opus over the WebSocket to those in the air within the chosen distance. The phone's position is sent to the
// server only while this window is open, is kept in memory and is never shown to anybody. Playing: live through MediaSource where the browser can,
// otherwise the whole transmission is played when it ends.
import { h, clear } from './dom.js';
import { t } from './i18n.js';
import { S, chatTitle } from './state.js';
import { api, wsSend } from './net.js';
import { avatar, fmtTime, modal, toast } from './ui.js';

const KEY = (k) => `suhbat.ptt.${k}`;
const pref = (k, d) => { const v = localStorage.getItem(KEY(k)); return v === null ? d : v; };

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
const mmss = (ms) => { const s = Math.floor(ms / 1000); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };

/** The chats a walkie-talkie can be opened in. */
const eligible = (c) => !c.imported && !c.e2e && !c.secret && !c.saved && (c.type === 'group' || (c.type === 'direct' && c.peer && !c.peer.is_bot));

/** From the main screen: the walkie-talkie in the chat that was active last (the other channels are in the window). */
export function openPttAny() {
  const list = [...S.chats.values()].filter(eligible)
    .sort((a, b) => (b.last_message?.created_at ?? b.last_message_at ?? 0) - (a.last_message?.created_at ?? a.last_message_at ?? 0));
  const first = list.find((c) => c.id === S.active) || list[0];
  if (!first) { toast(t('ptt.no_chats')); return; }
  openPtt(first);
}

// The window may be put away while the walkie-talkie goes on (the Android app, "background" switch on): one session at a time.
let session = null;
// the Android app (SuhbatNative) or the desktop app (suhbatShell) keeps the program awake while the window is put away
const shellBg = () => {
  if (typeof window === 'undefined') return null;
  if (typeof window.SuhbatNative?.pttBackground === 'function') return (on, title) => window.SuhbatNative.pttBackground(on, title);
  if (typeof window.suhbatShell?.pttBackground === 'function') return (on, title) => window.suhbatShell.pttBackground(on, title);
  return null;
};
const canBackground = () => !!shellBg();
// the tray menu of the desktop app: "Switch off"
let stopWired = false;
const wireStop = () => { if (stopWired) return; stopWired = true; try { window.suhbatShell?.onPttStop?.(() => window.__pttStop?.()); } catch { /* not in the app */ } };

export function openPtt(first) {
  if (session) { session.show(first); return session.win; }
  let chatId = first.id;
  let win = null; let away = false;
  wireStop();
  let ctx = null; let stream = null; let analyser = null;
  let rec = null; let seq = 0; let sending = Promise.resolve();
  let mode = 'idle';                  // idle | tx | rx
  let speakerId = null; let inAir = [];
  let watch = null; let lastPosAt = 0; let coords = null;
  let rx = null; let closed = false; let txAt = 0;
  let keep = null; let poll = null; let tick = null; let raf = null;
  let feed = [];

  // ---------------------------------------------------------------- the parts
  const chatsList = () => [...S.chats.values()].filter(eligible);
  const chan = h('div', { class: 'ptt-chans' });
  const chanSel = h('select', { class: 'input ptt-chansel', 'aria-label': t('ptt.channels') });
  const title = h('h3', { class: 'ptt-title' });
  const people = h('div', { class: 'ptt-people' });
  const range = h('select', { class: 'input', 'aria-label': t('ptt.range') }, [[0, t('ptt.all')], [1, '1 km'], [3, '3 km'], [10, '10 km']].map(([v, l]) => h('option', { value: v }, l)));
  range.value = pref('range', '3');
  range.addEventListener('change', () => localStorage.setItem(KEY('range'), range.value));
  const pill = h('div', { class: 'ptt-pill' }, t('ptt.free'));
  const canvas = h('canvas', { class: 'ptt-wave', width: 440, height: 56 });
  const label = h('span', { class: 'ptt-label' }, t('ptt.talk'));
  const sub = h('span', { class: 'ptt-sub' }, t('ptt.hold'));
  const btn = h('button', { class: 'ptt-btn', type: 'button', 'aria-label': t('ptt.talk') }, label, sub);
  const hear = h('div', { class: 'muted ptt-hear' });
  const toggle = (k, text, def, onchange) => {
    const cb = h('input', { type: 'checkbox' }); cb.checked = pref(k, def) === '1';
    cb.addEventListener('change', () => { localStorage.setItem(KEY(k), cb.checked ? '1' : '0'); onchange?.(cb.checked); });
    return { cb, el: h('label', { class: 'ptt-tog' }, cb, h('span', null, text)) };
  };
  const roger = toggle('roger', t('ptt.roger'), '1');
  const hands = toggle('hands', t('ptt.hands'), '0');
  const bg = toggle('bg', t('ptt.bg'), '1');
  const noise = toggle('noise', t('ptt.noise'), '1', () => { stream?.getTracks().forEach((x) => x.stop()); stream = null; analyser = null; });
  const feedBox = h('div', { class: 'ptt-feed' });
  const feedCount = h('span', { class: 'muted' });

  // ---------------------------------------------------------------- drawing
  const drawChans = (air = {}) => {
    const list = chatsList();
    chan.replaceChildren(...list.map((c) => {
      const a = air[c.id];
      return h('button', { class: `ptt-chan${c.id === chatId ? ' on' : ''}`, type: 'button', onclick: () => switchTo(c.id) },
        h('b', { class: 'ellipsis' }, chatTitle(c)),
        a ? h('span', { class: 'muted' }, `${a.n} ${t('ptt.in_air_short')}${a.speaker ? ` · ${a.speaker}` : ''}`) : null,
        a ? h('i', { class: 'dot live' }) : null);
    }));
    chanSel.replaceChildren(...list.map((c) => h('option', { value: c.id }, chatTitle(c))));
    chanSel.value = String(chatId);
  };
  const members = () => {
    const c = S.chats.get(chatId) || first;
    const rows = S.members.get(chatId);
    if (rows?.length) return rows.filter((x) => !x.banned).map((x) => x.user);
    return [S.me, ...(c.peer ? [c.peer] : [])];
  };
  const drawPeople = () => {
    people.replaceChildren(...members().map((u) => {
      const live = inAir.includes(u.id);
      const cls = `ptt-person${live ? '' : ' away'}${speakerId === u.id ? (u.id === S.me.id ? ' tx' : ' rx') : ''}`;
      return h('div', { class: cls }, avatar(u), h('span', { class: 'ellipsis' }, u.id === S.me.id ? `${u.name} (${t('ptt.you')})` : u.name));
    }));
  };
  const ui = (m, name = '') => {
    mode = m;
    btn.classList.toggle('is-tx', m === 'tx'); btn.classList.toggle('is-rx', m === 'rx');
    pill.classList.toggle('tx', m === 'tx'); pill.classList.toggle('rx', m === 'rx');
    label.textContent = m === 'tx' ? t('ptt.onair') : m === 'rx' ? t('ptt.busy') : t('ptt.talk');
    sub.textContent = m === 'tx' ? (hands.cb.checked ? t('ptt.tap_end') : t('ptt.release')) : m === 'rx' ? name : (hands.cb.checked ? t('ptt.tap') : t('ptt.hold'));
    pill.textContent = m === 'rx' ? `${t('ptt.rx')}: ${name}` : m === 'tx' ? `${t('ptt.you_onair')} \u2022 00:00` : t('ptt.free');
    if (m !== 'tx') hear.textContent = '';
  };
  // the level meter: connected to a silent output, so the browser always feeds it (an analyser with no output may stay empty)
  const meter = (source) => {
    const an = ctx.createAnalyser(); an.fftSize = 64; an.smoothingTimeConstant = 0.55;
    const mute = ctx.createGain(); mute.gain.value = 0;
    source.connect(an); an.connect(mute); mute.connect(ctx.destination);
    return an;
  };
  const wave = () => {
    raf = requestAnimationFrame(wave);
    const g = canvas.getContext('2d'); const { width: w, height: hh } = canvas;
    g.clearRect(0, 0, w, hh);
    const cs = getComputedStyle(canvas);
    if (analyser && mode !== 'idle') {
      const d = new Uint8Array(analyser.frequencyBinCount); analyser.getByteFrequencyData(d);
      g.fillStyle = mode === 'tx' ? '#ef4444' : '#3b82f6';
      const bw = w / d.length;
      d.forEach((v, i) => { const bh = Math.max(3, Math.pow(v / 255, 0.65) * hh); g.fillRect(i * bw + 1, (hh - bh) / 2, Math.max(1, bw - 3), bh); });
    } else {
      g.fillStyle = cs.getPropertyValue('--muted') || '#888';
      for (let x = 6; x < w; x += 12) { g.beginPath(); g.arc(x, hh / 2, 2, 0, 7); g.fill(); }
    }
  };
  // a recorded transmission plays right in the window (the top bar of the app is not used here: it would cover the window)
  let cp = null;   // { id, audio, btn, fill }
  const paintClip = () => {
    if (!cp) return;
    const a = cp.audio;
    if (cp.btn) { cp.btn.textContent = a.paused ? '\u25B6' : '\u23F8'; cp.btn.setAttribute('aria-label', a.paused ? t('ptt.listen') : t('ptt.pause')); }
    if (cp.fill) cp.fill.style.width = a.duration ? `${Math.min(100, (a.currentTime / a.duration) * 100)}%` : '0%';
  };
  const toggleClip = async (m) => {
    if (cp?.id === m.id) { if (cp.audio.paused) cp.audio.play().catch(() => {}); else cp.audio.pause(); return; }
    cp?.audio.pause();
    try { (await import('./voice.js')).closePlayer(); } catch { /* the chat player was not open */ }
    const a = new Audio(m.file.url);
    cp = { id: m.id, audio: a, btn: null, fill: null };
    for (const ev of ['play', 'pause', 'timeupdate', 'loadedmetadata']) a.addEventListener(ev, paintClip);
    a.addEventListener('ended', () => { a.currentTime = 0; paintClip(); });
    a.play().catch(() => {});
    drawFeed();
  };
  const drawFeed = () => {
    feedCount.textContent = `${t('ptt.clips')}: ${feed.length}`;
    feedBox.replaceChildren(...(feed.length ? feed.map((m) => {
      const who = S.users.get(m.sender_id)?.name || '';
      const tr = m.transcript?.status === 'done' ? m.transcript.text : '';
      const btn = h('button', { class: 'ptt-play', type: 'button', 'aria-label': t('ptt.listen'), title: t('ptt.listen'), onclick: () => toggleClip(m) }, '\u25B6');
      const fill = h('i');
      const mine = cp?.id === m.id;
      if (mine) { cp.btn = btn; cp.fill = fill; queueMicrotask(paintClip); }
      return h('div', { class: 'ptt-clip' },
        h('div', { class: 'ptt-clip-row' }, btn,
          h('div', { class: 'grow' }, h('b', { class: 'ellipsis' }, who), h('small', { class: 'muted' }, `${fmtTime(m.created_at)} \u2022 ${m.duration || '?'} ${t('ptt.sec')}`))),
        tr ? h('div', { class: 'ptt-clip-text' }, `\u00ab${tr}\u00bb`) : null,
        mine ? h('div', { class: 'ptt-prog' }, fill) : null);
    }) : [h('p', { class: 'muted' }, t('ptt.no_clips'))]));
  };
  const loadFeed = async () => {
    try {
      const r = await api('GET', `/api/chats/${chatId}/messages?limit=100`);
      feed = r.messages.filter((m) => m.kind === 'voice' && m.text === '\u{1F4FB}').slice(-30).reverse();
      drawFeed();
    } catch { /* offline */ }
  };
  const loadAir = async () => { try { drawChans((await api('GET', '/api/ptt/air')).air); } catch { /* offline */ } };
  const loadMembers = async () => {
    if (S.members.get(chatId)) return drawPeople();
    try { const d = await api('GET', `/api/chats/${chatId}`); S.members.set(chatId, d.members); d.members.forEach((x) => S.users.set(x.user.id, x.user)); } catch { /* the chat itself */ }
    drawPeople();
  };

  // ---------------------------------------------------------------- the position (only for the distance)
  const sendPos = () => { if (coords) wsSend({ type: 'ptt.pos', chat_id: chatId, lat: coords.latitude, lon: coords.longitude }); };
  const geoNote = h('div', { class: 'muted ptt-geonote', role: 'status' });
  const lockRange = (lock, why = '') => {
    if (lock) range.value = '0';
    for (const o of range.options) if (o.value !== '0') o.disabled = lock;
    geoNote.textContent = why;
  };
  const noGeo = (why) => lockRange(true, why);
  if (navigator.geolocation) {
    watch = navigator.geolocation.watchPosition((p) => {
      coords = p.coords;
      lockRange(false);   // the position is known: the distance can be chosen
      if (Date.now() - lastPosAt > 12_000) { lastPosAt = Date.now(); sendPos(); }
    }, (err) => {
      if (coords) return;
      if (err?.code === 1) { noGeo(t('ptt.geo_denied')); toast(t('ptt.geo_denied'), 6000); }       // refused: allow it in the settings
      else { geoNote.textContent = t('ptt.geo_wait'); }                                              // no fix yet (a GPS that is off, indoors): the watch goes on, the choice opens by itself
    }, { enableHighAccuracy: true, maximumAge: 30_000, timeout: 30_000 });
  } else noGeo(t('ptt.geo_none'));

  // ---------------------------------------------------------------- hearing
  const canLive = typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('audio/webm;codecs=opus');
  const pump = () => { if (rx?.sb && !rx.sb.updating && rx.queue.length) { try { rx.sb.appendBuffer(rx.queue.shift()); } catch { /* a broken piece is skipped */ } } };
  const stopRx = (play) => {
    if (!rx) return;
    const r = rx; rx = null;
    if (r.ms) {
      try { if (r.ms.readyState === 'open' && !r.sb?.updating) r.ms.endOfStream(); } catch { /* closed */ }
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
    try {   // the wave of the voice that comes in
      ctx ||= new (window.AudioContext || window.webkitAudioContext)();
      const src = ctx.createMediaElementSource(rx.audio);
      analyser = meter(src);
      src.connect(ctx.destination);
    } catch { /* the sound still plays */ }
    rx.audio.play().catch(() => {});
  };
  const piece = (ev) => {
    if (!rx) return;
    if (ev.seq === 0) rx.started = true;
    if (!rx.started) return;   // came in the middle of a transmission: there is no header to decode from
    const bytes = unb64(ev.d);
    if (rx.ms) { rx.queue.push(bytes); pump(); } else rx.parts.push(bytes);
  };

  // ---------------------------------------------------------------- speaking
  const mic = async () => {
    if (stream) return true;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: noise.cb.checked, autoGainControl: true, channelCount: 1 } });
      return true;
    } catch { toast(t('ptt.no_mic')); return false; }
  };
  const press = async () => {
    if (closed || mode !== 'idle') { if (mode === 'rx' && ctx) tone(ctx, [320, 260], 0.08); return; }
    ctx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
    if (!(await mic())) return;
    if (mode !== 'idle' || closed) return;
    try { analyser = meter(ctx.createMediaStreamSource(stream)); } catch { analyser = null; }
    wsSend({ type: 'ptt.talk', chat_id: chatId, range: Number(range.value) });
    if (roger.cb.checked) tone(ctx, [880], 0.05);
    navigator.vibrate?.(25);
    ui('tx'); txAt = Date.now();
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
    if (ctx && roger.cb.checked) tone(ctx, [1046, 1318], 0.065);
    analyser = null;
    ui('idle');
  };
  const abort = () => { if (rec && rec.state !== 'inactive') { rec.onstop = null; rec.stop(); } analyser = null; ui('idle'); };

  btn.addEventListener('pointerdown', (e) => { e.preventDefault(); btn.setPointerCapture?.(e.pointerId); if (hands.cb.checked) { if (mode === 'tx') release(); else press(); } else press(); });
  const up = () => { if (!hands.cb.checked) release(); };
  btn.addEventListener('pointerup', up);
  btn.addEventListener('pointercancel', up);
  const keyDown = (e) => {
    if (e.repeat || !['Space', 'Enter'].includes(e.code) || ['SELECT', 'INPUT', 'BUTTON'].includes(e.target?.tagName) && e.target !== btn) return;
    e.preventDefault();
    if (hands.cb.checked) { if (mode === 'tx') release(); else press(); } else press();
  };
  const keyUp = (e) => { if (!['Space', 'Enter'].includes(e.code) || ['SELECT', 'INPUT', 'BUTTON'].includes(e.target?.tagName) && e.target !== btn) return; e.preventDefault(); up(); };
  document.addEventListener('keydown', keyDown);
  document.addEventListener('keyup', keyUp);

  // ---------------------------------------------------------------- the server
  S.ptt = (ev) => {
    if (ev.chat_id !== chatId) return;
    switch (ev.type) {
      case 'ptt.state':
        inAir = ev.air || []; speakerId = ev.speaker?.id ?? null; drawPeople(); break;
      case 'ptt.active':
        speakerId = ev.speaker; drawPeople();
        if (ev.speaker !== S.me.id) { startRx(); ui('rx', ev.name); }
        break;
      case 'ptt.free':
        speakerId = null; drawPeople();
        if (ev.speaker === S.me.id) { if (mode === 'tx') { if (rec?.state !== 'inactive') rec?.stop(); analyser = null; ui('idle'); if (ctx && roger.cb.checked) tone(ctx, [1046, 1318], 0.065); } } else if (mode === 'rx') { stopRx(true); analyser = null; ui('idle'); if (ctx && roger.cb.checked) tone(ctx, [1046, 1318], 0.065); }
        break;
      case 'ptt.busy': if (mode === 'tx') { abort(); ui('rx', ev.name); if (ctx) tone(ctx, [320, 260], 0.08); } break;
      case 'ptt.audio': piece(ev); break;
      case 'ptt.reach': if (mode === 'tx') hear.textContent = `${t('ptt.hear')}: ${ev.hear}`; break;
      case 'ptt.clip': feed = [ev.message, ...feed.filter((x) => x.id !== ev.message.id)].slice(0, 30); drawFeed(); break;
      case 'ptt.error':
        if (ev.code === 'no_position') { toast(t('ptt.no_pos')); if (mode === 'tx') abort(); } else if (ev.code === 'forbidden') toast(t('err.forbidden'));
        break;
      default:
    }
  };

  const join = () => wsSend({ type: 'ptt.join', chat_id: chatId });
  const switchTo = (id) => {
    if (id === chatId) return;
    if (mode === 'tx') release();
    stopRx(false); analyser = null; ui('idle');
    wsSend({ type: 'ptt.leave', chat_id: chatId });
    chatId = id; inAir = []; speakerId = null; feed = []; lastPosAt = 0;
    title.textContent = chatTitle(S.chats.get(id) || first);
    if (away) bgOn();
    drawChans(); drawPeople(); drawFeed();
    join(); setTimeout(sendPos, 200);
    loadMembers(); loadFeed(); loadAir();
  };
  chanSel.addEventListener('change', () => switchTo(Number(chanSel.value)));

  title.textContent = chatTitle(first);
  join();
  keep = setInterval(join, 20_000);          // after a lost connection the person is in the air again
  poll = setInterval(loadAir, 8_000);
  tick = setInterval(() => { if (mode === 'tx') pill.textContent = `${t('ptt.you_onair')} \u2022 ${mmss(Date.now() - txAt)}`; }, 250);
  drawChans(); drawPeople(); drawFeed(); ui('idle');
  loadMembers(); loadFeed(); loadAir();
  wave();

  const body = h('div', { class: 'ptt-grid' },
    h('aside', { class: 'ptt-left' }, h('div', { class: 'section-title' }, t('ptt.channels')), chan),
    h('section', { class: 'ptt-mid' },
      chanSel, title, people,
      h('div', { class: 'row ptt-range' }, h('label', { class: 'grow' }, t('ptt.range')), range), geoNote,
      pill, canvas, btn, hear,
      h('div', { class: 'ptt-togs' }, hands.el, ...(canBackground() ? [bg.el] : [])),
      h('details', { class: 'ptt-more' }, h('summary', null, t('ptt.more')),
        h('div', { class: 'ptt-togs' }, roger.el, noise.el),
        h('p', { class: 'muted ptt-note' }, t('ptt.hint')),
        ...(window.SuhbatNative?.pttBackground ? [h('p', { class: 'muted ptt-note' }, t('ptt.headset'))] : []))),
    h('aside', { class: 'ptt-right' }, h('div', { class: 'row section-title' }, h('span', { class: 'grow' }, t('ptt.feed')), feedCount), feedBox));

  // the notification that keeps the app awake while the window is away
  const bgOn = () => { try { shellBg()?.(true, chatTitle(S.chats.get(chatId) || first)); } catch { /* not in the app */ } document.body.dataset.pttBg = '1'; };
  const bgOff = () => { try { shellBg()?.(false, ''); } catch { /* not in the app */ } delete document.body.dataset.pttBg; };

  // everything is let go: left the air, the position and the microphone released
  const stop = () => {
    closed = true;
    clearInterval(keep); clearInterval(poll); clearInterval(tick); cancelAnimationFrame(raf);
    if (watch !== null) navigator.geolocation.clearWatch(watch);
    if (rec && rec.state !== 'inactive') { rec.onstop = null; rec.stop(); }
    wsSend({ type: 'ptt.leave', chat_id: chatId });
    stopRx(false);
    cp?.audio.pause();
    stream?.getTracks().forEach((x) => x.stop());
    document.removeEventListener('keydown', keyDown);
    document.removeEventListener('keyup', keyUp);
    S.ptt = null;
    session = null; away = false;
    window.__pttStop = null; window.__pttHeadset = null;
    bgOff();
  };

  const show = (chat) => {
    away = false; bgOff();
    if (chat && chat.id !== chatId) switchTo(chat.id);
    win = modal({ title: t('ptt.title'), className: 'ptt', body, onClose });
  };
  function onClose() {
    win = null;
    // with the background switch on the walkie-talkie stays in the air with the window put away
    if (canBackground() && bg.cb.checked && !closed) { away = true; bgOn(); return; }
    stop();
  }
  // the button of a headset (the Android app): one click starts the transmission, the next one ends it
  window.__pttHeadset = () => { if (closed) return; if (mode === 'tx') release(); else if (mode === 'idle') press(); };
  window.__pttStop = () => { if (win) { const w = win; bg.cb.checked = false; w.close(); } else stop(); };
  session = { show, get win() { return win; } };
  show();
  void clear;
  return win;
}
