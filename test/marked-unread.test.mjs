// "Mark as unread": a dot on a chat with nothing new, until the chat is opened or marked as read; the other devices see it at once.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 22005;
const BASE = `http://127.0.0.1:${PORT}`;
let server;
before(async () => {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', NODE_ENV: 'development', OTP_MODE: 'log', LOG_LEVEL: 'error', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'suhbat-mu-')), REGISTRATION_OPEN: '1' };
  delete env.NODE_OPTIONS; delete env.NODE_TEST_CONTEXT;
  server = spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' });
  for (let i = 0; i < 300; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('no start');
});
after(() => server?.kill());
async function call(cookie, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})), cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
}
const signup = (username) => call('', 'POST', '/api/auth/register', { name: username, username, password: 'longenough1' });

test('a chat marked as unread keeps a dot until it is opened or marked as read', async () => {
  const a = await signup('alice_mu');
  const b = await signup('boris_mu');
  const chat = (await call(a.cookie, 'POST', '/api/chats/direct', { user_id: b.data.user.id })).data.chat;
  await call(b.cookie, 'POST', `/api/chats/${chat.id}/messages`, { text: 'привет' });
  await call(a.cookie, 'POST', `/api/chats/${chat.id}/read`, { message_id: 2147483647 });
  const mine = async () => (await call(a.cookie, 'GET', '/api/chats')).data.chats.find((c) => c.id === chat.id);
  assert.equal((await mine()).unread, 0);
  assert.equal((await mine()).marked_unread, undefined);

  await call(a.cookie, 'PATCH', `/api/chats/${chat.id}/me`, { marked_unread: true });
  assert.equal((await mine()).marked_unread, true, 'the dot is there');
  assert.equal((await mine()).unread, 0, 'and there is still nothing new');
  assert.equal((await call(b.cookie, 'GET', '/api/chats')).data.chats.find((c) => c.id === chat.id).marked_unread, undefined, 'only for the person who set it');

  // "mark as read" takes it off
  await call(a.cookie, 'POST', `/api/chats/${chat.id}/read`, { message_id: 2147483647 });
  assert.equal((await mine()).marked_unread, undefined);

  // opening the chat takes it off too
  await call(a.cookie, 'PATCH', `/api/chats/${chat.id}/me`, { marked_unread: true });
  assert.equal((await mine()).marked_unread, true);
  await call(a.cookie, 'GET', `/api/chats/${chat.id}/messages`);
  assert.equal((await mine()).marked_unread, undefined);
  // reading older pages does not
  await call(a.cookie, 'PATCH', `/api/chats/${chat.id}/me`, { marked_unread: true });
  await call(a.cookie, 'GET', `/api/chats/${chat.id}/messages?before=999999`);
  assert.equal((await mine()).marked_unread, true);
});
