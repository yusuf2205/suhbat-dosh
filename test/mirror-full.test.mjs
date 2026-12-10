import test from 'node:test';
import assert from 'node:assert/strict';
import { mirrorShouldSkip } from '../server/src/ops.js';

test('a full mirror disk is not retried within a day', () => {
  const t = 1_000_000_000;
  assert.equal(mirrorShouldSkip({ at: t, error: 'ENOSPC: no space left' }, t + 3600_000), true);
  assert.equal(mirrorShouldSkip({ at: t, error: 'ENOSPC: no space left' }, t + 25 * 3600_000), false);
  assert.equal(mirrorShouldSkip({ at: t, error: 'внешний диск не подключён' }, t + 3600_000), false);
  assert.equal(mirrorShouldSkip(null, t), false);
});
