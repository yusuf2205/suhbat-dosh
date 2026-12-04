// Work features: "Жду ответа", "Ознакомлен", approvals in turn.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 21420; // its own range of ten ports: test files run side by side
const BASE = `http://127.0.0.1:${PORT}`;
let server;
before(async () => {
  const env = {
    ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'log', LOG_LEVEL: 'error',
    DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-wk-')), REGISTRATION_OPEN: '1',
  };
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
  const r = await fetch(BASE + url, {
    method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
async function signup(username) {
  const r = await fetch(`${BASE}/api/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: username, username, password: 'longenough1' }) });
  return { cookie: (r.headers.get('set-cookie') || '').split(';')[0], user: (await r.json()).user };
}
const send = (who, chatId, text, extra = {}) => call(who.cookie, 'POST', `/api/chats/${chatId}/messages`, { text, ...extra }).then((r) => r.data.message);

test('"Жду ответа": a reminder is planned, an answer closes the mark and drops the reminder', async () => {
  const a = await signup('ali_wk');
  const b = await signup('bek_wk');
  const dm = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.user.id })).data.chat;
  const theirs = await send(b, dm.id, 'Привет');
  const mine = await send(a, dm.id, 'Пришли смету до пятницы');
  const due = Date.now() + 3 * 86400_000;

  assert.equal((await call(a.cookie, 'POST', `/api/messages/${theirs.id}/await`, { due_at: due })).status, 403, 'only on my own message');
  assert.equal((await call(a.cookie, 'POST', `/api/messages/${mine.id}/await`, { due_at: Date.now() - 86400_000 })).status, 400);
  const made = await call(a.cookie, 'POST', `/api/messages/${mine.id}/await`, { due_at: due });
  assert.equal(made.status, 201);
  assert.equal(made.data.await.due_at, due);
  const planned = (await call(a.cookie, 'GET', '/api/scheduled')).data.scheduled;
  assert.equal(planned.length, 1, 'a reminder at the due time');
  assert.match(planned[0].text, /нет ответа/);

  let day = (await call(a.cookie, 'GET', '/api/today')).data;
  assert.equal(day.awaiting.length, 1);
  assert.equal(day.awaiting[0].message_id, mine.id);

  assert.equal((await call(a.cookie, 'GET', '/api/awaits')).data.awaits[0].answered_at, null, 'their earlier message is no answer');
  await send(b, dm.id, 'Завтра пришлю');
  const list = (await call(a.cookie, 'GET', '/api/awaits')).data.awaits;
  assert.ok(list[0].answered_at, 'a later message from the other person is an answer');
  assert.equal((await call(a.cookie, 'GET', '/api/scheduled')).data.scheduled.length, 0, 'the reminder is dropped');
  day = (await call(a.cookie, 'GET', '/api/today')).data;
  assert.equal(day.awaiting.length, 0);

  // set again: only answers from now on count
  await call(a.cookie, 'POST', `/api/messages/${mine.id}/await`, { due_at: due });
  assert.equal((await call(a.cookie, 'GET', '/api/awaits')).data.awaits[0].answered_at, null);
  await send(b, dm.id, 'Сейчас пришлю');
  assert.ok((await call(a.cookie, 'GET', '/api/awaits')).data.awaits[0].answered_at);

  // removed
  await call(a.cookie, 'POST', `/api/messages/${mine.id}/await`, { due_at: due });
  await call(a.cookie, 'DELETE', `/api/messages/${mine.id}/await`);
  assert.equal((await call(a.cookie, 'GET', '/api/awaits')).data.awaits.length, 0);
  assert.equal((await call(a.cookie, 'GET', '/api/scheduled')).data.scheduled.length, 0);
});

test('"Жду ответа" in a group: only a reply to the message is an answer', async () => {
  const a = await signup('ali2_wk');
  const b = await signup('bek2_wk');
  const g = (await call(a.cookie, 'POST', '/api/chats', { type: 'group', title: 'Бригада', member_ids: [b.user.id] })).data.chat;
  const ask = await send(a, g.id, 'Кто завтра на объекте?');
  await call(a.cookie, 'POST', `/api/messages/${ask.id}/await`, { due_at: Date.now() + 86400_000 });
  await send(b, g.id, 'Про другое');
  assert.equal((await call(a.cookie, 'GET', '/api/awaits')).data.awaits[0].answered_at, null);
  await send(b, g.id, 'Я буду', { reply_to: ask.id });
  assert.ok((await call(a.cookie, 'GET', '/api/awaits')).data.awaits[0].answered_at);
});

test('"Ознакомлен": the author asks, readers confirm, the author sees who has not and reminds them', async () => {
  const a = await signup('rus_wk');
  const b = await signup('sher_wk');
  const c = await signup('gul_wk');
  const g = (await call(a.cookie, 'POST', '/api/chats', { type: 'group', title: 'Юнусабад', member_ids: [b.user.id, c.user.id] })).data.chat;
  const post = await send(a, g.id, 'С понедельника работы начинаются в 8:00');
  assert.equal((await call(b.cookie, 'POST', `/api/messages/${post.id}/ack-request`, {})).status, 403, 'not the author, not an admin');
  assert.equal((await call(b.cookie, 'POST', `/api/messages/${post.id}/ack`, {})).status, 400, 'nothing was asked yet');
  const on = await call(a.cookie, 'POST', `/api/messages/${post.id}/ack-request`, {});
  assert.deepEqual(on.data.message.ack, { by: [], total: 2 });

  assert.equal((await call(b.cookie, 'GET', '/api/today')).data.acks.length, 1);
  const ok = await call(b.cookie, 'POST', `/api/messages/${post.id}/ack`, {});
  assert.deepEqual(ok.data.message.ack, { by: [b.user.id], total: 2 });
  assert.equal((await call(b.cookie, 'GET', '/api/today')).data.acks.length, 0);
  assert.equal((await call(a.cookie, 'POST', `/api/messages/${post.id}/ack`, {})).status, 400, 'the author does not confirm their own');

  assert.equal((await call(b.cookie, 'GET', `/api/messages/${post.id}/acks`)).status, 403);
  const who = (await call(a.cookie, 'GET', `/api/messages/${post.id}/acks`)).data;
  assert.deepEqual(who.acked.map((x) => x.user_id), [b.user.id]);
  assert.deepEqual(who.pending.map((x) => x.user_id), [c.user.id]);

  const nudge = await call(a.cookie, 'POST', `/api/messages/${post.id}/ack-nudge`, {});
  assert.equal(nudge.data.sent, 1);
  assert.equal((await call(a.cookie, 'POST', `/api/messages/${post.id}/ack-nudge`, {})).status, 429, 'not twice in a row');

  const off = await call(a.cookie, 'POST', `/api/messages/${post.id}/ack-request`, { on: false });
  assert.equal(off.data.message.ack, undefined);
});

test('approvals: in turn, only the person whose turn it is; a refusal carries its reason', async () => {
  const d = await signup('dil_wk');
  const r = await signup('rust_wk');
  const k = await signup('kam_wk');
  const g = (await call(d.cookie, 'POST', '/api/chats', { type: 'group', title: 'Закупки', member_ids: [r.user.id, k.user.id] })).data.chat;
  assert.equal((await call(d.cookie, 'POST', `/api/chats/${g.id}/approvals`, { title: 'x', approvers: [999999] })).status, 400, 'not a member');
  assert.equal((await call(d.cookie, 'POST', `/api/chats/${g.id}/approvals`, { title: 'x', approvers: [] })).status, 400);

  const made = await call(d.cookie, 'POST', `/api/chats/${g.id}/approvals`, { title: 'Перфораторы, 2 шт.', amount: '4 500 000 сум', approvers: [r.user.id, k.user.id] });
  assert.equal(made.status, 201);
  const ap = made.data.message.approval;
  assert.equal(made.data.message.kind, 'approval');
  assert.equal(ap.status, 'pending');
  assert.equal(ap.current, r.user.id);

  assert.equal((await call(r.cookie, 'GET', '/api/today')).data.approve.length, 1);
  assert.equal((await call(k.cookie, 'GET', '/api/today')).data.approve.length, 0, 'not her turn yet');
  assert.equal((await call(k.cookie, 'POST', `/api/approvals/${ap.id}/decide`, { decision: 'approved' })).status, 403);

  const first = await call(r.cookie, 'POST', `/api/approvals/${ap.id}/decide`, { decision: 'approved' });
  assert.equal(first.data.message.approval.current, k.user.id);
  assert.equal((await call(k.cookie, 'GET', '/api/approvals')).data.mine.length, 1);
  assert.equal((await call(d.cookie, 'GET', '/api/approvals')).data.sent.length, 1);

  const last = await call(k.cookie, 'POST', `/api/approvals/${ap.id}/decide`, { decision: 'approved' });
  assert.equal(last.data.message.approval.status, 'approved');
  assert.equal((await call(k.cookie, 'POST', `/api/approvals/${ap.id}/decide`, { decision: 'rejected' })).status, 409);

  const two = (await call(d.cookie, 'POST', `/api/chats/${g.id}/approvals`, { title: 'Леса', approvers: [r.user.id] })).data.message.approval;
  const no = await call(r.cookie, 'POST', `/api/approvals/${two.id}/decide`, { decision: 'rejected', reason: 'Нет в бюджете' });
  assert.equal(no.data.message.approval.status, 'rejected');
  assert.equal(no.data.message.approval.reason, 'Нет в бюджете');
  assert.equal((await call(d.cookie, 'GET', '/api/approvals')).data.sent.length, 0);
});
