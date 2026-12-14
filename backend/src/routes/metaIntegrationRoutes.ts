import { Router, Request } from 'express';
import fs from 'fs';
import path from 'path';
import axios from 'axios';
import admin from 'firebase-admin';
import createHttpError from 'http-errors';
import { requireFirebase, requireFirebaseForm, requireFirebaseStrict, AuthedRequest } from '../middleware/firebaseAuth';
import { createSignedState, verifySignedState } from '../utils/oauthState';
import { firestore } from '../db/firestore';
import { autoPostService } from '../services/autoPostService';
import { supabaseFallbackService } from '../services/supabaseFallbackService';
import { consumeUsage, isFirestoreResourceExhausted, resolveBillingScope } from '../services/billing/billingService';
import { oauthSuccessRedirect, sanitizeOAuthReturnUrl } from '../utils/oauthRedirect';
import { isThreadsReviewUser, threadsScopesForUser } from '../utils/threadsScopes';
import { isThreadsAuthorizationUrl, THREADS_AUTHORIZE_URL } from '../utils/threadsAuthorization';
import { isOptionalMetaScope, withFacebookInsightsScope } from '../utils/metaFacebookInsightsScope';
import { defaultAdsScopes, withPageAdsScopes } from '../utils/metaAdsScopes';
import { meterConnectionUsage } from '../utils/connectionUsage';
import { ensureFacebookPageSubscription, readFacebookPageSubscription } from '../services/facebookPageSubscription';

const router = Router();

const CALLBACK_PATH = '/integrations/meta/callback';
const INSTAGRAM_CALLBACK_PATH = '/integrations/instagram/callback';
const THREADS_CALLBACK_PATH = '/integrations/threads/callback';
const GRAPH_VERSION = process.env.META_GRAPH_VERSION ?? 'v23.0';
const WHATSAPP_GRAPH_TIMEOUT_MS = 10000;
const INSTAGRAM_GRAPH_VERSION = process.env.INSTAGRAM_GRAPH_VERSION ?? GRAPH_VERSION;
const INSTAGRAM_GRAPH_BASE_URL = (() => {
  const fallback = 'https://graph.instagram.com';
  const configured = process.env.INSTAGRAM_GRAPH_BASE_URL?.trim();
  if (!configured) return fallback;
  try {
    const parsed = new URL(configured);
    // The direct Instagram Login flow must use graph.instagram.com. A
    // graph.facebook.com value belongs to the separate Facebook Login flow
    // and makes /access_token reject both GET and POST requests.
    return parsed.hostname === 'graph.instagram.com' ? parsed.origin : fallback;
  } catch {
    return fallback;
  }
})();
const THREADS_GRAPH_VERSION = process.env.THREADS_GRAPH_VERSION ?? 'v1.0';
const THREADS_GRAPH_BASE_URL = process.env.THREADS_GRAPH_BASE_URL ?? 'https://graph.threads.net';

type RenderEnv = Record<string, string>;
type MetaPage = {
  id?: string;
  name?: string;
  access_token?: string;
  instagram_business_account?: {
    id?: string;
    username?: string;
  };
};

type ThreadsProfile = {
  id?: string;
  username?: string;
};

type InstagramProfile = {
  id?: string;
  user_id?: string;
  username?: string;
  account_type?: string;
  media_count?: number;
};

type MetaConnectPlatform = 'facebook' | 'instagram' | 'ads' | 'all';
type WhatsAppEmbeddedSignupPayload = { code?: unknown; wabaId?: unknown; phoneNumberId?: unknown; businessId?: unknown; orgId?: unknown };

type ConnectedMetaAsset = {
  id: string;
  name?: string;
  instagramBusinessAccount?: {
    id: string;
    username?: string;
  };
};

let renderEnvCache: RenderEnv | null | undefined;

const normalizeBaseUrl = (value: string) => value.replace(/\/+$/, '');

const firstConfigured = (...values: unknown[]) => {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const normalized = value.trim();
    if (normalized) return normalized;
  }
  return '';
};

const formatProviderError = (error: unknown, provider: string) => {
  if (axios.isAxiosError(error)) {
    const payload = error.response?.data as
      | {
          error_message?: unknown;
          error_type?: unknown;
          message?: unknown;
          error?: { message?: unknown; type?: unknown; code?: unknown } | string;
          code?: unknown;
        }
      | undefined;
    const nestedError = payload?.error && typeof payload.error === 'object' ? payload.error : undefined;
    const message =
      payload?.error_message ??
      payload?.message ??
      (typeof payload?.error === 'string' ? payload.error : undefined) ??
      nestedError?.message;
    const type = payload?.error_type ?? nestedError?.type;
    const code = payload?.code ?? nestedError?.code ?? error.response?.status;
    const detail = [type, message].filter(Boolean).map(String).join(': ');
    if (detail) return `${provider} API error${code ? ` (${String(code)})` : ''}: ${detail}`;
    return `${provider} API request failed with status ${error.response?.status ?? 'unknown'}`;
  }

  return error instanceof Error ? error.message : String(error);
};

const getBaseUrl = (req: Request) => {
  const envBase = process.env.BASE_URL ?? process.env.RENDER_EXTERNAL_URL;
  if (envBase) return normalizeBaseUrl(envBase);
  const forwardedProto = (req.header('x-forwarded-proto') || '').split(',')[0].trim();
  const proto = forwardedProto || req.protocol;
  const forwardedHost = (req.header('x-forwarded-host') || '').split(',')[0].trim();
  const host = forwardedHost || req.get('host');
  return normalizeBaseUrl(`${proto}://${host}`);
};

const computeRedirectUri = (req: Request) => `${getBaseUrl(req)}${CALLBACK_PATH}`;

const resolveRenderEnv = (): RenderEnv => {
  if (renderEnvCache !== undefined) {
    return renderEnvCache ?? {};
  }

  const candidates = [
    path.resolve(process.cwd(), '.render-env.json'),
    path.resolve(process.cwd(), 'backend/.render-env.json'),
  ];

  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const raw = fs.readFileSync(candidate, 'utf8').replace(/^\uFEFF/, '');
      renderEnvCache = JSON.parse(raw) as RenderEnv;
      return renderEnvCache;
    } catch (error) {
      console.warn('[meta] failed to parse .render-env.json fallback', error);
    }
  }

  renderEnvCache = {};
  return renderEnvCache;
};

const getMetaAppConfig = (req: Request) => {
  const renderEnv = resolveRenderEnv();
  const appId =
    process.env.META_APP_ID ??
    process.env.FACEBOOK_APP_ID ??
    renderEnv.META_APP_ID ??
    renderEnv.FACEBOOK_APP_ID ??
    '';
  const appSecret =
    process.env.META_APP_SECRET ??
    process.env.FACEBOOK_APP_SECRET ??
    renderEnv.META_APP_SECRET ??
    renderEnv.FACEBOOK_APP_SECRET ??
    '';
  const redirectUri = process.env.META_REDIRECT_URI ?? renderEnv.META_REDIRECT_URI ?? computeRedirectUri(req);

  if (!appId || !appSecret) {
    throw createHttpError(400, 'Missing META_APP_ID or META_APP_SECRET');
  }

  return { appId, appSecret, redirectUri };
};

const getWhatsAppEmbeddedSignupConfig = (req: Request) => {
  const renderEnv = resolveRenderEnv();
  const { appId, appSecret } = getMetaAppConfig(req);
  const configId = (process.env.WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID ?? renderEnv.WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID ?? '').trim();
  if (!configId) throw createHttpError(400, 'Missing WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID');
  return { appId, appSecret, configId };
};

const getThreadsAppConfig = (req: Request) => {
  const renderEnv = resolveRenderEnv();
  const appId = firstConfigured(
    process.env.THREADS_APP_ID,
    process.env.META_APP_ID,
    process.env.FACEBOOK_APP_ID,
    process.env.INSTAGRAM_APP_ID,
    renderEnv.THREADS_APP_ID,
    renderEnv.META_APP_ID,
    renderEnv.FACEBOOK_APP_ID,
    renderEnv.INSTAGRAM_APP_ID,
  );
  const appSecret = firstConfigured(
    process.env.THREADS_APP_SECRET,
    process.env.META_APP_SECRET,
    process.env.FACEBOOK_APP_SECRET,
    process.env.INSTAGRAM_APP_SECRET,
    renderEnv.THREADS_APP_SECRET,
    renderEnv.META_APP_SECRET,
    renderEnv.FACEBOOK_APP_SECRET,
    renderEnv.INSTAGRAM_APP_SECRET,
  );
  const redirectUri = firstConfigured(
    process.env.THREADS_REDIRECT_URI,
    renderEnv.THREADS_REDIRECT_URI,
    `${getBaseUrl(req)}${THREADS_CALLBACK_PATH}`,
  );

  if (!appId || !appSecret) {
    throw createHttpError(400, 'Missing THREADS_APP_ID or THREADS_APP_SECRET');
  }

  return { appId, appSecret, redirectUri };
};

const getInstagramAppConfig = (req: Request) => {
  const renderEnv = resolveRenderEnv();
  const appId = firstConfigured(
    process.env.INSTAGRAM_APP_ID,
    process.env.INSTAGRAM_CLIENT_ID,
    renderEnv.INSTAGRAM_APP_ID,
    renderEnv.INSTAGRAM_CLIENT_ID,
  );
  const appSecret = firstConfigured(
    process.env.INSTAGRAM_APP_SECRET,
    process.env.INSTAGRAM_CLIENT_SECRET,
    renderEnv.INSTAGRAM_APP_SECRET,
    renderEnv.INSTAGRAM_CLIENT_SECRET,
  );
  const redirectUri = firstConfigured(
    process.env.INSTAGRAM_REDIRECT_URI,
    renderEnv.INSTAGRAM_REDIRECT_URI,
    `${getBaseUrl(req)}${INSTAGRAM_CALLBACK_PATH}`,
  );

  if (!appId || !appSecret) {
    throw createHttpError(400, 'Direct Instagram Login is not configured. Add INSTAGRAM_APP_ID and INSTAGRAM_APP_SECRET to the backend environment.');
  }

  return { appId, appSecret, redirectUri };
};

const splitScopes = (value: string) =>
  value
    .split(',')
    .map(scope => scope.trim())
    .filter(Boolean);

const uniqueScopes = (...scopeGroups: string[][]) => Array.from(new Set(scopeGroups.flat().filter(Boolean)));

const defaultFacebookScopes = [
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_posts',
  'pages_manage_metadata',
  'publish_video',
  'business_management',
];

const defaultInstagramScopes = [
  'pages_show_list',
  'pages_read_engagement',
  'instagram_basic',
  'instagram_content_publish',
  'business_management',
];

const getScopes = (platform: MetaConnectPlatform = 'all') => {
  const renderEnv = resolveRenderEnv();
  const platformEnvKey =
    platform === 'facebook'
      ? 'META_FACEBOOK_SCOPES'
      : platform === 'instagram'
        ? 'META_INSTAGRAM_SCOPES'
        : platform === 'ads'
          ? 'META_ADS_SCOPES'
          : 'META_APP_SCOPES';
  const raw =
    process.env[platformEnvKey] ??
    renderEnv[platformEnvKey] ??
    process.env.META_APP_SCOPES ??
    renderEnv.META_APP_SCOPES ??
    '';
  if (platform === 'ads') return withPageAdsScopes(splitScopes(raw));
  if (raw.trim()) {
    return withFacebookInsightsScope(splitScopes(raw), platform);
  }

  if (platform === 'facebook') return withFacebookInsightsScope(defaultFacebookScopes, platform);
  if (platform === 'instagram') return defaultInstagramScopes;
  // The combined Meta connection is also used by the dashboard's Ads
  // Performance card. Request the Ads scopes here as well so a user who
  // connects Meta once through the general flow receives a token that can
  // read ad accounts and insights.
  return withFacebookInsightsScope(uniqueScopes(defaultFacebookScopes, defaultInstagramScopes, defaultAdsScopes), platform);
};

const getBusinessLoginConfigId = (platform: MetaConnectPlatform = 'all') => {
  if (platform === 'ads') return '';
  const renderEnv = resolveRenderEnv();
  const platformEnvKey =
    platform === 'facebook'
      ? 'META_FACEBOOK_CONFIG_ID'
      : platform === 'instagram'
        ? 'META_INSTAGRAM_CONFIG_ID'
        : 'META_BUSINESS_LOGIN_CONFIG_ID';
  return (
    process.env[platformEnvKey] ??
    renderEnv[platformEnvKey] ??
    process.env.META_BUSINESS_LOGIN_CONFIG_ID ??
    renderEnv.META_BUSINESS_LOGIN_CONFIG_ID ??
    ''
  ).trim();
};

const shouldIncludeScopeWithBusinessConfig = () =>
  String(process.env.META_INCLUDE_SCOPE_WITH_CONFIG_ID ?? resolveRenderEnv().META_INCLUDE_SCOPE_WITH_CONFIG_ID ?? '')
    .toLowerCase()
    .trim() === 'true';

const normalizeMetaConnectPlatform = (value: unknown): MetaConnectPlatform => {
  const platform = String(value ?? '').toLowerCase();
  if (platform === 'facebook' || platform === 'instagram' || platform === 'ads') return platform;
  return 'all';
};

const buildOAuthUrl = (
  req: Request,
  userId: string,
  platform: MetaConnectPlatform = 'all',
  orgId?: string | null,
  email?: string | null,
  returnUrl?: unknown,
) => {
  const { appId, redirectUri } = getMetaAppConfig(req);
  const state = createSignedState(userId, {
    platform,
    orgId: orgId || undefined,
    email: email || undefined,
    returnUrl: sanitizeOAuthReturnUrl(returnUrl),
  });
  const url = new URL(`https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth`);
  url.searchParams.set('client_id', appId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state', state);
  url.searchParams.set('auth_type', 'rerequest');
  url.searchParams.set('return_scopes', 'true');
  const businessLoginConfigId = getBusinessLoginConfigId(platform);
  if (businessLoginConfigId) {
    url.searchParams.set('config_id', businessLoginConfigId);
    url.searchParams.set('override_default_response_type', 'true');
    if (shouldIncludeScopeWithBusinessConfig()) {
      url.searchParams.set('scope', getScopes(platform).join(','));
    }
  } else {
    url.searchParams.set('scope', getScopes(platform).join(','));
  }
  return url.toString();
};

const getThreadsReviewIds = () =>
  process.env.THREADS_REPLY_SCOPE_REVIEW_USER_IDS ?? resolveRenderEnv().THREADS_REPLY_SCOPE_REVIEW_USER_IDS ?? '';

const getThreadsScopes = (userId?: string) => {
  const renderEnv = resolveRenderEnv();
  const raw = process.env.THREADS_APP_SCOPES ?? renderEnv.THREADS_APP_SCOPES ?? '';
  const reviewIds = getThreadsReviewIds();
  if (raw.trim()) {
    return threadsScopesForUser(splitScopes(raw), userId, reviewIds);
  }

  return threadsScopesForUser(['threads_basic', 'threads_content_publish'], userId, reviewIds);
};

const buildThreadsOAuthUrl = (req: Request, userId: string, orgId?: string | null, email?: string | null, returnUrl?: unknown) => {
  const { appId, redirectUri } = getThreadsAppConfig(req);
  const state = createSignedState(userId, {
    platform: 'threads',
    orgId: orgId || undefined,
    email: email || undefined,
    returnUrl: sanitizeOAuthReturnUrl(returnUrl),
  });
  const url = new URL(THREADS_AUTHORIZE_URL);
  url.searchParams.set('client_id', appId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', getThreadsScopes(userId).join(','));
  url.searchParams.set('state', state);
  url.searchParams.set('return_scopes', 'true');
  if (isThreadsReviewUser(userId, getThreadsReviewIds())) {
    url.searchParams.set('auth_type', 'rerequest');
    url.searchParams.set('prompt', 'consent');
  }
  return url.toString();
};

const encodeThreadsHandoffTarget = (value: string) =>
  Buffer.from(value, 'utf8').toString('base64url');

const decodeThreadsHandoffTarget = (value: string) =>
  Buffer.from(value, 'base64url').toString('utf8');

const buildThreadsHandoffUrl = (req: Request, authorizationUrl: string) => {
  const url = new URL(`${getBaseUrl(req)}/integrations/threads/handoff`);
  url.searchParams.set('target', encodeThreadsHandoffTarget(authorizationUrl));
  return url.toString();
};

const renderThreadsHandoffHtml = (authorizationUrl: string) => {
  const safeUrl = JSON.stringify(authorizationUrl);
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>Connect Threads</title>
    <style>
      body { margin: 0; font-family: Arial, sans-serif; background: #0f172a; color: #f8fafc; display: grid; min-height: 100vh; place-items: center; }
      main { width: min(460px, calc(100vw - 32px)); background: #111827; border: 1px solid #334155; border-radius: 16px; padding: 24px; box-shadow: 0 24px 80px rgba(0,0,0,.35); }
      h1 { font-size: 22px; margin: 0 0 10px; }
      p { color: #cbd5e1; line-height: 1.5; margin: 0 0 18px; }
      a { display: inline-flex; align-items: center; justify-content: center; width: 100%; min-height: 46px; border-radius: 12px; background: #38bdf8; color: #082f49; font-weight: 700; text-decoration: none; }
      small { display: block; color: #94a3b8; margin-top: 14px; line-height: 1.4; }
    </style>
  </head>
  <body>
    <main>
      <h1>Continue to Threads permissions</h1>
      <p>Dott Media is ready to open the official Threads authorization screen. Log in if Threads asks, then approve the permissions for Dott-Media.</p>
      <a id="continueLink" href=${safeUrl}>Continue to Threads</a>
      <small>If Threads displays HTTP 429, wait before starting a fresh connection from Social Integrations. If Threads opens the feed and never asks for permissions, check that your account can authorize this app.</small>
    </main>
  </body>
</html>`;
};

const getInstagramLoginScopes = () => {
  const renderEnv = resolveRenderEnv();
  const raw = process.env.INSTAGRAM_LOGIN_SCOPES ?? renderEnv.INSTAGRAM_LOGIN_SCOPES ?? '';
  // Always request the permissions needed by Dotti's Instagram features,
  // including when an older environment override lists fewer scopes.
  return uniqueScopes(
    raw.trim() ? splitScopes(raw) : [],
    [
      'instagram_business_basic',
      'instagram_business_content_publish',
      'instagram_business_manage_messages',
      'instagram_business_manage_comments',
      'instagram_business_manage_insights',
    ],
  );
};

const buildInstagramOAuthUrl = (req: Request, userId: string, orgId?: string | null, email?: string | null, returnUrl?: unknown) => {
  const { appId, redirectUri } = getInstagramAppConfig(req);
  const state = createSignedState(userId, {
    platform: 'instagram',
    orgId: orgId || undefined,
    email: email || undefined,
    returnUrl: sanitizeOAuthReturnUrl(returnUrl),
  });
  let url: URL;
  try {
    url = new URL(firstConfigured(process.env.INSTAGRAM_AUTHORIZE_URL, 'https://www.instagram.com/oauth/authorize'));
  } catch {
    url = new URL('https://www.instagram.com/oauth/authorize');
  }
  if (!['instagram.com', 'www.instagram.com'].includes(url.hostname)) {
    url = new URL('https://www.instagram.com/oauth/authorize');
  }
  url.searchParams.set('client_id', appId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', getInstagramLoginScopes().join(','));
  url.searchParams.set('state', state);
  url.searchParams.set('enable_fb_login', '0');
  url.searchParams.set('force_authentication', '1');
  return url.toString();
};

const exchangeCodeForToken = async (req: Request, code: string) => {
  const { appId, appSecret, redirectUri } = getMetaAppConfig(req);
  const response = await axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/oauth/access_token`, {
    params: {
      client_id: appId,
      client_secret: appSecret,
      redirect_uri: redirectUri,
      code,
    },
  });
  return response.data?.access_token as string | undefined;
};

const exchangeLongLivedToken = async (req: Request, shortLivedToken: string) => {
  const { appId, appSecret } = getMetaAppConfig(req);
  const response = await axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/oauth/access_token`, {
    params: {
      grant_type: 'fb_exchange_token',
      client_id: appId,
      client_secret: appSecret,
      fb_exchange_token: shortLivedToken,
    },
  });
  return (response.data?.access_token as string | undefined) ?? shortLivedToken;
};

const exchangeWhatsAppBusinessToken = async (req: Request, code: string) => {
  const { appId, appSecret } = getWhatsAppEmbeddedSignupConfig(req);
  const response = await axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/oauth/access_token`, {
    params: { client_id: appId, client_secret: appSecret, code },
    timeout: WHATSAPP_GRAPH_TIMEOUT_MS,
  });
  const accessToken = response.data?.access_token as string | undefined;
  if (!accessToken) throw new Error('Meta did not return a WhatsApp business token');
  return accessToken;
};

const assertMetaAssetId = (value: unknown, label: string) => {
  const normalized = String(value ?? '').trim();
  if (!/^\d{5,30}$/.test(normalized)) throw createHttpError(400, `Invalid ${label}`);
  return normalized;
};

const fetchWhatsAppPhone = async (phoneNumberId: string, accessToken: string) => {
  const response = await axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}`, {
    params: { fields: 'id,display_phone_number,verified_name,quality_rating' },
    headers: { Authorization: `Bearer ${accessToken}` },
    timeout: WHATSAPP_GRAPH_TIMEOUT_MS,
  });
  if (String(response.data?.id ?? '') !== phoneNumberId) throw new Error('The selected WhatsApp phone number could not be verified');
  return response.data as { id: string; display_phone_number?: string; verified_name?: string; quality_rating?: string };
};

const subscribeWhatsAppWebhooks = async (wabaId: string, accessToken: string) => {
  await axios.post(`https://graph.facebook.com/${GRAPH_VERSION}/${wabaId}/subscribed_apps`, undefined, {
    headers: { Authorization: `Bearer ${accessToken}` },
    timeout: WHATSAPP_GRAPH_TIMEOUT_MS,
  });
};

const finishWhatsAppMetaStep = async <T>(step: string, operation: () => Promise<T>): Promise<T> => {
  try {
    return await operation();
  } catch (error) {
    const graphError = axios.isAxiosError(error) ? error : undefined;
    const timedOut = graphError?.code === 'ECONNABORTED' || graphError?.code === 'ETIMEDOUT';
    const metaCode = graphError?.response?.data?.error?.code;
    console.warn('[whatsapp-signup] Meta step failed', {
      step,
      timedOut,
      status: graphError?.response?.status,
      metaCode: typeof metaCode === 'number' ? metaCode : undefined,
    });
    throw createHttpError(
      timedOut ? 504 : 502,
      timedOut ? `Meta took too long while ${step}. Reconnect WhatsApp to try again.` : `Meta could not finish ${step}. Reconnect WhatsApp to try again.`,
    );
  }
};

const fetchGrantedPermissions = async (userAccessToken: string) => {
  const response = await axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/me/permissions`, {
    params: {
      access_token: userAccessToken,
    },
  });
  return new Set(
    ((response.data?.data as Array<{ permission?: string; status?: string }> | undefined) ?? [])
      .filter(entry => entry.status === 'granted' && entry.permission)
      .map(entry => String(entry.permission)),
  );
};

const assertRequiredPermissions = async (userAccessToken: string, platform: MetaConnectPlatform) => {
  const requiredScopes = getScopes(platform);
  const grantedScopes = await fetchGrantedPermissions(userAccessToken);
  const missingScopes = requiredScopes.filter(scope => !isOptionalMetaScope(scope, platform) && !grantedScopes.has(scope));
  if (missingScopes.length) {
    throw new Error(`Meta did not grant required permissions: ${missingScopes.join(', ')}`);
  }
  return grantedScopes;
};

const addScopesFromValue = (target: Set<string>, value: unknown) => {
  if (!value) return;
  if (Array.isArray(value)) {
    value.forEach(item => {
      if (typeof item === 'string') {
        item
          .split(/[\s,]+/)
          .map(scope => scope.trim())
          .filter(Boolean)
          .forEach(scope => target.add(scope));
      } else if (item && typeof item === 'object') {
        const permission = (item as { permission?: unknown; name?: unknown; scope?: unknown }).permission
          ?? (item as { permission?: unknown; name?: unknown; scope?: unknown }).name
          ?? (item as { permission?: unknown; name?: unknown; scope?: unknown }).scope;
        if (permission) target.add(String(permission));
      }
    });
    return;
  }
  if (typeof value === 'string') {
    value
      .split(/[\s,]+/)
      .map(scope => scope.trim())
      .filter(Boolean)
      .forEach(scope => target.add(scope));
  }
};

const extractScopesFromPayload = (payload: Record<string, unknown> | null | undefined) => {
  const scopes = new Set<string>();
  if (!payload) return scopes;
  ['scope', 'scopes', 'permissions', 'granted_scopes', 'grantedScopes'].forEach(key => {
    addScopesFromValue(scopes, payload[key]);
  });
  return scopes;
};

const assertRequiredThreadsScopes = (
  requiredScopes: string[],
  grantedScopes: Set<string>,
  deniedScopes: Set<string>,
) => {
  const explicitlyDenied = requiredScopes.filter(scope => deniedScopes.has(scope));
  if (explicitlyDenied.length) {
    throw new Error(`Threads did not grant required permissions: ${explicitlyDenied.join(', ')}`);
  }
  if (!grantedScopes.size) return;
  const missingScopes = requiredScopes.filter(scope => !grantedScopes.has(scope));
  if (missingScopes.length) {
    throw new Error(`Threads did not grant required permissions: ${missingScopes.join(', ')}`);
  }
};

const exchangeThreadsCodeForToken = async (req: Request, code: string) => {
  const { appId, appSecret, redirectUri } = getThreadsAppConfig(req);
  const body = new URLSearchParams({
    client_id: appId,
    client_secret: appSecret,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri,
    code,
  });

  const response = await axios.post(`${THREADS_GRAPH_BASE_URL}/oauth/access_token`, body.toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  return {
    accessToken: response.data?.access_token as string | undefined,
    grantedScopes: extractScopesFromPayload(response.data as Record<string, unknown> | undefined),
  };
};

const exchangeThreadsLongLivedToken = async (req: Request, shortLivedToken: string) => {
  const { appSecret } = getThreadsAppConfig(req);
  const response = await axios.get(`${THREADS_GRAPH_BASE_URL}/access_token`, {
    params: {
      grant_type: 'th_exchange_token',
      client_secret: appSecret,
      access_token: shortLivedToken,
    },
  });
  return {
    accessToken: (response.data?.access_token as string | undefined) ?? shortLivedToken,
    grantedScopes: extractScopesFromPayload(response.data as Record<string, unknown> | undefined),
  };
};

const exchangeInstagramCodeForToken = async (req: Request, code: string) => {
  const { appId, appSecret, redirectUri } = getInstagramAppConfig(req);
  const body = new URLSearchParams({
    client_id: appId,
    client_secret: appSecret,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri,
    code,
  });

  const response = await axios.post('https://api.instagram.com/oauth/access_token', body.toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });

  // Instagram Login has returned both a flat payload and a `data` array over
  // the lifetime of the API. Normalize both forms before the next step so a
  // valid token is never mistaken for a missing token.
  const payload = response.data as Record<string, unknown> | undefined;
  const firstEntry = Array.isArray(payload?.data)
    ? (payload.data[0] as Record<string, unknown> | undefined)
    : payload;

  return {
    accessToken: firstEntry?.access_token as string | undefined,
    userId: firstEntry?.user_id ? String(firstEntry.user_id) : undefined,
    grantedScopes: new Set([
      ...Array.from(extractScopesFromPayload(payload)),
      ...Array.from(extractScopesFromPayload(firstEntry)),
    ]),
  };
};

const exchangeInstagramLongLivedToken = async (req: Request, shortLivedToken: string) => {
  const { appSecret } = getInstagramAppConfig(req);
  // Instagram Login's long-lived-token exchange is a GET. Some Meta API
  // versions reject the unversioned endpoint with the misleading
  // "Unsupported request - method type: get" response, so try the versioned
  // endpoint first and retain the unversioned endpoint as a compatibility
  // fallback. The app secret and token remain server-side in both requests.
  const versions = Array.from(new Set(['v26.0', INSTAGRAM_GRAPH_VERSION]));
  const endpoints = [
    ...versions.flatMap(version => [
      { method: 'get' as const, endpoint: `${INSTAGRAM_GRAPH_BASE_URL}/${version}/access_token`, graphBaseUrl: INSTAGRAM_GRAPH_BASE_URL, graphVersion: version },
      { method: 'post' as const, endpoint: `${INSTAGRAM_GRAPH_BASE_URL}/${version}/access_token`, graphBaseUrl: INSTAGRAM_GRAPH_BASE_URL, graphVersion: version },
    ]),
    { method: 'get' as const, endpoint: `${INSTAGRAM_GRAPH_BASE_URL}/access_token`, graphBaseUrl: INSTAGRAM_GRAPH_BASE_URL, graphVersion: INSTAGRAM_GRAPH_VERSION },
    { method: 'post' as const, endpoint: `${INSTAGRAM_GRAPH_BASE_URL}/access_token`, graphBaseUrl: INSTAGRAM_GRAPH_BASE_URL, graphVersion: INSTAGRAM_GRAPH_VERSION },
  ];
  let lastError: unknown;

  for (const endpointConfig of endpoints) {
    try {
      const params = {
        grant_type: 'ig_exchange_token',
        client_secret: appSecret,
        access_token: shortLivedToken,
      };
      const response = endpointConfig.method === 'post'
        ? await axios.post(endpointConfig.endpoint, new URLSearchParams(params).toString(), {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          })
        : await axios.get(endpointConfig.endpoint, { params });

      return {
        accessToken: (response.data?.access_token as string | undefined) ?? shortLivedToken,
        grantedScopes: extractScopesFromPayload(response.data as Record<string, unknown> | undefined),
        graphBaseUrl: endpointConfig.graphBaseUrl,
        graphVersion: endpointConfig.graphVersion,
      };
    } catch (error) {
      lastError = error;
      const message = formatProviderError(error, 'Instagram').toLowerCase();
      const canTryCompatibilityEndpoint =
        (message.includes('unsupported request') && (message.includes('method type: get') || message.includes('method type: post'))) ||
        message.includes('invalid oauth access token') ||
        message.includes('cannot parse access token');
      if (!canTryCompatibilityEndpoint) throw error;
    }
  }

  throw lastError ?? new Error('Instagram long-lived token exchange failed');
};

const assertRequiredInstagramScopes = (
  requiredScopes: string[],
  grantedScopes: Set<string>,
  deniedScopes: Set<string>,
) => {
  const explicitlyDenied = requiredScopes.filter(scope => deniedScopes.has(scope));
  if (explicitlyDenied.length) {
    throw new Error(`Instagram did not grant required permissions: ${explicitlyDenied.join(', ')}`);
  }
  // Meta's scope lists can be partial. Profile lookup below checks whether
  // the token actually has the basic access needed for the connection.
};

const fetchInstagramMe = async (
  accessToken: string,
  graphBaseUrl = INSTAGRAM_GRAPH_BASE_URL,
  graphVersion = INSTAGRAM_GRAPH_VERSION,
) => {
  // Instagram Login tokens are scoped to the account that authorized the app.
  // The user_id returned by the token exchange is not a generally addressable
  // Graph object on graph.instagram.com, so resolve the profile through /me.
  const fields = graphBaseUrl === 'https://graph.facebook.com'
    ? 'id,username,account_type,media_count'
    : 'user_id,username,account_type,media_count';
  const response = await axios.get(`${graphBaseUrl}/${graphVersion}/me`, {
    params: {
      fields,
      access_token: accessToken,
    },
  });
  return response.data as InstagramProfile;
};

const fetchManagedPages = async (userAccessToken: string) => {
  const response = await axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/me/accounts`, {
    params: {
      fields: 'id,name,access_token,instagram_business_account{id,username}',
      access_token: userAccessToken,
    },
  });
  return ((response.data?.data as MetaPage[] | undefined) ?? []).filter(page => page.id);
};

const buildConnectedMetaAssets = (pages: MetaPage[]): ConnectedMetaAsset[] =>
  pages
    .filter(page => page.id)
    .map(page => ({
      id: String(page.id),
      ...(page.name ? { name: page.name } : {}),
      ...(page.instagram_business_account?.id
        ? {
            instagramBusinessAccount: {
              id: String(page.instagram_business_account.id),
              ...(page.instagram_business_account.username
                ? { username: page.instagram_business_account.username }
                : {}),
            },
          }
        : {}),
    }));

const fetchThreadsProfile = async (userAccessToken: string, instagramAccountId?: string) => {
  if (!instagramAccountId) return null;
  try {
    const response = await axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/${instagramAccountId}`, {
      params: {
        fields: 'threads_profile{id,username}',
        access_token: userAccessToken,
      },
    });
    return (response.data?.threads_profile as ThreadsProfile | undefined) ?? null;
  } catch (error) {
    console.warn('[meta] failed to resolve Threads profile', (error as Error).message);
    return null;
  }
};

const fetchThreadsMe = async (accessToken: string) => {
  const response = await axios.get(`${THREADS_GRAPH_BASE_URL}/${THREADS_GRAPH_VERSION}/me`, {
    params: {
      fields: 'id,username',
      access_token: accessToken,
    },
  });
  return {
    id: response.data?.id as string | undefined,
    username: response.data?.username as string | undefined,
  };
};

const loadStoredSocialAccounts = async (userId: string) => {
  let userData: { email?: string | null; socialAccounts?: Record<string, any> } = {};

  try {
    const userDoc = await firestore.collection('users').doc(userId).get();
    userData = (userDoc.data() as { email?: string | null; socialAccounts?: Record<string, any> } | undefined) ?? {};
  } catch (error) {
    console.warn('[meta] Firestore social account lookup failed; using fallback store', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  if (!userData.socialAccounts || Object.keys(userData.socialAccounts).length === 0) {
    try {
      const fallback = await supabaseFallbackService.getSocialAccounts(userId);
      if (fallback?.socialAccounts) {
        userData = {
          email: fallback.email ?? userData.email ?? null,
          socialAccounts: fallback.socialAccounts as Record<string, any>,
        };
      }
    } catch (error) {
      console.warn('[meta] fallback social account lookup failed', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return userData;
};

const persistSocialAccounts = async (
  userId: string,
  payload: { email?: string | null; socialAccounts: Record<string, any> },
) => {
  let firestoreError: unknown = null;
  let fallbackError: unknown = null;

  try {
    await firestore.collection('users').doc(userId).set(
      { socialAccounts: payload.socialAccounts },
      { merge: true },
    );
  } catch (error) {
    firestoreError = error;
    console.warn('[meta] Firestore social account save failed; saving to fallback store', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  try {
    if (!supabaseFallbackService.isConfigured()) throw new Error('Fallback social storage is not configured');
    await supabaseFallbackService.upsertSocialAccounts(userId, payload);
  } catch (error) {
    fallbackError = error;
    console.warn('[meta] fallback social account save failed', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  if (firestoreError && fallbackError) {
    throw fallbackError;
  }
};

const mergeAutopostPlatforms = async (userId: string, platformsToAdd: string[]) => {
  const autopostRef = firestore.collection('autopostJobs').doc(userId);
  const autopostSnap = await autopostRef.get();
  const autopostData = autopostSnap.data() ?? {};

  const postPlatformSet = new Set(((autopostData.platforms as string[] | undefined) ?? []).filter(Boolean));
  const trendPlatformSet = new Set(((autopostData.trendPlatforms as string[] | undefined) ?? []).filter(Boolean));

  for (const platform of platformsToAdd) {
    postPlatformSet.add(platform);
    if (!platform.endsWith('_story') && platform !== 'instagram_reels') {
      trendPlatformSet.add(platform);
    }
  }

  if (!autopostSnap.exists) {
    await autoPostService.start({
      userId,
      platforms: Array.from(postPlatformSet),
    });
  }

  await autopostRef.set(
    {
      platforms: Array.from(postPlatformSet),
      trendPlatforms: Array.from(trendPlatformSet),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    { merge: true },
  );
};

const renderCallbackHtml = (title: string, message: string) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title}</title>
    <style>
      body { font-family: Arial, sans-serif; background:#0b1020; color:#f8fafc; display:flex; min-height:100vh; align-items:center; justify-content:center; margin:0; }
      .card { width:min(92vw, 520px); background:#11182c; border:1px solid rgba(148,163,184,.25); border-radius:20px; padding:28px; box-shadow:0 18px 50px rgba(0,0,0,.35); }
      h1 { margin:0 0 12px; font-size:24px; }
      p { margin:0; line-height:1.6; color:#cbd5e1; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>${title}</h1>
      <p>${message}</p>
    </div>
  </body>
</html>`;

router.get('/integrations/meta/config', requireFirebase, async (req, res, next) => {
  try {
    const { appId, redirectUri } = getMetaAppConfig(req);
    res.json({
      appIdConfigured: Boolean(appId),
      appSecretConfigured: true,
      redirectUri,
      scopes: getScopes('all'),
      facebookScopes: getScopes('facebook'),
      instagramScopes: getScopes('instagram'),
      adsScopes: getScopes('ads'),
      callbackPath: CALLBACK_PATH,
    });
  } catch (error) {
    next(error);
  }
});

router.get('/integrations/meta/connect', requireFirebase, async (req, res, next) => {
  try {
    const authUser = (req as AuthedRequest).authUser;
    const userId = authUser?.uid;
    if (!userId) throw createHttpError(401, 'Unauthorized');
    const platform = normalizeMetaConnectPlatform(req.query.platform);
    res.redirect(buildOAuthUrl(req, userId, platform, req.header('x-org-id'), authUser?.email, req.query.returnUrl));
  } catch (error) {
    next(error);
  }
});

router.post('/integrations/meta/start', requireFirebaseForm, async (req, res, next) => {
  try {
    const authUser = (req as AuthedRequest).authUser;
    if (!authUser?.uid) throw createHttpError(401, 'Unauthorized');
    const platform = normalizeMetaConnectPlatform(req.body?.platform);
    const orgId = typeof req.body?.orgId === 'string' ? req.body.orgId : null;
    res.redirect(303, buildOAuthUrl(req, authUser.uid, platform, orgId, authUser.email, req.body?.returnUrl));
  } catch (error) {
    next(error);
  }
});

router.get('/integrations/meta/connect-url', requireFirebase, async (req, res, next) => {
  try {
    const authUser = (req as AuthedRequest).authUser;
    const userId = authUser?.uid;
    if (!userId) throw createHttpError(401, 'Unauthorized');
    const platform = normalizeMetaConnectPlatform(req.query.platform);
    res.json({ url: buildOAuthUrl(req, userId, platform, req.header('x-org-id'), authUser?.email, req.query.returnUrl), platform });
  } catch (error) {
    next(error);
  }
});

router.get('/integrations/threads/config', requireFirebase, async (req, res, next) => {
  try {
    const { appId, redirectUri } = getThreadsAppConfig(req);
    res.json({
      appIdConfigured: Boolean(appId),
      appSecretConfigured: true,
      redirectUri,
      scopes: getThreadsScopes((req as AuthedRequest).authUser?.uid),
      callbackPath: THREADS_CALLBACK_PATH,
    });
  } catch (error) {
    next(error);
  }
});

router.get('/integrations/instagram/config', requireFirebase, async (req, res, next) => {
  try {
    const { appId, redirectUri } = getInstagramAppConfig(req);
    res.json({
      appIdConfigured: Boolean(appId),
      appSecretConfigured: true,
      redirectUri,
      scopes: getInstagramLoginScopes(),
      callbackPath: INSTAGRAM_CALLBACK_PATH,
    });
  } catch (error) {
    next(error);
  }
});

router.get('/integrations/instagram/connect', requireFirebase, async (req, res, next) => {
  try {
    const authUser = (req as AuthedRequest).authUser;
    const userId = authUser?.uid;
    if (!userId) throw createHttpError(401, 'Unauthorized');
    // Use Instagram Login directly. The account must be an Instagram tester
    // while the app is in development mode; no Facebook Page is required.
    res.redirect(buildInstagramOAuthUrl(req, userId, req.header('x-org-id'), authUser?.email, req.query.returnUrl));
  } catch (error) {
    next(error);
  }
});

router.post('/integrations/instagram/start', requireFirebaseForm, async (req, res, next) => {
  try {
    const authUser = (req as AuthedRequest).authUser;
    if (!authUser?.uid) throw createHttpError(401, 'Unauthorized');
    res.redirect(303, buildInstagramOAuthUrl(req, authUser.uid, req.header('x-org-id'), authUser.email, req.body?.returnUrl));
  } catch (error) {
    next(error);
  }
});

router.get('/integrations/instagram/connect-url', requireFirebase, async (req, res, next) => {
  try {
    const authUser = (req as AuthedRequest).authUser;
    const userId = authUser?.uid;
    if (!userId) throw createHttpError(401, 'Unauthorized');
    res.json({
      url: buildInstagramOAuthUrl(req, userId, req.header('x-org-id'), authUser?.email, req.query.returnUrl),
      platform: 'instagram',
      authMode: 'instagram_login',
    });
  } catch (error) {
    next(error);
  }
});

router.get('/integrations/threads/connect', requireFirebase, async (req, res, next) => {
  try {
    const authUser = (req as AuthedRequest).authUser;
    const userId = authUser?.uid;
    if (!userId) throw createHttpError(401, 'Unauthorized');
    res.redirect(buildThreadsHandoffUrl(req, buildThreadsOAuthUrl(req, userId, req.header('x-org-id'), authUser?.email, req.query.returnUrl)));
  } catch (error) {
    next(error);
  }
});

router.get('/integrations/whatsapp/config', requireFirebase, async (req, res, next) => {
  try {
    const { appId, configId } = getWhatsAppEmbeddedSignupConfig(req);
    res.json({ appId, configId, graphVersion: GRAPH_VERSION });
  } catch (error) { next(error); }
});

router.post('/integrations/whatsapp/complete', requireFirebaseStrict, async (req, res, next) => {
  try {
    const authUser = (req as AuthedRequest).authUser;
    if (!authUser?.uid) throw createHttpError(401, 'Unauthorized');
    const payload = (req.body ?? {}) as WhatsAppEmbeddedSignupPayload;
    const code = String(payload.code ?? '').trim();
    if (!code || code.length > 4096) throw createHttpError(400, 'Missing or invalid Embedded Signup code');
    const wabaId = assertMetaAssetId(payload.wabaId, 'WhatsApp Business Account ID');
    const phoneNumberId = assertMetaAssetId(payload.phoneNumberId, 'WhatsApp phone number ID');
    const businessId = payload.businessId ? assertMetaAssetId(payload.businessId, 'Meta business ID') : undefined;
    const accessToken = await finishWhatsAppMetaStep('exchanging the authorization code', () => exchangeWhatsAppBusinessToken(req, code));
    const phone = await finishWhatsAppMetaStep('verifying the WhatsApp number', () => fetchWhatsAppPhone(phoneNumberId, accessToken));
    await finishWhatsAppMetaStep('subscribing to WhatsApp events', () => subscribeWhatsAppWebhooks(wabaId, accessToken));
    const userData = await loadStoredSocialAccounts(authUser.uid);
    const previous = userData.socialAccounts?.whatsapp;
    const whatsapp = {
      accessToken,
      phoneNumberId,
      wabaId,
      ...(businessId ? { businessId } : {}),
      ...(phone.display_phone_number ? { displayPhoneNumber: phone.display_phone_number } : {}),
      ...(phone.verified_name ? { verifiedName: phone.verified_name } : {}),
      ...(phone.quality_rating ? { qualityRating: phone.quality_rating } : {}),
      ...(previous?.phoneNumberId === phoneNumberId && previous.recipientPhoneNumbers
        ? { recipientPhoneNumbers: previous.recipientPhoneNumbers }
        : {}),
      provider: 'meta_embedded_signup',
      connectedAt: new Date().toISOString(),
    };
    if (!previous?.accessToken || !previous?.phoneNumberId) {
      const metering = await meterConnectionUsage(() => consumeUsage(
        resolveBillingScope(authUser.uid, typeof payload.orgId === 'string' ? payload.orgId : undefined, authUser.email ?? userData.email ?? undefined),
        'connectedSocials',
        1,
      ), isFirestoreResourceExhausted, supabaseFallbackService.isConfigured());
      if (metering === 'quota_unavailable') {
        console.warn('[whatsapp-signup] connection usage unavailable because Firestore quota is exhausted');
      }
    }
    await persistSocialAccounts(authUser.uid, {
      email: userData.email ?? authUser.email ?? null,
      socialAccounts: { whatsapp },
    });
    res.json({ connected: true, whatsapp: { phoneNumberId, wabaId, displayPhoneNumber: phone.display_phone_number, verifiedName: phone.verified_name } });
  } catch (error) { next(error); }
});

router.post('/integrations/threads/start', requireFirebaseForm, async (req, res, next) => {
  try {
    const authUser = (req as AuthedRequest).authUser;
    if (!authUser?.uid) throw createHttpError(401, 'Unauthorized');
    const orgId = typeof req.body?.orgId === 'string' ? req.body.orgId : null;
    res.set('Cache-Control', 'no-store').status(200).send(renderThreadsHandoffHtml(buildThreadsOAuthUrl(req, authUser.uid, orgId, authUser.email, req.body?.returnUrl)));
  } catch (error) {
    next(error);
  }
});

router.get('/integrations/threads/connect-url', requireFirebase, async (req, res, next) => {
  try {
    const authUser = (req as AuthedRequest).authUser;
    const userId = authUser?.uid;
    if (!userId) throw createHttpError(401, 'Unauthorized');
    const authorizationUrl = buildThreadsOAuthUrl(req, userId, req.header('x-org-id'), authUser?.email, req.query.returnUrl);
    res.set('Cache-Control', 'no-store').json({ url: buildThreadsHandoffUrl(req, authorizationUrl), authorizationUrl });
  } catch (error) {
    next(error);
  }
});

router.get('/integrations/threads/handoff', (req, res) => {
  try {
    const target = typeof req.query.target === 'string' ? req.query.target : '';
    const authorizationUrl = decodeThreadsHandoffTarget(target);
    const parsed = new URL(authorizationUrl);
    if (!isThreadsAuthorizationUrl(parsed)) {
      throw createHttpError(400, 'Invalid Threads authorization target');
    }
    res.set('Cache-Control', 'no-store').status(200).send(renderThreadsHandoffHtml(parsed.toString()));
  } catch (error) {
    res.status(400).send(renderCallbackHtml('Threads connection failed', 'Unable to open the Threads authorization handoff. Please start again from Dott Media.'));
  }
});

router.get('/integrations/meta/callback', async (req, res) => {
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const stateParam = typeof req.query.state === 'string' ? req.query.state : '';
  const state = verifySignedState(stateParam);

  if (!code || !state) {
    res.status(400).send(renderCallbackHtml('Meta connection failed', 'Invalid OAuth state or missing code.'));
    return;
  }

  try {
    const shortLivedToken = await exchangeCodeForToken(req, code);
    if (!shortLivedToken) {
      throw new Error('Missing short-lived user token');
    }

    const userData = await loadStoredSocialAccounts(state.userId);
    const currentAccounts = { ...(userData.socialAccounts ?? {}) };
    const previouslyConnectedAccounts = { ...currentAccounts };
    const requestedPlatform = normalizeMetaConnectPlatform(state.platform);
    const userAccessToken = await exchangeLongLivedToken(req, shortLivedToken);
    const grantedPermissions = await assertRequiredPermissions(userAccessToken, requestedPlatform);

    const pages = await fetchManagedPages(userAccessToken);
    if (!pages.length) {
      throw new Error('No managed Facebook Pages found for this Meta account');
    }

    currentAccounts.meta = {
      ...(currentAccounts.meta ?? {}),
      connectedAt: new Date().toISOString(),
      pages: buildConnectedMetaAssets(pages),
    };

    const preferredPageId = String(currentAccounts.facebook?.pageId ?? '').trim();

    const preferredPage = preferredPageId ? pages.find(page => page.id === preferredPageId) : null;
    if (requestedPlatform === 'ads' && preferredPageId && !preferredPage) {
      throw new Error('Include your connected Facebook Page when authorizing Meta Ads.');
    }
    const selectedPage =
      (requestedPlatform === 'instagram' && preferredPage?.instagram_business_account?.id ? preferredPage : null) ??
      (requestedPlatform !== 'instagram' ? preferredPage : null) ??
      (requestedPlatform === 'instagram' ? pages.find(page => page.instagram_business_account?.id) : null) ??
      pages[0];

    if (!selectedPage?.id || !selectedPage?.access_token) {
      throw new Error('Unable to resolve a usable Facebook Page token');
    }

    const connectedPlatforms: string[] = [];
    let mayUpdateFacebookSubscription = false;

    if (requestedPlatform === 'facebook' || requestedPlatform === 'all' || (requestedPlatform === 'ads' && !preferredPageId)) {
      let webhookEventsOnly = previousConnectedAccounts.facebook?.pageId === selectedPage.id &&
        previousConnectedAccounts.facebook?.webhookEventsOnly === true;
      try {
        const { appId } = getMetaAppConfig(req);
        const existing = await readFacebookPageSubscription({ pageId: selectedPage.id, pageToken: selectedPage.access_token,
          appId, graphVersion: GRAPH_VERSION });
        // Newly subscribed Pages collect events only; established subscriptions
        // retain their existing reply behavior.
        if (!existing.appExists) webhookEventsOnly = true;
        // Do not change event types on an established legacy subscription;
        // those events can trigger automatic replies under its existing policy.
        mayUpdateFacebookSubscription = !existing.appExists || webhookEventsOnly;
      } catch (error) {
        const code = axios.isAxiosError(error) ? error.response?.data?.error?.code : undefined;
        console.warn('[meta] Page webhook subscription preflight failed', { userId: state.userId, code });
      }
      currentAccounts.facebook = {
        accessToken: selectedPage.access_token,
        userAccessToken,
        pageId: selectedPage.id,
        pageName: selectedPage.name ?? currentAccounts.facebook?.pageName,
        ...(webhookEventsOnly ? { webhookEventsOnly: true } : {}),
      };
      connectedPlatforms.push('facebook');
    }

    if (requestedPlatform === 'ads') {
      currentAccounts.metaAds = {
        ...(currentAccounts.metaAds ?? {}),
        connected: true,
        accessToken: userAccessToken,
        userAccessToken,
        grantedScopes: [...grantedPermissions],
        connectedAt: new Date().toISOString(),
      };
    }

    const instagramAccount = selectedPage.instagram_business_account;
    if (requestedPlatform === 'instagram' && !instagramAccount?.id) {
      throw new Error('No Instagram Business account is linked to the selected Facebook Page in Meta Business Suite.');
    }

    if ((requestedPlatform === 'instagram' || requestedPlatform === 'all') && instagramAccount?.id) {
      currentAccounts.instagram = {
        // Messenger API for Instagram uses the linked Page access token for
        // conversation reads/replies. Keep the Page ID alongside the IG ID so
        // inbox sync can address the correct Graph edge.
        accessToken: selectedPage.access_token,
        accountId: instagramAccount.id,
        pageId: selectedPage.id,
        username: instagramAccount.username ?? currentAccounts.instagram?.username,
      };
      connectedPlatforms.push('instagram');

      if (requestedPlatform === 'all') {
        const threadsProfile = await fetchThreadsProfile(userAccessToken, instagramAccount.id);
        if (threadsProfile?.id) {
          currentAccounts.threads = {
            accessToken: userAccessToken,
            accountId: threadsProfile.id,
            username: threadsProfile.username ?? currentAccounts.threads?.username,
          };
          connectedPlatforms.push('threads');
        }
      }
    }

    const newlyConnectedPlatforms = connectedPlatforms.filter(platform => !(previouslyConnectedAccounts as Record<string, unknown>)[platform]);
    if (newlyConnectedPlatforms.length) {
      const metering = await meterConnectionUsage(() => consumeUsage(
        resolveBillingScope(
          state.userId,
          typeof state.orgId === 'string' ? state.orgId : undefined,
          typeof state.email === 'string' ? state.email : userData.email ?? undefined,
        ),
        'connectedSocials',
        newlyConnectedPlatforms.length,
      ), isFirestoreResourceExhausted, supabaseFallbackService.isConfigured());
      if (metering === 'quota_unavailable') {
        console.warn('[meta] connection usage not recorded because Firestore quota is exhausted', { userId: state.userId });
      }
    }

    const updatedAccounts = Object.fromEntries(connectedPlatforms.map(platform => [platform, currentAccounts[platform]]));
    if (requestedPlatform === 'ads') updatedAccounts.metaAds = currentAccounts.metaAds;
    await persistSocialAccounts(state.userId, { email: userData.email ?? null, socialAccounts: updatedAccounts });

    if (connectedPlatforms.includes('facebook') && mayUpdateFacebookSubscription) {
      try {
        const { appId } = getMetaAppConfig(req);
        await supabaseFallbackService.enableFacebookPageEventsOnly(state.userId, selectedPage.id);
        await ensureFacebookPageSubscription({ pageId: selectedPage.id, pageToken: selectedPage.access_token,
          appId, graphVersion: GRAPH_VERSION, messagingGranted: grantedPermissions.has('pages_messaging') });
      } catch (error) {
        // Do not log axios errors: they can contain Page access tokens.
        const code = axios.isAxiosError(error) ? error.response?.data?.error?.code : undefined;
        console.warn('[meta] Page webhook subscription failed', { userId: state.userId, code });
      }
    }

    try {
      if (connectedPlatforms.length) await mergeAutopostPlatforms(state.userId, connectedPlatforms);
    } catch (error) {
      console.warn('[meta] autopost platform merge failed after successful credential save', {
        userId: state.userId,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const connectedChannels = [
      connectedPlatforms.includes('facebook') ? 'Facebook' : null,
      connectedPlatforms.includes('instagram') ? 'Instagram' : null,
      connectedPlatforms.includes('threads') ? 'Threads' : null,
    ]
      .filter(Boolean)
      .join(', ');

    res.redirect(303, oauthSuccessRedirect(
      requestedPlatform === 'ads' ? 'ads' : requestedPlatform === 'instagram' ? 'instagram' : 'facebook',
      state.returnUrl,
    ));
  } catch (error) {
    const metaStatus = axios.isAxiosError(error) ? error.response?.status : undefined;
    console.error('[meta] connection failed', { metaStatus, platform: state.platform });
    res
      .status(400)
      .send(
        renderCallbackHtml(
          'Meta connection failed',
          axios.isAxiosError(error) ? 'Meta could not complete authorization. Start the connection again from Dotti.'
            : (error as Error).message || 'Unable to complete the Meta connection flow.',
        ),
      );
  }
});

router.get('/integrations/instagram/callback', async (req, res) => {
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const stateParam = typeof req.query.state === 'string' ? req.query.state : '';
  const state = verifySignedState(stateParam);
  const deniedScopes = extractScopesFromPayload({ scope: req.query.denied_scopes });
  const callbackGrantedScopes = extractScopesFromPayload({ granted_scopes: req.query.granted_scopes, scope: req.query.scope });

  if (!code || !state) {
    res.status(400).send(renderCallbackHtml('Instagram connection failed', 'Invalid OAuth state or missing code.'));
    return;
  }

  let stage = 'validating Instagram permissions';

  try {
    // Only basic access is essential to establish an Instagram connection.
    // Other requested scopes enable individual features and may be denied or
    // omitted from an incomplete scope response without invalidating login.
    const requiredScopes = ['instagram_business_basic'];
    assertRequiredInstagramScopes(requiredScopes, callbackGrantedScopes, deniedScopes);

    stage = 'exchanging the OAuth code for a short-lived token';
    const shortLivedToken = await exchangeInstagramCodeForToken(req, code);
    if (!shortLivedToken.accessToken) {
      throw new Error('Missing short-lived Instagram token');
    }

    stage = 'exchanging the short-lived token for a long-lived token';
    const longLivedToken = await exchangeInstagramLongLivedToken(req, shortLivedToken.accessToken);
    const grantedScopes = new Set([
      ...Array.from(callbackGrantedScopes),
      ...Array.from(shortLivedToken.grantedScopes),
      ...Array.from(longLivedToken.grantedScopes),
    ]);
    assertRequiredInstagramScopes(requiredScopes, grantedScopes, deniedScopes);

    const accessToken = longLivedToken.accessToken;
    stage = 'loading the Instagram profile';
    const profile = await fetchInstagramMe(accessToken, longLivedToken.graphBaseUrl, longLivedToken.graphVersion);
    const accountId = profile.id ?? profile.user_id ?? shortLivedToken.userId;
    if (!accountId) {
      throw new Error('Unable to resolve Instagram professional account');
    }

    const userData = await loadStoredSocialAccounts(state.userId);
    const currentAccounts = { ...(userData.socialAccounts ?? {}) };
    const wasInstagramConnected = Boolean(currentAccounts.instagram);

    currentAccounts.instagram = {
      provider: 'instagram_login',
      graphBaseUrl: longLivedToken.graphBaseUrl ?? INSTAGRAM_GRAPH_BASE_URL,
      graphVersion: longLivedToken.graphVersion ?? INSTAGRAM_GRAPH_VERSION,
      accessToken,
      accountId: String(accountId),
      userId: profile.user_id ?? shortLivedToken.userId,
      username: profile.username ?? currentAccounts.instagram?.username,
      accountType: profile.account_type ?? currentAccounts.instagram?.accountType,
      mediaCount: typeof profile.media_count === 'number' ? profile.media_count : currentAccounts.instagram?.mediaCount,
      grantedScopes: Array.from(grantedScopes),
      deniedScopes: Array.from(deniedScopes),
      connectedAt: new Date().toISOString(),
    };

    if (!wasInstagramConnected) {
      try {
        await consumeUsage(
          resolveBillingScope(
            state.userId,
            typeof state.orgId === 'string' ? state.orgId : undefined,
            typeof state.email === 'string' ? state.email : userData.email ?? undefined,
          ),
          'connectedSocials',
          1,
        );
      } catch (error) {
        if (!isFirestoreResourceExhausted(error)) throw error;
        console.warn('[instagram] usage metering skipped because Firestore quota is exhausted; connection will continue', {
          userId: state.userId,
        });
      }
    }

    await persistSocialAccounts(state.userId, { email: userData.email ?? null, socialAccounts: currentAccounts });
    try {
      await mergeAutopostPlatforms(state.userId, ['instagram']);
    } catch (error) {
      console.warn('[instagram] autopost platform merge failed after successful credential save', {
        userId: state.userId,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    res.redirect(303, oauthSuccessRedirect('instagram', state.returnUrl));
  } catch (error) {
    const message = `${stage}: ${formatProviderError(error, 'Instagram')}`;
    console.error('[instagram] connection failed', { message });
    res
      .status(400)
      .send(
        renderCallbackHtml(
          'Instagram connection failed',
          message || 'Unable to complete the Instagram connection flow.',
        ),
      );
  }
});

router.get('/integrations/threads/callback', async (req, res) => {
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const stateParam = typeof req.query.state === 'string' ? req.query.state : '';
  const state = verifySignedState(stateParam);
  const deniedScopes = extractScopesFromPayload({ denied_scopes: req.query.denied_scopes });
  const callbackGrantedScopes = extractScopesFromPayload({ granted_scopes: req.query.granted_scopes, scope: req.query.scope });

  if (!code || !state) {
    res.status(400).send(renderCallbackHtml('Threads connection failed', 'Invalid OAuth state or missing code.'));
    return;
  }

  try {
    const requiredScopes = getThreadsScopes(state.userId);
    assertRequiredThreadsScopes(requiredScopes, callbackGrantedScopes, deniedScopes);

    const shortLivedToken = await exchangeThreadsCodeForToken(req, code);
    if (!shortLivedToken.accessToken) {
      throw new Error('Missing short-lived Threads token');
    }

    const longLivedToken = await exchangeThreadsLongLivedToken(req, shortLivedToken.accessToken);
    const grantedScopes = new Set([
      ...Array.from(callbackGrantedScopes),
      ...Array.from(shortLivedToken.grantedScopes),
      ...Array.from(longLivedToken.grantedScopes),
    ]);
    assertRequiredThreadsScopes(requiredScopes, grantedScopes, deniedScopes);

    const accessToken = longLivedToken.accessToken;
    const profile = await fetchThreadsMe(accessToken);
    if (!profile.id) {
      throw new Error('Unable to resolve Threads profile');
    }

    const userData = await loadStoredSocialAccounts(state.userId);
    const currentAccounts = { ...(userData.socialAccounts ?? {}) };
    const wasThreadsConnected = Boolean(currentAccounts.threads);

    currentAccounts.threads = {
      accessToken,
      accountId: profile.id,
      username: profile.username ?? currentAccounts.threads?.username,
    };

    if (!wasThreadsConnected) {
      try {
        await consumeUsage(
          resolveBillingScope(
            state.userId,
            typeof state.orgId === 'string' ? state.orgId : undefined,
            typeof state.email === 'string' ? state.email : userData.email ?? undefined,
          ),
          'connectedSocials',
          1,
        );
      } catch (error) {
        if (!isFirestoreResourceExhausted(error)) throw error;
        console.warn('[threads] usage metering skipped because Firestore quota is exhausted; connection will continue', {
          userId: state.userId,
        });
      }
    }

    await persistSocialAccounts(state.userId, { email: userData.email ?? null, socialAccounts: { threads: currentAccounts.threads } });
    try {
      await mergeAutopostPlatforms(state.userId, ['threads']);
    } catch (error) {
      console.warn('[threads] autopost platform merge failed after successful credential save', {
        userId: state.userId,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    res.redirect(303, oauthSuccessRedirect('threads', state.returnUrl));
  } catch (error) {
    const status = axios.isAxiosError(error) ? error.response?.status : undefined;
    const code = axios.isAxiosError(error) ? error.response?.data?.error?.code : undefined;
    console.warn('[threads] connection failed', { status, code: typeof code === 'number' ? code : undefined });
    const missingPermissions = error instanceof Error && /^Threads did not grant required permissions: [a-z_, ]+$/.test(error.message);
    const message = status === 429
      ? 'Threads is temporarily limiting connection requests. Wait before starting a fresh connection from Social Integrations.'
      : missingPermissions ? error.message : 'Unable to complete the Threads connection. Start a fresh connection from Social Integrations.';
    res
      .status(status === 429 ? 429 : 400)
      .send(renderCallbackHtml('Threads connection failed', message));
  }
});

export default router;
