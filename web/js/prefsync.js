// The settings are the same on every device of the person: each change is sent to the server with its time, the other devices get it at once,
// and a device that was off catches up when it connects. Settings that only make sense on one device (which microphone, the layout of this window) stay local.
import { S, fire, onPrefsSaved, savePrefsLocal } from './state.js';
import { api } from './net.js';

const LOCAL = new Set(['camId', 'micId', 'spkId', 'desktop', 'info', 'railWide', 'audioProcessing', 'strongNoise', 'capOk', 'dataSaver']);
const BASE = { theme: 'auto', sound: true, desktop: false, textScale: 1, info: false };   // what a fresh device has: not worth sending

let uid = null;
let meta = {};      // key -> { at, j }: the time of the last change and the value (as JSON) it had
let pending = new Set();
let timer = 0;
let busy = false;

const metaKey = () => `suhbat.prefs.meta.${uid}`;
const load = () => { try { const o = JSON.parse(localStorage.getItem(metaKey()) || '{}'); meta = o.meta || {}; pending = new Set(o.pending || []); } catch { meta = {}; pending = new Set(); } };
const store = () => { try { localStorage.setItem(metaKey(), JSON.stringify({ meta, pending: [...pending] })); } catch { /* private mode */ } };
const json = (v) => (v === undefined ? '' : JSON.stringify(v));
const synced = (k) => !LOCAL.has(k) && /^[A-Za-z][A-Za-z0-9]{0,31}$/.test(k);

/** Notes what changed in S.prefs since the last look and queues it for the server. */
function stamp() {
  if (uid === null) return;
  const keys = new Set([...Object.keys(S.prefs), ...Object.keys(meta)].filter(synced));
  for (const k of keys) {
    const j = json(S.prefs[k]);
    if (meta[k]?.j === j) continue;
    if (!meta[k] && k in BASE && S.prefs[k] === BASE[k]) { meta[k] = { at: 0, j }; continue; }
    meta[k] = { at: Date.now(), j };
    pending.add(k);
  }
  store();
  if (pending.size) { clearTimeout(timer); timer = setTimeout(push, 800); }
}

async function push() {
  if (busy || !pending.size || uid === null) return;
  busy = true;
  const keys = [...pending];
  const changes = Object.fromEntries(keys.map((k) => [k, { v: S.prefs[k] ?? null, at: meta[k]?.at || Date.now() }]));
  try {
    const r = await api('PUT', '/api/prefs', { changes });
    for (const k of keys) pending.delete(k);
    store();
    take(r.prefs);   // the server may hold a later change of the same setting
  } catch { setTimeout(push, 15000); }
  busy = false;
}

/** Takes the entries { key: { v, at } } the server holds when they are newer than what this device knows. */
function take(remote, { first = false } = {}) {
  const changed = [];
  for (const [k, e] of Object.entries(remote || {})) {
    if (!synced(k) || !e || typeof e.at !== 'number') continue;
    const mine = meta[k];
    if (mine && mine.at >= e.at) continue;
    if (!mine && !first && pending.has(k)) continue;
    if (e.v === null) delete S.prefs[k]; else S.prefs[k] = e.v;
    meta[k] = { at: e.at, j: json(e.v ?? undefined) };
    pending.delete(k);
    changed.push(k);
  }
  if (!changed.length) return;
  savePrefsLocal();
  store();
  const has = (...ks) => ks.some((k) => changed.includes(k));
  if (has('lang')) fire('relang');
  if (has('theme', 'palette', 'themeFrom', 'themeTo', 'textScale', 'motion', 'compact')) fire('theme');
  if (has('navItems')) fire('navbar');
  fire('prefs');
  fire('chats');
}

/** After the sign-in and after every reconnect: fetch the settings of the person, send what only this device has. */
export async function syncPrefs() {
  if (!S.me) return;
  if (uid !== S.me.id) { uid = S.me.id; load(); }
  try {
    const r = await api('GET', '/api/prefs');
    const first = !Object.keys(meta).length;
    take(r.prefs, { first });
    // what this device has and the server has not: sent once (not the values every fresh device starts with)
    for (const k of Object.keys(S.prefs)) if (synced(k) && !r.prefs[k] && !meta[k] && !(k in BASE && S.prefs[k] === BASE[k])) { meta[k] = { at: Date.now(), j: json(S.prefs[k]) }; pending.add(k); }
    stamp();
    if (pending.size) push();
  } catch { /* offline: tried again at the next connection */ }
}

/** The event "prefs.update": another device changed settings. */
export function applyRemotePrefs(prefs) { if (uid !== null) take(prefs); }

onPrefsSaved(() => stamp());
