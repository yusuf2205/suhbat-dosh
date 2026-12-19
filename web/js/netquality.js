import { S } from './state.js';

// How good the connection is right now, and who goes first when it is poor.
// Where the browser reports the connection (Chrome, Edge, Android) it is believed; elsewhere the network counts as good.

/** A slow connection (2G / 3G, "data saver", or a measured speed under about 1.5 Mbit/s). */
export function slowNet() {
  if (S.prefs?.dataSaver) return true;   // switched on by hand in Settings → Automatic download
  const c = typeof navigator !== 'undefined' ? navigator.connection : null;
  if (!c) return false;
  if (c.saveData) return true;
  if (/^(slow-2g|2g|3g)$/.test(c.effectiveType || '')) return true;
  return typeof c.downlink === 'number' && c.downlink > 0 && c.downlink < 1.5;
}

// Text before pictures: while a message is on its way, the files wait for their next part.
let texts = 0;
let waiters = [];
export function textStart() { texts += 1; }
export function textEnd() {
  texts = Math.max(0, texts - 1);
  if (!texts) { const w = waiters; waiters = []; for (const f of w) f(); }
}
/** Resolves when no message is being sent (at most `max` ms, so a file never starves). */
export function textIdle(max = 8000) {
  if (!texts) return Promise.resolve();
  return new Promise((res) => {
    const t = setTimeout(res, max);
    waiters.push(() => { clearTimeout(t); res(); });
  });
}
