// What the network watchman and the bot of the NAS write into a folder appears in the administrators' journal:
// the switches of the network (LAN1 <-> LAN2) and what the administrators did with the bot or the panel (restart, port test, settings).
import fs from 'node:fs';
import path from 'node:path';
import { q } from './db.js';
import { log } from './util.js';

const DIR = process.env.NETCTL_DIR || '/netctl';
const lastOf = (action) => Number(q.get("SELECT MAX(CAST(json_extract(details, '$.at') AS INTEGER)) AS t FROM audit_log WHERE action = ?", action)?.t) || 0;
const lines = (file, keep) => { try { return fs.readFileSync(path.join(DIR, file), 'utf8').trim().split('\n').slice(-keep); } catch { return []; } };   // no folder: nothing to import

function importSwitches() {
  const last = lastOf('net.switch');
  let n = 0;
  for (const line of lines('events.log', 100)) {
    const [at, from, to, why] = line.split('|');
    const t = Number(at);
    if (!Number.isInteger(t) || t <= last || !from || !to) continue;
    q.run('INSERT INTO audit_log (ts, actor_id, action, details) VALUES (?,?,?,?)', t * 1000, null, 'net.switch',
      JSON.stringify({ at: t, from: String(from).slice(0, 20), to: String(to).slice(0, 20), why: String(why || '').slice(0, 200) }));
    n += 1;
  }
  if (n) log('info', 'network switches added to the journal', { count: n });
}

// "time in ms|who|action|detail"
function importActions() {
  const last = lastOf('net.action');
  for (const line of lines('actions.log', 200)) {
    const [at, who, action, detail] = line.split('|');
    const t = Number(at);
    if (!Number.isInteger(t) || t <= last || !action) continue;
    q.run('INSERT INTO audit_log (ts, actor_id, action, details) VALUES (?,?,?,?)', t, null, 'net.action',
      JSON.stringify({ at: t, who: String(who || '').slice(0, 80), action: String(action).slice(0, 30), detail: String(detail || '').slice(0, 120) }));
  }
}

export function startNetLog() {
  const run = () => { try { importSwitches(); importActions(); } catch (e) { log('warn', 'network journal', { err: e.message }); } };
  setTimeout(run, 5000).unref();
  setInterval(run, Number(process.env.NETCTL_EVERY_MS) || 60_000).unref();
}
