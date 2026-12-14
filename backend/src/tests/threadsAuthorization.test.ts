import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isThreadsAuthorizationUrl, THREADS_AUTHORIZE_URL } from '../utils/threadsAuthorization';

test('Threads authorizations use the current HTTPS endpoint and old official handoffs remain valid', () => {
  assert.equal(THREADS_AUTHORIZE_URL, 'https://www.threads.com/oauth/authorize');
  assert.equal(isThreadsAuthorizationUrl(new URL(THREADS_AUTHORIZE_URL)), true);
  assert.equal(isThreadsAuthorizationUrl(new URL('https://www.threads.net/oauth/authorize')), true);
  assert.equal(isThreadsAuthorizationUrl(new URL('http://www.threads.com/oauth/authorize')), false);
  assert.equal(isThreadsAuthorizationUrl(new URL('https://www.threads.com/')), false);
  assert.equal(isThreadsAuthorizationUrl(new URL('https://invalid.example/oauth/authorize')), false);
});
