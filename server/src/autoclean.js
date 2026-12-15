// Free the disk by itself: the files that match a rule the administrator set (kind, where, older than N days) are removed, the oldest first,
// and only while the disk is running low (unless the rule says "always"). The messages stay, without the attachment.
// Never touched: files of messages the administrators marked, pinned messages, a person's drive, stickers. Off until it is switched on.
import { q, tx } from './db.js';
import { getSetting, setSetting } from './access.js';
import { audit } from './service.js';
import { removeFile } from './files.js';
import { log, now } from './util.js';
import { alert, disk } from './ops.js';

const KINDS = {
  image: "f.mime LIKE 'image/%'", video: "f.mime LIKE 'video/%'", audio: "f.mime LIKE 'audio/%'",
  file: "f.mime NOT LIKE 'image/%' AND f.mime NOT LIKE 'video/%' AND f.mime NOT LIKE 'audio/%'",
};
const TG_TYPE = "CASE WHEN c.imported_from = 'tgbridge' AND tgk.kind = 'user' THEN 'direct' WHEN c.imported_from = 'tgbridge' AND tgk.kind IN ('group', 'channel') THEN tgk.kind ELSE c.type END";
const DEFAULTS = { enabled: false, kinds: ['video'], chat_types: ['group', 'channel'], older_days: 365, only_low: true, low_pct: 15 };
const PER_RUN_CAP = 20 * 1024 ** 3;   // a rule that is "always on" never takes more than this at once

export function getRule() {
  let s = {};
  try { s = JSON.parse(getSetting('autoclean', '{}')); } catch { /* defaults */ }
  return cleanRule({ ...DEFAULTS, ...s });
}
/** Only valid values get through: the rule comes from a form. */
export function cleanRule(r) {
  const pick = (v, allowed) => (Array.isArray(v) ? v.filter((x) => allowed.includes(x)) : []);
  return {
    enabled: !!r.enabled,
    kinds: pick(r.kinds, Object.keys(KINDS)),
    chat_types: pick(r.chat_types, ['direct', 'group', 'channel']),
    older_days: Math.min(3650, Math.max(7, Math.round(Number(r.older_days) || DEFAULTS.older_days))),
    only_low: r.only_low !== false,
    low_pct: Math.min(60, Math.max(3, Math.round(Number(r.low_pct) || DEFAULTS.low_pct))),
  };
}
export function saveRule(r) { const c = cleanRule(r); setSetting('autoclean', JSON.stringify(c)); return c; }

/** The SQL of the files a rule takes. Nothing is taken if no kind or no place is chosen. */
function filter(rule) {
  if (!rule.kinds.length || !rule.chat_types.length) return { sql: '0', args: [] };
  const where = [
    'f.chat_id IS NOT NULL', 'f.created_at < ?',
    `(${rule.kinds.map((k) => KINDS[k]).join(' OR ')})`,
    'EXISTS (SELECT 1 FROM messages m WHERE m.file_id = f.id)',
    // what the administrators marked, what is pinned, a person's drive and stickers are kept
    'NOT EXISTS (SELECT 1 FROM messages m JOIN admin_marks am ON am.message_id = m.id WHERE m.file_id = f.id)',
    'NOT EXISTS (SELECT 1 FROM messages m JOIN chats pc ON pc.pinned_message_id = m.id WHERE m.file_id = f.id)',
    'NOT EXISTS (SELECT 1 FROM drive_items d WHERE d.file_id = f.id)',
    'NOT EXISTS (SELECT 1 FROM stickers s WHERE s.file_id = f.id)',
  ];
  const args = [now() - rule.older_days * 86400_000];
  if (rule.chat_types.length < 3) {
    where.push(`f.chat_id IN (SELECT c.id FROM chats c LEFT JOIN tg_chats tgk ON tgk.chat_id = c.id WHERE ${TG_TYPE} IN (${rule.chat_types.map(() => '?').join(',')}))`);
    args.push(...rule.chat_types);
  }
  return { sql: where.join(' AND '), args };
}

/** How much a rule would take now, by kind (nothing is deleted). */
export function preview(rule = getRule()) {
  const { sql, args } = filter(rule);
  const total = q.get(`SELECT COUNT(*) AS files, COALESCE(SUM(f.size), 0) AS bytes FROM files f WHERE ${sql}`, ...args);
  const by = {};
  for (const k of rule.kinds) by[k] = q.get(`SELECT COUNT(*) AS files, COALESCE(SUM(f.size), 0) AS bytes FROM files f WHERE ${sql} AND (${KINDS[k]})`, ...args);
  return { ...total, by };
}

export const state = { last: null };
try { state.last = JSON.parse(getSetting('autoclean_last', 'null')); } catch { /* none */ }

/** One pass. `force`: also when the disk is fine (the button "clean now"); `by`: the administrator who pressed it. */
export function runAutoclean({ force = false, by = null, ip = null } = {}) {
  const rule = getRule();
  if (!force && !rule.enabled) return { skipped: 'off' };
  const d = disk();
  const freePct = d.total ? (d.free / d.total) * 100 : 100;
  const low = freePct < rule.low_pct;
  if (!force && rule.only_low && !low) return { skipped: 'disk_fine', free_pct: Math.round(freePct) };
  // while the disk is low: free enough to be a little above the line again; otherwise a capped part
  const need = rule.only_low && d.total ? Math.max(0, (rule.low_pct + 5) / 100 * d.total - d.free) : PER_RUN_CAP;
  const { sql, args } = filter(rule);
  const rows = q.all(`SELECT f.id, f.size FROM files f WHERE ${sql} ORDER BY f.created_at ASC LIMIT 20000`, ...args);
  const take = []; let bytes = 0;
  for (const f of rows) { if (bytes >= Math.min(need || PER_RUN_CAP, PER_RUN_CAP) && take.length) break; take.push(f); bytes += f.size; }
  if (!take.length) return { skipped: 'nothing', free_pct: Math.round(freePct) };
  const t = now();
  tx(() => {
    for (const f of take) {
      q.run("INSERT OR IGNORE INTO tg_media_skip (message_id, reason, at) SELECT m.id, 'purged', ? FROM messages m WHERE m.file_id = ? AND m.import_key LIKE 'tg:%'", t, f.id);
      q.run('DELETE FROM files WHERE id = ?', f.id);
    }
  });
  for (const f of take) removeFile(f.id);
  const res = { at: t, files: take.length, bytes, forced: force, free_pct_before: Math.round(freePct) };
  state.last = res;
  setSetting('autoclean_last', JSON.stringify(res));
  audit(by, 'admin.autoclean', { ip, details: { ...res, kinds: rule.kinds, chat_types: rule.chat_types, older_days: rule.older_days } });
  log('info', 'autoclean', res);
  alert(`🧹 Автоочистка места: удалено ${take.length} файлов, освобождено ${(bytes / 1024 ** 3).toFixed(1)} ГБ (${rule.kinds.join(', ')} старше ${rule.older_days} дн.). Сообщения остались без вложений.`);
  return res;
}

let timer = null;
export function startAutoclean() {
  if (timer) return;
  timer = setInterval(() => { try { runAutoclean(); } catch (e) { log('error', 'autoclean failed', { err: e.message }); } }, 6 * 3600_000);
  timer.unref();
}
