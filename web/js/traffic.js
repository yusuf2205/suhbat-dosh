// Data usage, like Telegram's "Use of traffic": what this device has received and sent, by kind of data and by kind of network. Kept on the device.
import { netClass } from './downloads.js';

const KEY = 'suhbat.traffic.v1';
export const CATS = ['messages', 'photos', 'video', 'audio', 'files', 'other'];
export const NETS = ['wifi', 'cellular', 'roaming'];

const zero = () => Object.fromEntries(CATS.map((c) => [c, 0]));
const blank = () => ({ since: Date.now(), rx: { wifi: zero(), cellular: zero(), roaming: zero() }, tx: { wifi: zero(), cellular: zero(), roaming: zero() } });
function load() {
  try {
    const d = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (d?.rx && d?.tx) return d;
  } catch { /* start over */ }
  return blank();
}
let data = load();
let timer = 0;
function later() {
  if (timer) return;
  timer = setTimeout(() => { timer = 0; try { localStorage.setItem(KEY, JSON.stringify(data)); } catch { /* private mode */ } }, 3000);
}

/** dir: 'rx' | 'tx'. */
export function addTraffic(dir, cat, bytes) {
  if (!(bytes > 0) || !CATS.includes(cat)) return;
  let net = netClass();
  if (!NETS.includes(net)) net = 'wifi';
  data[dir][net][cat] = (data[dir][net][cat] || 0) + Math.round(bytes);
  later();
}

export function trafficStats() {
  const byCat = Object.fromEntries(CATS.map((c) => [c, { rx: 0, tx: 0 }]));
  const byNet = Object.fromEntries(NETS.map((n) => [n, { rx: 0, tx: 0 }]));
  for (const dir of ['rx', 'tx']) {
    for (const n of NETS) for (const c of CATS) { const v = data[dir][n]?.[c] || 0; byCat[c][dir] += v; byNet[n][dir] += v; }
  }
  const sum = (o, k) => Object.values(o).reduce((s, x) => s + x[k], 0);
  return { since: data.since, byCat, byNet, rx: sum(byCat, 'rx'), tx: sum(byCat, 'tx') };
}

export function resetTraffic() {
  data = blank();
  try { localStorage.setItem(KEY, JSON.stringify(data)); } catch { /* ignore */ }
}

/** Which kind of data a finished request was. */
function catOf(e) {
  let u;
  try { u = new URL(e.name); } catch { return 'other'; }
  const i = e.initiatorType;
  if (u.origin !== location.origin) return 'other';
  if (u.pathname.startsWith('/api/files/')) {
    if (i === 'video') return 'video';
    if (i === 'audio') return 'audio';
    if (u.searchParams.has('dl') || u.searchParams.has('inline') || u.searchParams.has('t')) return 'files';
    return 'photos';
  }
  if (u.pathname.startsWith('/api/')) return 'messages';
  return 'other';
}

try {
  performance.setResourceTimingBufferSize?.(1500);
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      // transferSize is 0 for what came from the device cache: that cost nothing
      if (e.transferSize > 0) addTraffic('rx', catOf(e), e.transferSize);
    }
  }).observe({ type: 'resource', buffered: true });
} catch { /* an old browser: only what the app counts by itself */ }

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { try { localStorage.setItem(KEY, JSON.stringify(data)); } catch { /* ignore */ } }
});
