import { createHash, createHmac } from 'node:crypto';
import { TwitterApi } from 'twitter-api-v2';
import { createSignedState, verifySignedState } from '../utils/oauthState';
import { sanitizeOAuthReturnUrl } from '../utils/oauthRedirect';
import { supabaseFallbackService } from './supabaseFallbackService';

export type TwitterAccount = {
  accessToken: string;
  accessSecret?: string;
  appKey?: string;
  appSecret?: string;
  consumerKey?: string;
  consumerSecret?: string;
  oauthVersion?: '2.0';
  ownerId?: string;
  refreshToken?: string;
  accessTokenExpiresAt?: number;
  userId?: string | null;
  username?: string | null;
};

export const twitterOAuthScopes = ['users.read', 'tweet.read', 'tweet.write', 'media.write', 'offline.access'] as const;

export function twitterOAuthConfig() {
  const clientId = process.env.TWITTER_CLIENT_ID?.trim() || process.env.X_CLIENT_ID?.trim();
  const clientSecret = process.env.TWITTER_CLIENT_SECRET?.trim() || process.env.X_CLIENT_SECRET?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

const stateKey = (secret: string, redirectUri: string) => `dotti-x-oauth-state:${secret}:${redirectUri}`;
export const twitterCodeVerifier = (state: string, secret: string) =>
  createHmac('sha256', secret).update(`dotti-x-pkce:${state}`).digest('base64url');

export function createTwitterOAuthUrl(
  client: NonNullable<ReturnType<typeof twitterOAuthConfig>>,
  userId: string,
  redirectUri: string,
  orgId?: string | null,
  returnUrl?: unknown,
) {
  const secret = stateKey(client.clientSecret, redirectUri);
  const account = { platform: 'twitter', orgId: orgId && orgId.length <= 100 ? orgId : undefined };
  const preferredState = createSignedState(userId, { ...account, returnUrl: sanitizeOAuthReturnUrl(returnUrl) }, secret);
  const state = preferredState.length <= 500 ? preferredState : createSignedState(userId, account, secret);
  const challenge = createHash('sha256').update(twitterCodeVerifier(state, client.clientSecret)).digest('base64url');
  const url = new URL('https://x.com/i/oauth2/authorize');
  url.search = new URLSearchParams({
    response_type: 'code', client_id: client.clientId, redirect_uri: redirectUri,
    scope: twitterOAuthScopes.join(' '), state, code_challenge: challenge, code_challenge_method: 'S256',
  }).toString();
  return url.toString();
}

export function verifyTwitterOAuthState(state: string, secret: string, redirectUri: string) {
  const verified = verifySignedState(state, stateKey(secret, redirectUri));
  return verified?.platform === 'twitter' ? verified : null;
}

export const hasTwitterCredentials = (account?: TwitterAccount | null) => Boolean(
  account?.accessToken && (account.oauthVersion === '2.0' ? account.ownerId && account.refreshToken : account.accessSecret),
);

const refreshing = new Map<string, Promise<string>>();
const tokenUsable = (account: TwitterAccount) => (account.accessTokenExpiresAt ?? 0) > Date.now() + 60_000;

async function refreshTwitterToken(ownerId: string) {
  const read = async () => (await supabaseFallbackService.getSocialAccounts(ownerId))?.socialAccounts?.twitter as TwitterAccount | undefined;
  const current = await read();
  const config = twitterOAuthConfig();
  if (!config || !current?.refreshToken || current.oauthVersion !== '2.0') throw new Error('Reconnect X in Social Integrations.');
  if (tokenUsable(current)) return current.accessToken;
  try {
    const renewed = await new TwitterApi(config).refreshOAuth2Token(current.refreshToken);
    const updated = {
      ...current,
      accessToken: renewed.accessToken,
      refreshToken: renewed.refreshToken ?? current.refreshToken,
      accessTokenExpiresAt: Date.now() + renewed.expiresIn * 1000,
    };
    if (await supabaseFallbackService.upsertSocialAccount(ownerId, 'twitter', updated, undefined, current.accessToken)) {
      return renewed.accessToken;
    }
  } catch {
    // Another request may have refreshed the same connection in a different process.
  }
  const latest = await read();
  if (latest?.oauthVersion === '2.0' && tokenUsable(latest)) return latest.accessToken;
  throw new Error('Dotti could not renew the X connection. Reconnect X in Social Integrations.');
}

export async function twitterUserToken(account: TwitterAccount) {
  if (tokenUsable(account)) return account.accessToken;
  const ownerId = account.ownerId;
  if (!ownerId) throw new Error('Reconnect X in Social Integrations.');
  let pending = refreshing.get(ownerId);
  if (!pending) {
    pending = refreshTwitterToken(ownerId).finally(() => refreshing.delete(ownerId));
    refreshing.set(ownerId, pending);
  }
  return pending;
}
