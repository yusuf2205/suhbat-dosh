// The switches of the NAS network (LAN1 <-> LAN2), written by the network watchman into a folder, appear in the administrators' journal.
import fs from 'node:fs';
import path from 'node:path';
import { q } from './db.js';
import { log } from './util.js';

const DIR = process.env.NETCTL_DIR || '/netctl';

function importOnce() {
  let text;
  try { text = fs.readFileSync(path.join(DIR, 'events.log'), 'utf8'); } catch { return; }   // no folder: nothing to import
  const last = Number(q.get("SELECT MAX(CAST(json_extract(details, '$.at') AS INTEGER)) AS t FROM audit_log WHERE action = 'net.switch'")?.t) || 0;
  let n = 0;
  for (const line of text.trim().split('\n')) {
    const [at, from, to, why] = line.split('|');
    const t = Number(at);
    if (!Number.isInteger(t) || t <= last || !from || !to) continue;
    q.run('INSERT INTO audit_log (ts, actor_id, action, details) VALUES (?,?,?,?)', t * 1000, null, 'net.switch',
      JSON.stringify({ at: t, from: String(from).slice(0, 20), to: String(to).slice(0, 20), why: String(why || '').slice(0, 200) }));
    n += 1;
  }
  if (n) log('info', 'network switches added to the journal', { count: n });
}

export function startNetLog() {
  const run = () => { try { importOnce(); } catch (e) { log('warn', 'network journal', { err: e.message }); } };
  setTimeout(run, 5000).unref();
  setInterval(run, 60_000).unref();
}
