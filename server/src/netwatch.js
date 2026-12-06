// The server watches itself: the event loop must never stand still. One long synchronous job (a heavy query) freezes the whole messenger,
// as it once did; here a freeze is measured and reported to the NAS bot together with the slowest requests of the last minute.
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { netAlert } from './netalert.js';

const FREEZE_MS = Number(process.env.NETWATCH_FREEZE_MS) || 2000;
const SLOW_P99_MS = Number(process.env.NETWATCH_P99_MS) || 500;
const recent = [];   // slow requests: {p, ms, at}

export function noteRequest(p, ms) {
  if (ms < 300) return;
  recent.push({ p, ms, at: Date.now() });
  if (recent.length > 40) recent.shift();
}

const slowest = (now) => recent.filter((r) => now - r.at < 90_000).sort((a, b) => b.ms - a.ms).slice(0, 3).map((r) => `${r.p} — ${(r.ms / 1000).toFixed(1)} с`);

/** A window of ten seconds: the longest stop and the 99th percentile of the delay (ms). Returns the message to send, or null. */
export function evaluate(state, maxMs, p99Ms, now = Date.now()) {
  state.slow = p99Ms > SLOW_P99_MS ? (state.slow || 0) + 1 : 0;
  const told = now - (state.told || 0) < 30 * 60_000;
  if (maxMs >= FREEZE_MS && !told) {
    state.told = now;
    const s = slowest(now);
    return `🧊 Сервер мессенджера «замирал» на ${(maxMs / 1000).toFixed(1)} с: в это время никто не получал ответов.${s.length ? `\nСамые долгие запросы минуты:\n${s.join('\n')}` : '\nЗапрос-виновник не найден (возможно, фоновая задача).'}`;
  }
  if (state.slow >= 6 && !told) {   // a minute of slowness
    state.told = now;
    return `🐢 Сервер мессенджера тормозит уже минуту: типичная задержка ${Math.round(p99Ms)} мс.${slowest(now).length ? `\nДолгие запросы:\n${slowest(now).join('\n')}` : ''}`;
  }
  return null;
}

export function startNetWatch() {
  const h = monitorEventLoopDelay({ resolution: 20 });
  h.enable();
  const state = {};
  setInterval(() => {
    const maxMs = h.max / 1e6; const p99 = h.percentile(99) / 1e6;
    h.reset();
    const msg = evaluate(state, Number.isFinite(maxMs) ? maxMs : 0, Number.isFinite(p99) ? p99 : 0);
    if (msg) netAlert('warn', msg);
  }, 10_000).unref();
}
