// A freeze of the server is reported once, with the slow requests; a short stop is not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, noteRequest } from '../server/src/netwatch.js';

test('freeze is reported once in half an hour, with the guilty request', () => {
  const st = {}; const t = Date.now();
  noteRequest('GET /api/chats/:id/messages', 4200); noteRequest('GET /api/x', 100);
  assert.equal(evaluate(st, 300, 40, t), null);
  const m = evaluate(st, 4300, 200, t + 1000);
  assert.ok(m.includes('на 4.3 с')); assert.ok(m.includes('messages — 4.2 с')); assert.ok(!m.includes('/api/x'));
  assert.equal(evaluate(st, 5000, 200, t + 2000), null, 'not twice');
  assert.ok(evaluate(st, 5000, 200, t + 31 * 60_000), 'again after half an hour');
});
test('a minute of slowness is reported', () => {
  const st = {}; let m = null;
  for (let i = 0; i < 6; i++) m = evaluate(st, 900, 800, Date.now() + i);
  assert.match(m, /тормозит/);
});
