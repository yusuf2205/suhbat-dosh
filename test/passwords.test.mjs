import test from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword, weakReason } from '../server/src/passwords.js';

test('password hashing is async and verifies', async () => {
  const h = await hashPassword('correct horse 1');
  assert.ok(h.startsWith('scrypt$'));
  assert.equal(await verifyPassword('correct horse 1', h), true);
  assert.equal(await verifyPassword('wrong', h), false);
  assert.equal(await verifyPassword('anything', null), false); // unknown login: same work, never true
});

test('weak passwords are refused', () => {
  assert.equal(weakReason('12345678'), 'common');
  assert.equal(weakReason('aaaaaaaa'), 'repeated');
  assert.equal(weakReason('myname2024!', '@MyName'), 'personal');
  assert.equal(weakReason('good-pass-77', 'bob'), null);
});
