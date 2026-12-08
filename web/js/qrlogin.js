// Sign in by QR code. The sign-in screen shows a code; a phone that is already signed in scans it (in the app's scanner or with
// the phone camera) and confirms; the screen then signs in as the same account, and everything comes from the server as usual.
import { h } from './dom.js';
import { t, errText } from './i18n.js';
import { api } from './net.js';
import { qrCanvas } from './qr.js';
import { modal, toast } from './ui.js';

const PREFIX = '/#/qr/';

export const qrLink = (token) => `${location.origin}${PREFIX}${token}`;

/** The token inside a scanned or opened QR-login link, or null. */
export function qrTokenFrom(text) {
  const m = /#\/qr\/([A-Za-z0-9_-]{10,64})\s*$/.exec(String(text || ''));
  return m ? m[1] : null;
}

/** The code with its waiting loop. Returns { node, stop }; onDone(user) when a phone has approved it. */
export function qrLoginPanel(onDone) {
  const box = h('div', { class: 'qrlogin-box' });
  const status = h('p', { class: 'muted qrlogin-status', role: 'status' });
  let alive = true;
  let timer = 0;
  let gen = 0;       // a newer code replaces the older one on the screen
  let until = 0;
  let starting = false;
  let ticks = 0;
  // every code shown lately, the newest first: a phone may confirm one after the screen has already moved on to the next,
  // so the older ones are still watched for a few minutes (the confirmation is not lost, the screen signs in all the same)
  let live = [];

  const stopLoop = () => { clearTimeout(timer); timer = 0; };
  const loop = (ms) => { stopLoop(); if (alive) timer = setTimeout(tick, ms); };

  /** A new code. When the old one runs out this is called by itself: the person sees the bar run down and a fresh code appear, never an "expired" page. */
  async function fresh(auto = false) {
    if (starting) return;
    starting = true;
    const mine = ++gen;
    if (!auto) { box.replaceChildren(h('div', { class: 'qrlogin-wait' }, t('viewer.loading'))); status.textContent = ''; }
    let s;
    try { s = await api('POST', '/api/auth/qr/start'); } catch (e) { starting = false; if (mine !== gen || !alive) return; stopLoop(); status.textContent = e.status === 0 ? t('net.offline') : errText(e.code); box.replaceChildren(retry()); return; }
    starting = false;
    if (!alive || mine !== gen) return;
    const total = Math.max(10_000, s.expires_in - 3000);
    const bar = h('i');
    bar.style.animationDuration = `${total}ms`;
    box.replaceChildren(qrCanvas(qrLink(s.token), 220), h('div', { class: 'qr-timer', role: 'progressbar', 'aria-label': t('qrl.waiting') }, bar),
      s.code ? h('div', { class: 'qrlogin-code', title: t('qrl.code_hint') }, h('small', { class: 'muted' }, t('qrl.code_label')), h('b', null, `${s.code.slice(0, 4)} ${s.code.slice(4)}`)) : null);
    status.textContent = t('qrl.waiting');
    until = Date.now() + total;
    live.unshift({ token: s.token, secret: s.secret, born: Date.now() });
    live = live.slice(0, 4);
    loop(1500);
  }

  async function check(c) {
    try { return await api('GET', `/api/auth/qr/poll?token=${encodeURIComponent(c.token)}&secret=${encodeURIComponent(c.secret)}`); } catch { return null; } // a short network gap: the next round tries again
  }
  async function tick() {
    if (!alive) return;
    ticks++;
    if (Date.now() > until) fresh(true);
    // the newest code every round, the older ones every other round
    live = live.filter((c) => Date.now() - c.born < 240_000);
    const list = live.filter((c, i) => i === 0 || ticks % 2 === 0);
    const results = await Promise.all(list.map(async (c) => [c, await check(c)]));
    if (!alive) return;
    for (const [c, r] of results) {
      if (!r) continue;
      if (r.status === 'approved') { alive = false; stopLoop(); onDone(r.user); return; }
      if (r.status === 'denied') { alive = false; stopLoop(); box.replaceChildren(h('button', { class: 'btn secondary', type: 'button', onclick: () => { alive = true; live = []; fresh(); } }, t('qrl.refresh'))); status.textContent = errText(r.reason); return; }
      if (r.status === 'expired') { live = live.filter((x) => x !== c); if (!live.length) fresh(true); }
    }
    loop(2000);
  }
  // a tab that was in the background wakes up with an old code and a sleeping timer: look at once and replace the code if it ran out
  const wake = () => { if (alive && document.visibilityState === 'visible') { if (until && Date.now() > until - 2000) fresh(true); loop(0); } };
  document.addEventListener('visibilitychange', wake);
  const retry = () => h('button', { class: 'btn secondary', type: 'button', onclick: () => { live = []; fresh(); } }, t('qrl.refresh'));

  fresh();
  return { node: h('div', { class: 'qrlogin' }, box, status, h('ol', { class: 'qrlogin-steps' }, h('li', null, t('qrl.step1')), h('li', null, t('qrl.step2')), h('li', null, t('qrl.step3')))), stop() { alive = false; stopLoop(); document.removeEventListener('visibilitychange', wake); } };
}

/** "Edge on Windows" out of a User-Agent string. */
function deviceName(ua) {
  const s = String(ua || '');
  const app = /SuhbatShell\//.test(s) ? 'Suhbat-dosh' : /Edg\//.test(s) ? 'Edge' : /OPR\//.test(s) ? 'Opera' : /Firefox\//.test(s) ? 'Firefox' : /Chrome\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : '';
  const os = /Windows/.test(s) ? 'Windows' : /Android/.test(s) ? 'Android' : /iPhone|iPad/.test(s) ? 'iOS' : /Mac OS X/.test(s) ? 'macOS' : /Linux/.test(s) ? 'Linux' : '';
  return [app, os].filter(Boolean).join(' · ') || '—';
}

/** On the signed-in phone: ask before letting the other screen in. */
export async function approveQrLogin(tokenOrCode) {
  let info;
  const asCode = typeof tokenOrCode === 'object';
  try { info = await api('GET', `/api/auth/qr/info?${asCode ? `code=${encodeURIComponent(tokenOrCode.code)}` : `token=${encodeURIComponent(tokenOrCode)}`}`); } catch (e) { toast(e.code === 'qr_expired' || e.status === 404 ? t('qrl.expired') : errText(e.code)); return; }
  const dev = deviceName(info.device);
  const m = modal({
    title: t('qrl.approve_title'),
    body: [
      h('p', null, t('qrl.approve_text')),
      h('div', { class: 'qrlogin-dev' }, h('b', null, dev), h('small', { class: 'muted' }, `IP ${info.ip || '—'}`)),
      h('p', { class: 'muted' }, t('qrl.approve_warn')),
      h('div', { class: 'row', style: { gap: '8px', marginTop: '8px' } },
        h('button', { class: 'btn secondary', type: 'button', style: { flex: 1 }, onclick: () => m.close() }, t('common.cancel')),
        h('button', { class: 'btn', type: 'button', style: { flex: 1 }, onclick: async (e) => {
          e.currentTarget.disabled = true;
          try { await api('POST', '/api/auth/qr/approve', asCode ? { code: tokenOrCode.code } : { token: tokenOrCode }); toast(t('qrl.approved')); m.close(); } catch (ex) { toast(ex.code === 'qr_expired' ? t('qrl.expired') : errText(ex.code)); m.close(); }
        } }, t('qrl.allow'))),
    ],
  });
}
