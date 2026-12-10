import test from 'node:test';
import assert from 'node:assert/strict';
import { assertQuota } from '../server/src/safety.js';

test('administrators are exempt from the quota', () => {
  assert.doesNotThrow(() => assertQuota({ id: 1, is_admin: 1, quota_bytes: 1 }, 10 ** 12));
});
