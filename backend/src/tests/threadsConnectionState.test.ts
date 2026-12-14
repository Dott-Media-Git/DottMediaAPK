import assert from 'node:assert/strict';
import { test } from 'node:test';
import { threadsConnectionStatus } from '../utils/threadsConnectionState';

test('a saved Threads disconnect overrides configured defaults and a reconnect restores status', () => {
  assert.equal(threadsConnectionStatus({}, true), true);
  assert.equal(threadsConnectionStatus({ threads: null }, true), false);
  assert.equal(threadsConnectionStatus({ threads: null }, false), false);
  assert.equal(threadsConnectionStatus({ threads: { accessToken: 'new-token', accountId: '123' } }, false), true);
});
