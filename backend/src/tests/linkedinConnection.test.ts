import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import axios from 'axios';
import express from 'express';

process.env.ALLOW_MOCK_AUTH = 'true';
process.env.LINKEDIN_CLIENT_ID = 'test-client';
process.env.LINKEDIN_CLIENT_SECRET = 'test-secret';
process.env.LINKEDIN_SCOPES = 'openid profile w_member_social';
process.env.SUPABASE_URL = 'https://supabase.example.test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';

const { default: router } = await import('../routes/linkedinIntegrationRoutes');
const { createSignedState } = await import('../utils/oauthState');
const { firestore } = await import('../db/firestore');
const userId = 'linkedin-test-owner';
const linkedinToken = 'provider-access-token';
const quotaError = Object.assign(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.'), { code: 8 });

const scenarios = [
  { name: 'saves only LinkedIn when Firestore quota is exhausted, retrying a concurrent edit', status: 303, existing: false, expectedMetering: 1, conflict: true },
  { name: 'reconnects an existing Supabase account without charging another slot', status: 303, existing: true, expectedMetering: 0 },
  { name: 'retains a plan limit response and does not write credentials', status: 402, existing: false, expectedMetering: 1, planLimit: true },
  { name: 'reports a save failure without tokens or storage details', status: 503, existing: false, expectedMetering: 1, unavailable: true },
  { name: 'rejects unsigned state before accessing the provider or storage', status: 400, existing: false, expectedMetering: 0, invalidState: true },
];

for (const scenario of scenarios) {
  test(scenario.name, async t => {
    const accounts: Record<string, unknown> = { instagram: { accountId: 'existing-ig' } };
    if (scenario.existing) accounts.linkedin = { accessToken: 'old-token', urn: 'urn:li:person:test' };
    const row = { user_id: userId, accounts, email: 'owner@example.test', updated_at: '2026-12-01T00:00:00.000Z' };
    let metering = 0;
    let patchAttempts = 0;
    let committed = 0;
    const exchange = t.mock.method(axios, 'post', async () => ({
      data: { access_token: linkedinToken, expires_in: 60, scope: 'openid profile w_member_social' },
    }));
    t.mock.method(axios, 'get', async () => ({ data: { sub: 'test', name: 'LinkedIn Test' } }));
    t.mock.method(firestore, 'collection', () => ({ doc: () => ({
      get: async () => { throw quotaError; },
      set: async () => { throw quotaError; },
    }) }));
    t.mock.method(firestore, 'runTransaction', async () => {
      metering++;
      if (scenario.planLimit) throw Object.assign(new Error('Plan limit'), { status: 402 });
      throw quotaError;
    });
    const rest = t.mock.method(axios, 'request', async (config: { url: string; method: string; data: Partial<typeof row> }) => {
      const url = new URL(config.url);
      assert.equal(url.pathname, '/rest/v1/dott_social_accounts');
      assert.equal(url.searchParams.get('user_id'), `eq.${userId}`);
      if (config.method === 'GET') return { data: [structuredClone(row)] };
      assert.equal(config.method, 'PATCH');
      patchAttempts++;
      if (scenario.unavailable) throw new Error(`Private request payload ${linkedinToken}`);
      if (scenario.conflict && patchAttempts === 1) {
        row.accounts.facebook = { pageId: 'concurrent-page' };
        row.updated_at = '2026-12-02T00:00:00.000Z';
        return { data: [] };
      }
      assert.equal(url.searchParams.get('updated_at'), `eq.${row.updated_at}`);
      Object.assign(row, config.data);
      committed++;
      return { data: [{ user_id: userId }] };
    });

    const app = express();
    app.use(router);
    const server = app.listen(0, '127.0.0.1');
    t.after(() => server.close());
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const state = scenario.invalidState ? 'invalid.state' : createSignedState(userId, { platform: 'linkedin' });
    const params = new URLSearchParams({ code: 'test-code', state });
    const response = await fetch(`http://127.0.0.1:${address.port}/integrations/linkedin/callback?${params}`, { redirect: 'manual' });
    const body = await response.text();
    assert.equal(response.status, scenario.status, body);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.doesNotMatch(body, /provider-access-token|RESOURCE_EXHAUSTED|Private request payload/);
    assert.equal(metering, scenario.expectedMetering);
    assert.equal(exchange.mock.callCount(), scenario.invalidState ? 0 : 1);
    if (scenario.invalidState) assert.equal(rest.mock.callCount(), 0);
    assert.equal(committed, scenario.status === 303 ? 1 : 0);
    if (scenario.status === 303) {
      assert.equal(new URL(response.headers.get('location')!).searchParams.get('connected'), 'linkedin');
      const { supabaseFallbackService } = await import('../services/supabaseFallbackService');
      const saved = await supabaseFallbackService.getSocialAccounts(userId);
      assert.deepEqual(saved?.socialAccounts.instagram, { accountId: 'existing-ig' });
      assert.equal((saved?.socialAccounts.linkedin as { accessToken: string }).accessToken, linkedinToken);
      if (scenario.conflict) {
        assert.equal(patchAttempts, 2);
        assert.deepEqual(saved?.socialAccounts.facebook, { pageId: 'concurrent-page' });
      }
    }
  });
}
