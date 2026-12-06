import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import { TwitterApi, TwitterApiv2 } from 'twitter-api-v2';

process.env.ALLOW_MOCK_AUTH = 'true';
process.env.TWITTER_CLIENT_ID = 'test-x-client';
process.env.TWITTER_CLIENT_SECRET = 'test-x-client-secret';
const redirectUri = 'https://app.example.test/integrations/twitter/callback';
process.env.TWITTER_REDIRECT_URI = redirectUri;

const { createTwitterOAuthUrl, hasTwitterCredentials, twitterCodeVerifier, twitterOAuthScopes,
  twitterUserToken, verifyTwitterOAuthState } = await import('../services/twitterOAuthService');
const { supabaseFallbackService } = await import('../services/supabaseFallbackService');
const { default: router } = await import('../routes/twitterIntegrationRoutes');
import type { TwitterAccount } from '../services/twitterOAuthService';
const ownerId = 'x-test-owner';
const appCredentials = { clientId: 'test-x-client', clientSecret: 'test-x-client-secret' };
const createLink = () => new URL(createTwitterOAuthUrl(appCredentials, ownerId, redirectUri));

test('binds X authorization to the signed user, exact callback and S256 challenge', () => {
  const url = createLink();
  const state = url.searchParams.get('state')!;
  const verifier = twitterCodeVerifier(state, appCredentials.clientSecret);
  assert.equal(url.origin, 'https://x.com');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('code_challenge'), createHash('sha256').update(verifier).digest('base64url'));
  assert.equal(verifyTwitterOAuthState(state, appCredentials.clientSecret, redirectUri)?.userId, ownerId);
  assert.equal(verifyTwitterOAuthState(state, 'other-secret', redirectUri), null);
  assert.equal(verifyTwitterOAuthState(state, appCredentials.clientSecret, 'https://other.test/'), null);
  assert.ok(url.searchParams.get('scope')?.includes('offline.access'));
  assert.ok(!url.href.includes(appCredentials.clientSecret) && !url.href.includes(verifier));
});

test('accepts valid X grants, persists them under the signed user and rejects tampered state', async t => {
  const stored = t.mock.method(supabaseFallbackService, 'getSocialAccounts', async () => ({
    socialAccounts: { twitter: { accessToken: 'old', accessSecret: 'old-secret' } },
  }));
  const save = t.mock.method(supabaseFallbackService, 'upsertSocialAccount', async (uid, platform, record) => {
    assert.equal(uid, ownerId);
    assert.equal(platform, 'twitter');
    assert.equal(record?.username, 'test_carmarket');
    assert.ok(hasTwitterCredentials(record as TwitterAccount));
    return true;
  });
  const state = createLink().searchParams.get('state')!;
  const exchange = t.mock.method(TwitterApi.prototype, 'loginWithOAuth2', async options => {
    assert.equal(options.redirectUri, redirectUri);
    assert.equal(options.codeVerifier, twitterCodeVerifier(state, appCredentials.clientSecret));
    return { accessToken: 'test-user-token', refreshToken: 'test-refresh-token', expiresIn: 7200,
      scope: twitterOAuthScopes, client: { v2: { me: async () => ({ data: { id: '42', username: 'test_carmarket' } }) } } };
  });
  const server = express().use(router).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/integrations/twitter/callback?`;
  const call = (value: string) => fetch(base + new URLSearchParams({ code: 'test-code', state: value }), { redirect: 'manual' });
  const invalid = await call('tampered.state');
  assert.equal(invalid.status, 400);
  assert.equal(stored.mock.callCount(), 0);
  const success = await call(state);
  assert.equal(success.status, 303, await success.text());
  assert.equal(new URL(success.headers.get('location')!).searchParams.get('connected'), 'twitter');
  assert.equal(success.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(exchange.mock.callCount(), 1);
  assert.equal(save.mock.callCount(), 1);
});

test('renews an expiring X token once and saves the rotated refresh token before use', async t => {
  const account = { oauthVersion: '2.0' as const, ownerId, accessToken: 'old-access', refreshToken: 'old-refresh', accessTokenExpiresAt: 1 };
  t.mock.method(supabaseFallbackService, 'getSocialAccounts', async () => ({ socialAccounts: { twitter: account } }));
  const refresh = t.mock.method(TwitterApi.prototype, 'refreshOAuth2Token', async value => {
    assert.equal(value, account.refreshToken);
    return { accessToken: 'new-access', refreshToken: 'rotated-refresh', expiresIn: 7200 };
  });
  const write = t.mock.method(supabaseFallbackService, 'upsertSocialAccount', async (uid, platform, record, _email, priorAccess) => {
    assert.equal(uid, ownerId);
    assert.equal(platform, 'twitter');
    assert.equal(priorAccess, account.accessToken);
    assert.equal(record?.refreshToken, 'rotated-refresh');
    return true;
  });
  assert.deepEqual(await Promise.all([twitterUserToken(account), twitterUserToken(account)]), ['new-access', 'new-access']);
  assert.equal(refresh.mock.callCount(), 1);
  assert.equal(write.mock.callCount(), 1);
});

test('publishes OAuth 2.0 media through X API v2', async t => {
  const { publishToTwitter } = await import('../packages/services/socialPlatforms/twitterPublisher');
  const upload = t.mock.method(TwitterApiv2.prototype, 'uploadMedia', async (media, options) => {
    assert.equal(media.toString(), 'example-image');
    assert.equal(options.media_type, 'image/jpeg');
    assert.equal(options.media_category, 'tweet_image');
    return 'uploaded-image-id';
  });
  const tweet = t.mock.method(TwitterApiv2.prototype, 'tweet', async payload => {
    assert.deepEqual(payload, { text: 'test listing', media: { media_ids: ['uploaded-image-id'] } });
    return { data: { id: 'test-post-id' } };
  });
  assert.deepEqual(await publishToTwitter({
    caption: 'test listing', imageUrls: ['data:image/jpeg;base64,' + Buffer.from('example-image').toString('base64')],
    credentials: { twitter: { ownerId, oauthVersion: '2.0', accessToken: 'test-token', refreshToken: 'test-refresh',
      accessTokenExpiresAt: Date.now() + 7200_000 } },
  }), { remoteId: 'test-post-id' });
  assert.equal(upload.mock.callCount(), 1);
  assert.equal(tweet.mock.callCount(), 1);
});
