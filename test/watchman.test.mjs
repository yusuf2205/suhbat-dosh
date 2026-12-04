// The watchman against a real server and a fake bridge: tells only the owner, acts only after a button, one press only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 4700 + Math.floor(Math.random() * 200);
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-'));
const world = { accounts: {}, calls: [], down: false, gone: [] };
const tgs = { sent: [], edited: [], queue: [], next: 1, upd: 1, push(u) { this.queue.push({ update_id: this.upd++, ...u }); } };
let telegram;
let server, bridge;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms = 8000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error(`timeout: ${what}`); await sleep(100); } };

class Client {
  constructor(name, phone) { this.name = name; this.phone = phone; this.cookie = ''; }
  async call(method, url, body) {
    const res = await fetch(BASE + url, { method, headers: { ...(this.cookie ? { cookie: this.cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const sc = res.headers.get('set-cookie'); if (sc) this.cookie = sc.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => ({})) };
  }
  async login() {
    const r = await this.call('POST', '/api/auth/request', { phone: this.phone });
    let v = await this.call('POST', '/api/auth/verify', { phone: this.phone, code: r.data.dev_code });
    if (v.data.needs_name) v = await this.call('POST', '/api/auth/verify', { phone: this.phone, code: r.data.dev_code, name: this.name });
    this.user = v.data.user; return this;
  }
}
const db = () => { const d = new DatabaseSync(path.join(dataDir, 'suhbat.db')); d.exec('PRAGMA busy_timeout=5000'); return d; };
const agentMessages = () => { const d = db(); try { return d.prepare("select m.id, m.chat_id, m.text, m.markup from messages m join users u on u.id=m.sender_id where u.phone='system:watchman' order by m.id").all(); } finally { d.close(); } };
const buttons = (m) => (m.markup ? JSON.parse(m.markup).inline_keyboard.flat() : []);

before(async () => {
  bridge = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (world.down) { res.statusCode = 500; return res.end('{}'); }
    if (!['/health', '/accounts', '/login/status'].includes(u.pathname)) world.calls.push(`${u.pathname}:${u.searchParams.get('u')}`);
    res.setHeader('content-type', 'application/json');
    const gone = u.pathname === '/login/status' && world.gone.includes(Number(u.searchParams.get('u')));
    res.end(JSON.stringify(u.pathname === '/accounts' ? { accounts: world.accounts } : gone ? { linked: false, starting: false } : { ok: true }));
  });
  await new Promise((r) => bridge.listen(0, '127.0.0.1', r));
  telegram = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => (body += c)); req.on('end', async () => {
      const method = req.url.split('/').pop(); const data = body ? JSON.parse(body) : {};
      let result = true;
      if (method === 'getMe') result = { id: 1, username: 'test_bot' };
      if (method === 'getUpdates') { for (let i = 0; i < 10 && !tgs.queue.length; i++) await sleep(30); result = tgs.queue.splice(0); }
      if (method === 'sendMessage') { result = { message_id: tgs.next++ }; tgs.sent.push({ ...data, message_id: result.message_id }); }
      if (method === 'editMessageText') tgs.edited.push(data);
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true, result }));
    });
  });
  await new Promise((r) => telegram.listen(0, '127.0.0.1', r));
  server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/src/index.js'], {
    cwd: root, stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, OTP_MODE: 'dev', NODE_ENV: 'test', LOG_LEVEL: 'error', OTP_REQUESTS_PER_IP: '500', BRIDGE_TOKEN: 'b'.repeat(40), TGBRIDGE_URL: `http://127.0.0.1:${bridge.address().port}`, WATCHMAN: 'on', TELEGRAM_BOT_TOKEN: '123:TEST', TELEGRAM_API_BASE: `http://127.0.0.1:${telegram.address().port}`, WATCHMAN_FIRST_MS: '1500', WATCHMAN_INTERVAL_MS: '400' },
  });
  await until(async () => { try { return (await fetch(BASE + '/healthz')).ok; } catch { return false; } }, 'server start');
});
after(() => { server?.kill(); bridge?.close(); telegram?.close(); });

test('watchman', { timeout: 160_000 }, async () => {
  const owner = await new Client('Owner', '+998901110001').login();
  const ann = await new Client('Ann', '+998901110002').login();
  const d = db();
  d.prepare('update users set is_admin=1, admin_owner=1 where id=?').run(owner.user.id);
  d.prepare('update users set is_admin=0, admin_owner=0 where id=?').run(ann.user.id);
  d.prepare("update users set telegram_id='777' where id=?").run(owner.user.id);
  d.prepare("update users set telegram_id='888' where id=?").run(ann.user.id);
  d.prepare("insert into tg_bridge (user_id, tg_name, tg_username, created_at) values (?,?,?,?)").run(ann.user.id, 'Ann', 'ann', Date.now());
  d.close();
  world.accounts = { [ann.user.id]: { connected: false, progress: { state: 'idle' } } };

  // 1. a disconnected account is told to the owner with a question, and nothing is done by itself
  const m = await until(() => agentMessages().find((x) => x.text.includes('Не синхронизируются') && x.markup), 'alert');
  console.log('\n----- пример сообщения -----\n' + m.text + '\n' + buttons(m).map((b) => `[ ${b.text} ]`).join('\n'));
  await sleep(1500);
  assert.equal(world.calls.filter((c) => c.startsWith('/restart')).length, 0, 'nothing without permission');
  assert.equal(agentMessages().filter((x) => x.text.includes('Не синхронизируются')).length, 1, 'said once, not every check');
  const members = (() => { const d2 = db(); try { return d2.prepare('select user_id from members where chat_id=?').all(m.chat_id).map((r) => r.user_id); } finally { d2.close(); } })();
  assert.ok(members.includes(owner.user.id) && !members.includes(ann.user.id), 'only the owner');

  // 2. somebody else cannot press the button
  const allow = buttons(m)[0].callback_data;
  const foreign = await ann.call('POST', '/api/bots/callback', { message_id: m.id, data: allow });
  assert.equal(foreign.status, 404);
  const forged = await owner.call('POST', '/api/bots/callback', { message_id: m.id, data: 'w:ok:999:backup' });
  assert.equal(forged.status, 400, 'a button that is not on the message');
  assert.equal(world.calls.length, 0);

  // 3. the owner allows: done once, a second press does nothing
  assert.equal((await owner.call('POST', '/api/bots/callback', { message_id: m.id, data: allow })).status, 200);
  await owner.call('POST', '/api/bots/callback', { message_id: m.id, data: allow });
  assert.equal(world.calls.filter((c) => c.startsWith('/restart')).length, 1);
  const after1 = agentMessages().find((x) => x.id === m.id);
  assert.ok(!after1.markup && after1.text.includes('✅'));
  console.log('\n----- после разрешения -----\n' + after1.text);

  // 4. solved: the message says so
  world.accounts[ann.user.id] = { connected: true, progress: { state: 'running' } };
  await until(() => agentMessages().find((x) => x.id === m.id && x.text.startsWith('✅ Больше не наблюдается')), 'resolved');

  // 5. an interrupted history copy is noticed; declining does nothing and keeps it quiet
  await sleep(900);
  world.accounts[ann.user.id] = { connected: true, progress: { state: 'idle' } };
  const c = await until(() => agentMessages().find((x) => x.text.includes('Копирование истории прервалось') && x.markup), 'interrupted');
  console.log('\n----- прерванная докачка -----\n' + c.text + '\n' + buttons(c).map((b) => `[ ${b.text} ]`).join('\n'));
  const no = buttons(c).find((b) => b.callback_data.startsWith('w:no:')).callback_data;
  const before = world.calls.length;
  await owner.call('POST', '/api/bots/callback', { message_id: c.id, data: no });
  await sleep(1500);
  assert.equal(world.calls.length, before);
  assert.equal(agentMessages().filter((x) => x.text.includes('Копирование истории прервалось')).length, 1);

  // 6. /status answers the owner; another person gets nothing but a refusal
  const chat = await owner.call('POST', `/api/chats/${m.chat_id}/messages`, { text: '/status', client_id: 'watch-status-1' });
  assert.ok(chat.status < 300, JSON.stringify(chat.data));
  const st = await until(() => agentMessages().find((x) => x.text.startsWith('Сейчас не так')), 'status');
  console.log('\n----- ответ на /status -----\n' + st.text);

  // 7. Telegram: only the administrator gets the question there, only their press counts, and only once
  const earlier = tgs.sent.length;   // the question of step 1 is there already: a new one is waited for
  world.accounts[ann.user.id] = { connected: false, progress: { state: 'idle' } };
  const t = await until(() => tgs.sent.slice(earlier).find((x) => x.text.includes('Не синхронизируются')), 'telegram alert');
  assert.ok(tgs.sent.every((x) => x.chat_id === '777'), 'nobody else gets anything');
  const rows = t.reply_markup.inline_keyboard.flat();
  console.log('\n----- в Telegram -----\n' + t.text + '\n' + rows.map((b) => `[ ${b.text} ]`).join('\n'));
  const restarts = () => world.calls.filter((c) => c.startsWith('/restart')).length;
  const base = restarts();
  const tap = (from, chat, data = rows[0].callback_data, mid = t.message_id) => tgs.push({ callback_query: { id: 'c' + Math.random(), from: { id: from }, message: { message_id: mid, chat: { id: chat, type: 'private' } }, data } });
  tap(888, 888); tap(888, 777); tap(777, 777, rows[0].callback_data, 99999);
  await sleep(1200);
  assert.equal(restarts(), base, 'a stranger or a wrong message does nothing');
  tap(777, 777); tap(777, 777);
  await until(() => restarts() === base + 1, 'allowed from telegram');
  await sleep(900);
  assert.equal(restarts(), base + 1, 'once');
  await until(() => tgs.edited.some((x) => x.message_id === t.message_id && x.text.includes('✅')), 'telegram message updated');
  const inApp = agentMessages().filter((x) => x.text.includes('Не синхронизируются')).at(-1);
  assert.ok(!inApp.markup && inApp.text.includes('✅'), 'the messenger shows the same');

  // 8. /status in Telegram answers the administrator only
  const n = tgs.sent.length;
  tgs.push({ message: { chat: { id: 888, type: 'private' }, from: { id: 888 }, text: '/status' } });
  tgs.push({ message: { chat: { id: 777, type: 'private' }, from: { id: 777 }, text: '/status' } });
  const a = await until(() => tgs.sent.slice(n).find((x) => x.chat_id === '777' && x.text.startsWith('Сейчас')), 'telegram status');
  assert.ok(!tgs.sent.slice(n).some((x) => x.chat_id === '888' && x.text.startsWith('Сейчас')));
  console.log('\n----- /status в Telegram -----\n' + a.text);

  // 9. commands in the messenger: the administrator and an ordinary person
  const agent = agentMessages()[0];
  const mine = async (who, chatId, text) => {
    const n = agentMessages().filter((x) => x.chat_id === chatId).length;
    const r = await who.call('POST', `/api/chats/${chatId}/messages`, { text, client_id: `cmd-${Math.random().toString(36).slice(2, 12)}` });
    assert.ok(r.status < 300, JSON.stringify(r.data));
    return until(() => agentMessages().filter((x) => x.chat_id === chatId)[n], `answer to ${text}`);
  };
  world.accounts[ann.user.id] = { connected: true, progress: { state: 'idle' } };
  await sleep(1200);
  for (const c of ['/accounts', '/sync', '/history', '/backup', '/backupnow', '/disk', '/server', '/restartbridge', '/today', '/mute', '/help', '/mystatus', '/connect']) {
    const a = await mine(owner, agent.chat_id, c);
    assert.ok(a.text.length > 3, c);
    console.log(`\n----- ${c} -----\n${a.text}${a.markup ? '\n' + buttons(a).map((b) => `[ ${b.text} ]`).join(' ') : ''}`);
  }
  const q1 = await mine(owner, agent.chat_id, '/restartbridge');
  const n0 = restarts();
  await sleep(600);
  assert.equal(restarts(), n0, 'a command only asks');
  await owner.call('POST', '/api/bots/callback', { message_id: q1.id, data: buttons(q1)[0].callback_data });
  await owner.call('POST', '/api/bots/callback', { message_id: q1.id, data: buttons(q1)[0].callback_data });
  await until(() => restarts() === n0 + 1, 'confirmed command');
  await sleep(500);
  assert.equal(restarts(), n0 + 1);
  const q2 = await mine(owner, agent.chat_id, `/history ${ann.user.id}`);
  const filled = () => world.calls.filter((c) => c.startsWith('/backfill')).length;
  const n1 = filled();
  await owner.call('POST', '/api/bots/callback', { message_id: q2.id, data: buttons(q2).at(-1).callback_data });
  await sleep(500);
  assert.equal(filled(), n1, 'declined');

  // an ordinary person: own commands only, another menu
  const watchmanId = (() => { const d3 = db(); try { return d3.prepare("select id from users where phone='system:watchman'").get().id; } finally { d3.close(); } })();
  const dir = await ann.call('POST', '/api/chats/direct', { user_id: watchmanId });
  assert.ok(dir.status < 300, JSON.stringify(dir.data));
  const annChat = dir.data.chat.id;
  assert.match((await mine(ann, annChat, '/restartbridge')).text, /только для главного администратора/);
  assert.match((await mine(ann, annChat, '/mystatus')).text, /Ваш Телеграм/);
  assert.doesNotMatch((await mine(ann, annChat, '/help')).text, /restartbridge/);
  const menus = [await owner.call('GET', `/api/chats/${agent.chat_id}`), await ann.call('GET', `/api/chats/${annChat}`)].map((r) => (r.data.chat.peer.commands || []).map((c) => c.command));
  assert.ok(menus[0].includes('restartbridge') && !menus[1].includes('restartbridge') && menus[1].includes('mystatus'), JSON.stringify(menus));

  // 10. commands in Telegram
  const ask = async (from, text) => { const k = tgs.sent.length; tgs.push({ message: { chat: { id: from, type: 'private' }, from: { id: from }, text } }); return until(() => tgs.sent.slice(k).find((x) => x.chat_id === String(from)), `tg ${text}`); };
  assert.match((await ask(888, '/accounts')).text, /только для главного администратора/);
  assert.match((await ask(888, '/mystatus')).text, /Ваш Телеграм/);
  assert.match((await ask(999, '/mystatus')).text, /Сначала войдите/);
  assert.match((await ask(777, '/disk')).text, /Файлы/);
  const q3 = await ask(777, '/restartbridge');
  const n2 = restarts();
  const press = (from, data) => tgs.push({ callback_query: { id: `x${Math.random()}`, from: { id: from }, message: { message_id: q3.message_id, chat: { id: from, type: 'private' } }, data } });
  press(888, q3.reply_markup.inline_keyboard[0][0].callback_data);
  await sleep(700);
  assert.equal(restarts(), n2, 'not for a stranger');
  press(777, q3.reply_markup.inline_keyboard[0][0].callback_data);
  await until(() => restarts() === n2 + 1, 'confirmed in telegram');

  // 11. what the agent cannot repair has buttons too: remind the person, check again
  const d4 = db();
  const bobId = Number(d4.prepare("insert into users (phone,name,last_seen,created_at) values ('+998901110077','Bob',0,0)").run().lastInsertRowid);
  const cid = Number(d4.prepare("insert into chats (type,title,last_message_at,created_at) values ('group','x',0,0)").run().lastInsertRowid);
  d4.prepare("insert into tg_chats (user_id,tg_chat,title,chat_id) values (?,?,?,?)").run(bobId, '5', 'x', cid);
  d4.close();
  const lost = await until(() => agentMessages().find((x) => x.text.includes('подключить заново') && x.text.includes('Bob') && x.markup), 'lost link');
  console.log('\n----- отключённый аккаунт -----\n' + lost.text + '\n' + buttons(lost).map((b) => `[ ${b.text} ]`).join('\n'));
  await owner.call('POST', '/api/bots/callback', { message_id: lost.id, data: buttons(lost)[0].callback_data });
  await until(() => { const d5 = db(); try { return d5.prepare("select 1 from messages m join members mb on mb.chat_id=m.chat_id where mb.user_id=? and m.text like 'Ваш Телеграм отключён%'").get(bobId); } finally { d5.close(); } }, 'reminder to the person');
  // 12. whoever comes off is told by itself: through the bot where it may write, otherwise the administrator gets the link
  const told = (uid) => { const d6 = db(); try { return d6.prepare("select count(*) n from messages m join members mb on mb.chat_id=m.chat_id join users s on s.id=m.sender_id where mb.user_id=? and s.phone='system:suhbat' and m.text like 'Ваш Телеграм отключён%'").get(uid).n; } finally { d6.close(); } };
  assert.ok(lost.text.includes('?start=connect'), lost.text);
  const d7 = db();
  const catId = Number(d7.prepare("insert into users (phone,name,telegram_id,last_seen,created_at) values ('+998901110078','Cat','555',0,0)").run().lastInsertRowid);
  d7.prepare("insert into tg_bridge (user_id, tg_name, tg_username, created_at) values (?,?,?,?)").run(catId, 'Cat', 'cat', 0);
  d7.close();
  world.gone = [catId];   // the session of this linked account was ended from the phone
  const direct = await until(() => tgs.sent.find((x) => x.chat_id === '555'), 'the bot writes to the person', 20000);
  assert.match(direct.text, /Ваш Телеграм отключён[\s\S]*Telegramingiz/);
  await sleep(1500);
  assert.equal(tgs.sent.filter((x) => x.chat_id === '555').length, 1, 'once, not at every check');
  assert.equal(told(catId), 1);
  const about = await until(() => agentMessages().find((x) => x.text.includes('Cat') && x.text.includes('отправлено ботом')), 'the administrator sees where it went');
  console.log('\n----- администратору -----\n' + about.text);
  const opened = await ask(999, '/start connect');
  assert.match(opened.text, /Подключите заново/);
  console.log('\n----- по ссылке в боте -----\n' + opened.text);

  world.down = true;   // the bridge stops answering: nothing the agent may repair, but it can look again
  const stale = await until(() => agentMessages().find((x) => x.text.includes('Мост с Телеграмом не отвечает') && x.markup), 'a recheck button', 25000);
  await owner.call('POST', '/api/bots/callback', { message_id: stale.id, data: buttons(stale).find((b) => b.callback_data.endsWith(':recheck')).callback_data });
  const again = await until(() => agentMessages().find((x) => x.id === stale.id && x.text.includes('Проверено')), 'rechecked', 20000);
  assert.ok(again.markup, 'the buttons stay after checking again');
  console.log('\n----- проверить заново -----\n' + again.text + '\n' + buttons(again).map((b) => `[ ${b.text} ]`).join('\n'));
});
