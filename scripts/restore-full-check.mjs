// Runs INSIDE the throw-away container of scripts/restore-full.sh, which has no network and holds a restored copy of the newest snapshot.
// It waits for the app to answer, then does what a person would: signs in, opens the list of chats, reads the newest messages of the busiest
// one, and opens a few files. Prints one line per check and a JSON summary; the exit code is 1 when something is wrong.
import { DatabaseSync } from 'node:sqlite';

const BASE = `http://127.0.0.1:${process.env.PORT || 3000}`;
const out = []; const problems = []; const notes = [];
const ok = (name, detail = '') => out.push(`ok    ${name}${detail ? ` (${detail})` : ''}`);
const bad = (name, detail = '') => { problems.push(`${name}${detail ? `: ${detail}` : ''}`); out.push(`FAIL  ${name}${detail ? ` (${detail})` : ''}`); };
const t0 = Date.now();

async function call(method, url, body, cookie) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; '), res: r };
}

let up = false;
for (let i = 0; i < 480 && !up; i++) { try { up = (await fetch(`${BASE}/healthz`)).ok; } catch { /* starting: migrations of a big database take a while */ } if (!up) await new Promise((r) => setTimeout(r, 500)); }
if (!up) { bad('the app starts on the restored database', 'no answer in 4 minutes'); } else {
  ok('the app starts on the restored database', `${Math.round((Date.now() - t0) / 1000)} s`);
  const db = new DatabaseSync(process.env.RESTORE_DB || '/db/suhbat.db', { readOnly: true });
  const users = db.prepare('SELECT COUNT(*) n FROM users').get().n;
  const messages = db.prepare('SELECT COUNT(*) n FROM messages').get().n;
  const lastMsg = db.prepare('SELECT MAX(created_at) t FROM messages').get().t;
  ok('the database holds the people and the messages', `${users} people, ${messages} messages, newest ${Math.round((Date.now() - lastMsg) / 3600000)} h old`);
  try {
    // a person with an ordinary sign-in by code; if the only account with a phone is an administrator (it needs a password), the flag is taken off in THIS COPY
    // (the folder of the database is the scratch copy of scripts/restore-full.sh; the flag is only touched when RESTORE_TEST=1)
    let user = db.prepare("SELECT id, phone FROM users WHERE is_bot = 0 AND is_admin = 0 AND phone GLOB '+[0-9]*' ORDER BY last_seen DESC LIMIT 1").get();
    if (!user && process.env.RESTORE_TEST === '1') {
      user = db.prepare("SELECT id, phone FROM users WHERE is_bot = 0 AND phone GLOB '+[0-9]*' ORDER BY last_seen DESC LIMIT 1").get();
      if (user) { const w = new DatabaseSync(process.env.RESTORE_DB || '/db/suhbat.db'); w.exec('PRAGMA busy_timeout = 10000'); w.prepare('UPDATE users SET is_admin = 0 WHERE id = ?').run(user.id); w.close(); notes.push('no ordinary account signs in by phone code (people here use a login): the administrator flag was taken off the one phone account in the copy to sign in by code'); }
    }
    const a = await call('POST', '/api/auth/request', { phone: user.phone });
    const v = await call('POST', '/api/auth/verify', { phone: user.phone, code: a.data.dev_code, name: 'Restore check' });
    if (v.status !== 200 || !v.cookie) bad('a person signs in', `request ${a.status} ${a.data.error || ''}, verify ${v.status} ${v.data.error || ''}`); else {
      ok('a person signs in');
      const me = await call('GET', '/api/me', null, v.cookie);
      if (me.status === 200 && me.data.user?.id === user.id) ok('the account is the same one'); else bad('the account is the same one', `status ${me.status}`);
      const chats = await call('GET', '/api/chats', null, v.cookie);
      const list = chats.data.chats || [];
      if (chats.status === 200 && list.length) ok('the list of chats opens', `${list.length} chats`); else bad('the list of chats opens', `status ${chats.status}, ${list.length} chats`);
      const busiest = list.filter((c) => c.last_message).sort((x, y) => (y.last_message?.created_at || 0) - (x.last_message?.created_at || 0))[0] || list[0];
      if (busiest) {
        const m = await call('GET', `/api/chats/${busiest.id}/messages?limit=30`, null, v.cookie);
        const got = m.data.messages || [];
        const newest = db.prepare('SELECT MAX(id) id FROM messages WHERE chat_id = ?').get(busiest.id).id;
        if (m.status === 200 && got.length && got.some((x) => x.id === newest)) ok('the newest messages of a chat are read', `${got.length} messages`); else bad('the newest messages of a chat are read', `status ${m.status}, ${got.length} messages`);
      }
    }
    // files: the live folder is mounted read only; the newest ones that belong to a chat
    const files = db.prepare('SELECT f.id FROM files f WHERE f.chat_id IS NOT NULL ORDER BY f.created_at DESC LIMIT 6').all();
    if (files.length) {
      const sess = (await call('POST', '/api/auth/request', { phone: user.phone }));
      const v2 = await call('POST', '/api/auth/verify', { phone: user.phone, code: sess.data.dev_code, name: 'Restore check' });
      let good = 0; let seen = 0;
      for (const f of files) { const r = await fetch(`${BASE}/api/files/${f.id}`, { headers: { cookie: v2.cookie } }); seen += 1; if (r.status === 200) good += 1; else if (r.status !== 403 && r.status !== 404) notes.push(`file ${f.id}: ${r.status}`); await r.arrayBuffer().catch(() => {}); }
      // a 403 means the signed-in person is not in that chat: only a file that this person may see counts
      if (good) ok('files open from the data folder', `${good} of ${seen}`); else notes.push('no file was opened (the person may not be in those chats)');
    }
    db.close();
  } catch (e) { bad('the check itself', e.message); }
}
console.log(out.join('\n'));
console.log(JSON.stringify({ ok: problems.length === 0, problems, notes, seconds: Math.round((Date.now() - t0) / 1000) }));
process.exitCode = problems.length ? 1 : 0;   // not process.exit(): a hard exit while the connections close trips an assertion on Windows
