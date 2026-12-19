// A notice for everybody ("the server is being updated until 22:00"): a text and, if wanted, the time it stops showing by itself.
import { HttpError } from './util.js';
import { getSetting, setSetting } from './access.js';

/** What is shown right now, or null (a notice whose time has passed is not shown). */
export function currentMaintenance() {
  const raw = getSetting('maintenance', '');
  if (!raw) return null;
  try {
    const m = JSON.parse(raw);
    if (!m?.text) return null;
    if (m.until && m.until <= Date.now()) return null;
    return { text: String(m.text), until: m.until || null };
  } catch { return null; }
}

/** An empty text switches the notice off. */
export function saveMaintenance(text, until) {
  const t = String(text ?? '').trim();
  if (!t) { setSetting('maintenance', ''); return null; }
  if (t.length > 200) throw new HttpError(400, 'invalid_input');
  let u = null;
  if (until !== null && until !== undefined && until !== '') {
    u = Number(until);
    if (!Number.isFinite(u) || u <= Date.now() || u > Date.now() + 30 * 86400_000) throw new HttpError(400, 'invalid_input');
  }
  setSetting('maintenance', JSON.stringify({ text: t, until: u }));
  return { text: t, until: u };
}
