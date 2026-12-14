import axios from 'axios';
import createHttpError from 'http-errors';
import { DOTT_ENERGY_HANDLE, DOTT_ENERGY_OWNER_ID } from './dottEnergyReplyScope.js';

type TokenDetails = {
  type?: string;
  is_valid?: boolean;
  issued_at?: number;
  expires_at?: number;
  user_id?: string;
  scopes?: string[];
};

export async function verifyManualThreadsConnection(input: {
  userId: string;
  accessToken: string;
  accountId?: string;
  appId: string;
  appSecret: string;
  graphBaseUrl: string;
  graphVersion: string;
  requiredScopes: string[];
}) {
  const { graphBaseUrl, graphVersion } = input;
  let token = input.accessToken.trim();
  let metadata: TokenDetails | undefined;
  let profile: { id?: string; username?: string };
  try {
    const inspection = await axios.get(`${graphBaseUrl}/${graphVersion}/debug_token`, {
      params: { input_token: token, access_token: `TH|${input.appId}|${input.appSecret}` }, timeout: 8000,
    });
    metadata = inspection.data?.data as TokenDetails | undefined;
    const now = Math.floor(Date.now() / 1000);
    const expires = Number(metadata?.expires_at);
    if (!metadata?.is_valid || metadata.type !== 'USER' || !(expires > now)) {
      throw createHttpError(400, 'Use a valid, unexpired Threads user token generated for the Dott-Media app.');
    }
    const missing = input.requiredScopes.filter(scope => !metadata?.scopes?.includes(scope));
    if (missing.length) throw createHttpError(400, `The Threads token is missing ${missing.join(', ')}.`);
    if (expires <= now + 3600 && (!metadata.issued_at || expires - metadata.issued_at <= 3660)) {
      const exchanged = await axios.get(`${graphBaseUrl}/access_token`, {
        params: { grant_type: 'th_exchange_token', client_secret: input.appSecret, access_token: token }, timeout: 8000,
      });
      const longLivedToken = exchanged.data?.access_token;
      if (typeof longLivedToken !== 'string' || !longLivedToken.trim()) {
        throw createHttpError(400, 'Meta did not return a long-lived Threads token. Generate a fresh token and try again.');
      }
      token = longLivedToken;
    }
    const result = await axios.get(`${graphBaseUrl}/${graphVersion}/me`, {
      params: { fields: 'id,username' }, headers: { Authorization: `Bearer ${token}` }, timeout: 8000,
    });
    profile = result.data ?? {};
  } catch (error) {
    if (!axios.isAxiosError(error)) throw error;
    const status = error.response?.status;
    if (status === 429) throw createHttpError(429, 'Meta is temporarily limiting Threads requests. Wait before trying again.');
    if (status && status < 500) throw createHttpError(400, 'Meta could not verify this Threads token. Generate a fresh user token for Dott-Media.');
    throw createHttpError(503, 'Threads token verification is temporarily unavailable. Try again later.');
  }
  const expectedId = input.accountId?.trim();
  const username = profile.username?.trim();
  if (!profile.id || !username || (expectedId && expectedId !== profile.id) ||
      (metadata?.user_id && String(metadata.user_id) !== profile.id) ||
      (input.userId === DOTT_ENERGY_OWNER_ID && username.toLowerCase() !== DOTT_ENERGY_HANDLE)) {
    throw createHttpError(400, 'This token belongs to a different Threads profile. Use the token for the account you want to connect.');
  }
  return { accessToken: token, accountId: profile.id, username };
}
