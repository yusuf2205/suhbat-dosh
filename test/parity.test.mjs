// Slow mode, unread mentions and reactions, emoji status, writing in the name of the chat.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21990;
const BASE = `http://127.0.0.1:${PORT}`;
let server;
before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'dev', LOG_LEVEL: 'error', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-par-')), OTP_REQUESTS_PER_IP: '500' };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('no start');
});
after(() => server?.kill());

async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
}
async function login(phone, name) {
  const a = await call('', 'POST', '/api/auth/request', { phone });
  return call('', 'POST', '/api/auth/verify', { phone, code: a.data.dev_code, name });
}
const say = (who, chatId, text, extra = {}) => call(who.cookie, 'POST', `/api/chats/${chatId}/messages`, { text, client_id: crypto.randomUUID(), ...extra });
const chatOf = async (who, id) => (await call(who.cookie, 'GET', '/api/chats')).data.chats.find((c) => c.id === id);

test('slow mode: a member waits, an admin does not, a retry of the same message passes', async () => {
  const boss = await login('+998902220001', 'Старший');
  const guest = await login('+998902220002', 'Гость');
  const g = (await call(boss.cookie, 'POST', '/api/chats', { type: 'group', title: 'Тихий', member_ids: [guest.data.user.id] })).data.chat;
  assert.equal((await call(guest.cookie, 'POST', `/api/chats/${g.id}/slow`, { seconds: 30 })).status, 403, 'a member cannot set it');
  assert.equal((await call(boss.cookie, 'POST', `/api/chats/${g.id}/slow`, { seconds: 7 })).status, 400, 'only the offered values');
  assert.equal((await call(boss.cookie, 'POST', `/api/chats/${g.id}/slow`, { seconds: 30 })).status, 200);
  assert.equal((await chatOf(guest, g.id)).slow, 30);
  const cid = crypto.randomUUID();
  const first = await say(guest, g.id, 'раз', { client_id: cid });
  assert.equal(first.status, 201);
  const second = await say(guest, g.id, 'два');
  assert.equal(second.status, 429);
  assert.equal(second.data.error, 'slow_mode');
  const retry = await say(guest, g.id, 'раз', { client_id: cid });
  assert.equal(retry.status, 200, 'the same message again is not a new one');
  assert.equal((await say(boss, g.id, 'один')).status, 201);
  assert.equal((await say(boss, g.id, 'два')).status, 201, 'an admin is free');
  await call(boss.cookie, 'POST', `/api/chats/${g.id}/slow`, { seconds: 0 });
  assert.equal((await say(guest, g.id, 'теперь можно')).status, 201);
});

test('unread mentions and reactions are counted, and reading clears the reactions', async () => {
  const a = await login('+998902220011', 'Анвар');
  const b = await login('+998902220012', 'Бахтиёр');
  await call(a.cookie, 'PATCH', '/api/me', { username: 'anvar_t' });
  const g = (await call(b.cookie, 'POST', '/api/chats', { type: 'group', title: 'Команда', member_ids: [a.data.user.id] })).data.chat;
  await say(b, g.id, 'всем привет');
  let c = await chatOf(a, g.id);
  assert.equal(c.unread, 1);
  assert.equal(c.mentions, undefined);
  await say(b, g.id, 'Анвар, это тебе @anvar_t');
  c = await chatOf(a, g.id);
  assert.equal(c.unread, 2);
  assert.equal(c.mentions, 1);
  // an answer to my message counts too
  const mine = (await say(a, g.id, 'вопрос')).data.message;
  await say(b, g.id, 'ответ', { reply_to: mine.id });
  c = await chatOf(a, g.id);
  assert.equal(c.mentions, 1);
  // reactions on my message
  assert.equal((await call(b.cookie, 'POST', `/api/messages/${mine.id}/reactions`, { emoji: '❤️' })).status, 200);
  c = await chatOf(a, g.id);
  assert.equal(c.reactions_unread, 1);
  const last = (await call(a.cookie, 'GET', `/api/chats/${g.id}/messages?limit=1`)).data.messages.at(-1);
  await call(a.cookie, 'POST', `/api/chats/${g.id}/read`, { message_id: last.id });
  c = await chatOf(a, g.id);
  assert.equal(c.unread, 0);
  assert.equal(c.mentions, undefined);
  assert.equal(c.reactions_unread, undefined);
});

test('emoji status shows to others; only a picture is accepted', async () => {
  const a = await login('+998902220021', 'Эмин');
  const b = await login('+998902220022', 'Фарид');
  assert.equal((await call(a.cookie, 'PATCH', '/api/me', { emoji_status: 'hello' })).status, 400);
  assert.equal((await call(a.cookie, 'PATCH', '/api/me', { emoji_status: '\u{1F3E0}' })).status, 200);
  const chat = (await call(b.cookie, 'POST', '/api/chats/direct', { user_id: a.data.user.id })).data.chat;
  assert.equal((await chatOf(b, chat.id)).peer.emoji_status, '\u{1F3E0}');
  await call(a.cookie, 'PATCH', '/api/me', { emoji_status: '' });
  assert.equal((await chatOf(b, chat.id)).peer.emoji_status, undefined);
});

test('an admin may write in the name of the chat; a member cannot', async () => {
  const boss = await login('+998902220031', 'Директор');
  const guest = await login('+998902220032', 'Сотрудник');
  const g = (await call(boss.cookie, 'POST', '/api/chats', { type: 'group', title: 'Фирма', member_ids: [guest.data.user.id] })).data.chat;
  const official = (await say(boss, g.id, 'Приказ №1', { as_chat: true })).data.message;
  assert.equal(official.as_chat, true);
  const sneaky = (await say(guest, g.id, 'я тоже', { as_chat: true })).data.message;
  assert.equal(sneaky.as_chat, undefined);
  assert.equal((await say(boss, g.id, 'обычное')).data.message.as_chat, undefined);
});

test('Saved messages: the #tags of my notes are listed with counts, only mine', async () => {
  const a = await login('+998902220041', 'Ильяс');
  const b = await login('+998902220042', 'Жасур');
  const mine = (await call(a.cookie, 'POST', '/api/chats/saved')).data.chat;
  await say(a, mine.id, 'купить хлеб #дом');
  await say(a, mine.id, 'позвонить #работа #дом');
  await say(a, mine.id, 'ссылка https://x.y/a#frag');
  const other = (await call(b.cookie, 'POST', '/api/chats/saved')).data.chat;
  await say(b, other.id, 'чужое #секрет');
  const r = (await call(a.cookie, 'GET', '/api/saved/tags')).data;
  assert.deepEqual(r.tags, [{ tag: '#дом', n: 2 }, { tag: '#работа', n: 1 }]);
});

test('a folder travels by a link: chats the owner runs are joined, private ones and direct chats are not', async () => {
  const boss = await login('+998902220051', 'Хозяин');
  const guest = await login('+998902220052', 'Новичок');
  const mine = (await call(boss.cookie, 'POST', '/api/chats', { type: 'group', title: 'Моя группа', member_ids: [] })).data.chat;
  const other = await login('+998902220053', 'Другой');
  const theirs = (await call(other.cookie, 'POST', '/api/chats', { type: 'group', title: 'Чужая группа', member_ids: [boss.data.user.id] })).data.chat;
  const direct = (await call(boss.cookie, 'POST', '/api/chats/direct', { user_id: other.data.user.id })).data.chat;
  const folders = (await call(boss.cookie, 'POST', '/api/folders', { name: 'Работа', emoji: '\u{1F4BC}', chat_ids: [mine.id, theirs.id, direct.id] })).data.folders;
  const fid = folders[0].id;
  assert.equal((await call(guest.cookie, 'POST', `/api/folders/${fid}/share`)).status, 404, 'not somebody else\'s folder');
  const link = (await call(boss.cookie, 'POST', `/api/folders/${fid}/share`)).data;
  assert.equal(link.chats, 1, 'only the chat the owner runs');
  const peek = (await call(guest.cookie, 'GET', `/api/folder-invite/${link.code}`)).data;
  assert.deepEqual(peek.chats.map((c) => c.id), [mine.id]);
  const j = await call(guest.cookie, 'POST', `/api/folder-invite/${link.code}/join`, {});
  assert.equal(j.status, 201);
  assert.equal(j.data.joined, 1);
  assert.equal(j.data.folders[0].name, 'Работа');
  assert.deepEqual(j.data.folders[0].chat_ids, [mine.id]);
  assert.ok((await call(guest.cookie, 'GET', '/api/chats')).data.chats.some((c) => c.id === mine.id));
  assert.ok((await call(guest.cookie, 'GET', `/api/chats/${theirs.id}`)).status >= 400, 'the other group stays closed');
  await call(boss.cookie, 'DELETE', `/api/folders/${fid}/share`);
  assert.equal((await call(guest.cookie, 'GET', `/api/folder-invite/${link.code}`)).status, 404);
});
