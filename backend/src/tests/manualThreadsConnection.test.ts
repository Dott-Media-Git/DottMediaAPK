import assert from 'node:assert/strict';
import { test } from 'node:test';
import axios from 'axios';
import { DOTT_ENERGY_OWNER_ID } from '../services/dottEnergyReplyScope';
import { verifyManualThreadsConnection } from '../services/manualThreadsConnection';

const requiredScopes = ['threads_basic', 'threads_content_publish', 'threads_read_replies', 'threads_manage_replies'];
const fixture = { userId: DOTT_ENERGY_OWNER_ID, appId: '123', appSecret: 'fixture-secret',
  accessToken: 'test-token', accountId: '456', graphBaseUrl: 'https://graph.threads.com', graphVersion: 'v1.0', requiredScopes };

test('a same-app, long-lived Threads token keeps its verified handle and skips re-exchange', async t => {
  const now = Math.floor(Date.now() / 1000);
  const get = t.mock.method(axios, 'get', async (url: string) => {
    if (url.endsWith('/debug_token')) return { data: { data: { user_id: '456', type: 'USER', is_valid: true,
      issued_at: now - 60, expires_at: now + 86_400, scopes: requiredScopes } } };
    assert.ok(url.endsWith('/me'));
    return { data: { id: '456', username: 'dottenergy100' } };
  });
  assert.deepEqual(await verifyManualThreadsConnection(fixture),
    { accessToken: 'test-token', accountId: '456', username: 'dottenergy100' });
  assert.equal(get.mock.callCount(), 2);
});

test('a short-lived token is exchanged and its final profile must match the requested account', async t => {
  const now = Math.floor(Date.now() / 1000);
  const get = t.mock.method(axios, 'get', async (url: string) => {
    if (url.endsWith('/debug_token')) return { data: { data: { user_id: '456', type: 'USER', is_valid: true,
      issued_at: now - 60, expires_at: now + 3540, scopes: requiredScopes } } };
    if (url.endsWith('/access_token')) return { data: { access_token: 'long-lived-test-token' } };
    return { data: { id: '456', username: 'other_shop' } };
  });
  await assert.rejects(verifyManualThreadsConnection(fixture), /different Threads profile/);
  assert.equal(get.mock.callCount(), 3);
});

test('Dott Energy requires both reply permissions before saving a manual connection', async t => {
  const now = Math.floor(Date.now() / 1000);
  const get = t.mock.method(axios, 'get', async () => ({ data: { data: { type: 'USER', is_valid: true,
    issued_at: now - 60, expires_at: now + 86_400, scopes: requiredScopes.slice(0, 3) } } }));
  await assert.rejects(verifyManualThreadsConnection(fixture), /missing threads_manage_replies/);
  assert.equal(get.mock.callCount(), 1);
});
