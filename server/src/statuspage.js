// The public status page (/status): how the site was doing over the last 30 days. It is made from the journal of the breaks of the internet that
// the network watchman of the NAS keeps (outages.log: "from ms|to ms|ports|site was down"). Nothing private goes out: only days, minutes and
// the number of breaks, never ports, addresses or names.
import fs from 'node:fs';
import path from 'node:path';

const DIR = process.env.NETCTL_DIR || '/netctl';
const DAY = 86400000, TZ = 5 * 3600000;   // Tashkent days
const dayKey = (ms) => new Date(ms + TZ).toISOString().slice(0, 10);

export function publicStatus(now = Date.now(), days = 30) {
  let rows = [];
  try {
    rows = fs.readFileSync(path.join(DIR, 'outages.log'), 'utf8').trim().split('\n').filter(Boolean)
      .map((l) => { const [a, b] = l.split('|'); return { from: Number(a), to: Number(b) }; })
      .filter((r) => Number.isFinite(r.from) && Number.isFinite(r.to) && r.to > r.from);
  } catch { /* no folder or no breaks: all days are good */ }
  const start = now - days * DAY;
  const per = new Map();
  for (let i = days - 1; i >= 0; i--) per.set(dayKey(now - i * DAY), 0);
  const incidents = [];
  for (const r of rows) {
    if (r.to < start) continue;
    let t = Math.max(r.from, start);
    while (t < r.to) {   // a break across midnight is shared between the days
      const k = dayKey(t); const dayEnd = (Math.floor((t + TZ) / DAY) + 1) * DAY - TZ;
      const part = Math.min(r.to, dayEnd) - t;
      if (per.has(k)) per.set(k, per.get(k) + part);
      t = Math.min(r.to, dayEnd);
    }
    incidents.push({ at: r.from, minutes: Math.max(1, Math.round((r.to - r.from) / 60000)) });
  }
  const list = [...per].map(([date, ms]) => ({ date, minutes: Math.round(ms / 60000) }));
  const total = list.reduce((a, d) => a + d.minutes, 0);
  return {
    now, days: list, incidents: incidents.slice(-8).reverse(), breaks: incidents.length, minutes: total,
    uptime: Math.max(0, Math.round((1 - total / (days * 1440)) * 10000) / 100),
  };
}

let cache = { at: 0, v: null };
export const publicStatusCached = () => {
  if (Date.now() - cache.at > 60_000) cache = { at: Date.now(), v: publicStatus() };
  return cache.v;
};
