import test from 'node:test';
import assert from 'node:assert/strict';
import { threadsScopesForUser } from '../utils/threadsScopes';
import { DOTT_ENERGY_OWNER_ID } from '../services/dottEnergyReplyScope';

test('requests reply access for configured review users only', () => {
  const base = ['threads_basic', 'threads_content_publish'];
  assert.deepEqual(threadsScopesForUser(base, 'reviewer', 'other, reviewer'), [...base, 'threads_read_replies', 'threads_manage_replies', 'threads_manage_insights']);
  assert.deepEqual(threadsScopesForUser(base, 'other-user', 'reviewer'), base);
  assert.deepEqual(threadsScopesForUser([...base, 'threads_read_replies'], 'reviewer', 'reviewer'), [...base, 'threads_read_replies', 'threads_manage_replies', 'threads_manage_insights']);
});

test('Dott Energy additionally requests read and manage replies without requiring review insights', () => {
  const base = ['threads_basic', 'threads_content_publish'];
  assert.deepEqual(threadsScopesForUser(base, DOTT_ENERGY_OWNER_ID, ''), [...base, 'threads_read_replies', 'threads_manage_replies']);
});
