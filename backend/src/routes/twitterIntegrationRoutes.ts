import { Router, Request, Response } from 'express';
import admin from 'firebase-admin';
import createHttpError from 'http-errors';
import { TwitterApi } from 'twitter-api-v2';
import { requireFirebase, requireFirebaseForm, AuthedRequest } from '../middleware/firebaseAuth';
import { firestore } from '../db/firestore';
import { consumeUsage, isFirestoreResourceExhausted, resolveBillingScope } from '../services/billing/billingService';
import { supabaseFallbackService } from '../services/supabaseFallbackService';
import { oauthSuccessRedirect, sanitizeOAuthReturnUrl } from '../utils/oauthRedirect';
import { meterConnectionUsage } from '../utils/connectionUsage';
import { createTwitterOAuthUrl, twitterCodeVerifier, twitterOAuthConfig, twitterOAuthScopes, verifyTwitterOAuthState } from '../services/twitterOAuthService';

const router = Router();

const CALLBACK_PATH = '/integrations/twitter/callback';
const REQUEST_COLLECTION = 'twitterOAuthRequests';

const normalizeBaseUrl = (value: string) => value.replace(/\/+$/, '');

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
const computeConnectUrl = (req: Request) => `${getBaseUrl(req)}/integrations/twitter/connect`;
const redirectUri = (req: Request) => process.env.TWITTER_REDIRECT_URI?.trim() || process.env.X_REDIRECT_URI?.trim() || computeRedirectUri(req);
const missingConfig = 'X connection is not configured for Dotti. Please contact support.';

const getAppConfig = () => {
  const appKey = process.env.TWITTER_API_KEY ?? process.env.TWITTER_CONSUMER_KEY ?? '';
  const appSecret = process.env.TWITTER_API_SECRET ?? process.env.TWITTER_CONSUMER_SECRET ?? '';
  if (!appKey || !appSecret) {
    throw createHttpError(503, missingConfig);
  }
  return { appKey, appSecret };
};

const getClient = () => {
  const { appKey, appSecret } = getAppConfig();
  return new TwitterApi({ appKey, appSecret });
};

const buildOAuthUrl = async (req: Request, userId: string, orgId?: string | null, email?: string | null, returnUrl?: unknown) => {
  const callbackUrl = redirectUri(req);
  const oauth = twitterOAuthConfig();
  if (oauth) {
    if (!supabaseFallbackService.isConfigured()) throw createHttpError(503, 'Dotti cannot save X connections right now.');
    return createTwitterOAuthUrl(oauth, userId, callbackUrl, orgId, returnUrl);
  }
  const result = await getClient().generateAuthLink(callbackUrl, { linkMode: 'authorize' });
  await firestore.collection(REQUEST_COLLECTION).doc(result.oauth_token).set({
    userId,
    orgId: orgId || null,
    email: email || null,
    oauthToken: result.oauth_token,
    oauthTokenSecret: result.oauth_token_secret,
    callbackUrl,
    returnUrl: sanitizeOAuthReturnUrl(returnUrl) ?? null,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  return result.url;
};

router.get('/integrations/twitter/config', requireFirebase, async (req, res, next) => {
  try {
    const configuredRedirectUri = process.env.TWITTER_REDIRECT_URI ?? process.env.X_REDIRECT_URI ?? '';
    res.json({
      appKeyConfigured: Boolean(process.env.TWITTER_API_KEY ?? process.env.TWITTER_CONSUMER_KEY),
      appSecretConfigured: Boolean(process.env.TWITTER_API_SECRET ?? process.env.TWITTER_CONSUMER_SECRET),
      oauth2Configured: Boolean(twitterOAuthConfig()),
      redirectUri: configuredRedirectUri || computeRedirectUri(req),
      computedRedirectUri: computeRedirectUri(req),
      configuredRedirectUri: configuredRedirectUri || null,
      callbackPath: CALLBACK_PATH,
      connectUrl: computeConnectUrl(req),
    });
  } catch (error) {
    next(error);
  }
});

router.get('/integrations/twitter/connect', requireFirebase, async (req, res, next) => {
  try {
    const authUser = (req as AuthedRequest).authUser;
    const userId = authUser?.uid;
    if (!userId) throw createHttpError(401, 'Unauthorized');
    res.redirect(await buildOAuthUrl(req, userId, req.header('x-org-id'), authUser?.email, req.query.returnUrl));
  } catch (error) {
    next(error);
  }
});

router.post('/integrations/twitter/start', requireFirebaseForm, async (req, res, next) => {
  try {
    const authUser = (req as AuthedRequest).authUser;
    if (!authUser?.uid) throw createHttpError(401, 'Unauthorized');
    const orgId = typeof req.body?.orgId === 'string' ? req.body.orgId : null;
    res.redirect(303, await buildOAuthUrl(req, authUser.uid, orgId, authUser.email, req.body?.returnUrl));
  } catch (error) {
    if (createHttpError.isHttpError(error) && error.status === 503) {
      res.status(503).send(renderCallbackHtml('X connection unavailable', error.message));
      return;
    }
    next(error);
  }
});

router.get('/integrations/twitter/connect-url', requireFirebase, async (req, res, next) => {
  try {
    const authUser = (req as AuthedRequest).authUser;
    const userId = authUser?.uid;
    if (!userId) throw createHttpError(401, 'Unauthorized');
    res.json({ url: await buildOAuthUrl(req, userId, req.header('x-org-id'), authUser?.email, req.query.returnUrl) });
  } catch (error) {
    next(error);
  }
});

const finishOAuth2 = async (req: Request, res: Response) => {
  const client = twitterOAuthConfig();
  const callbackUrl = redirectUri(req);
  const rawState = typeof req.query.state === 'string' ? req.query.state : '';
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const state = client && verifyTwitterOAuthState(rawState, client.clientSecret, callbackUrl);
  const fail = (status: number, text: string) => res.status(status).send(renderCallbackHtml('X connection failed', text));
  if (!client) return fail(503, missingConfig);
  if (!state) return fail(400, 'The secure X connection expired or was invalid. Return to Dotti and try again.');
  if (!code || req.query.error) return fail(400, 'X authorization was not completed. Return to Dotti and try again.');

  let login: Awaited<ReturnType<TwitterApi['loginWithOAuth2']>>;
  let profile: Awaited<ReturnType<TwitterApi['v2']['me']>>;
  try {
    login = await new TwitterApi(client).loginWithOAuth2({ code,
      redirectUri: callbackUrl, codeVerifier: twitterCodeVerifier(rawState, client.clientSecret) });
    if (!login.refreshToken || !twitterOAuthScopes.every(scope => login.scope.includes(scope))) {
      return fail(403, 'Grant the requested X posting and offline access permissions, then try again.');
    }
    profile = await login.client.v2.me();
    if (!profile.data?.id || !profile.data?.username) return fail(502, 'Dotti could not identify the X account. Try connecting again.');
  } catch (error) {
    console.warn('[twitter] OAuth 2.0 authorization or profile request failed', { status: (error as { code?: number })?.code });
    return fail(502, 'X could not finish authorization. Try connecting again.');
  }

  try {
    const existing = await supabaseFallbackService.getSocialAccounts(state.userId);
    if (!existing?.socialAccounts?.twitter) {
      const orgId = typeof state.orgId === 'string' ? state.orgId : undefined;
      await meterConnectionUsage(
        () => consumeUsage(resolveBillingScope(state.userId, orgId, existing?.email ?? undefined), 'connectedSocials', 1),
        isFirestoreResourceExhausted, supabaseFallbackService.isConfigured(),
      );
    }
    await supabaseFallbackService.upsertSocialAccount(state.userId, 'twitter', {
      oauthVersion: '2.0', ownerId: state.userId, accessToken: login.accessToken, refreshToken: login.refreshToken,
      accessTokenExpiresAt: Date.now() + login.expiresIn * 1000, scope: login.scope,
      username: profile.data.username, userId: profile.data.id, connectedAt: new Date().toISOString(),
    });
  } catch (error) {
    if ((error as { status?: number })?.status === 402) return fail(402, 'Your plan has reached its connected account limit.');
    console.warn('[twitter] OAuth 2.0 connection could not be saved');
    return fail(503, 'X authorized Dotti, but Dotti could not save the connection. Try again shortly.');
  }
  res.redirect(303, oauthSuccessRedirect('twitter', typeof state.returnUrl === 'string' ? state.returnUrl : undefined));
};

router.get('/integrations/twitter/callback', async (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  if (req.query.state || req.query.code || req.query.error) return finishOAuth2(req, res);
  const oauthToken = typeof req.query.oauth_token === 'string' ? req.query.oauth_token : '';
  const oauthVerifier = typeof req.query.oauth_verifier === 'string' ? req.query.oauth_verifier : '';
  if (!oauthToken || !oauthVerifier) {
    res.status(400).send(renderCallbackHtml('X connection failed', 'Missing OAuth token or verifier.'));
    return;
  }

  const requestRef = firestore.collection(REQUEST_COLLECTION).doc(oauthToken);
  const requestSnap = await requestRef.get();
  if (!requestSnap.exists) {
    res.status(400).send(renderCallbackHtml('X connection failed', 'OAuth request expired or was not found.'));
    return;
  }
  const requestData = requestSnap.data() as { userId?: string; orgId?: string | null; email?: string | null; oauthTokenSecret?: string; returnUrl?: string | null } | undefined;
  if (!requestData?.userId || !requestData.oauthTokenSecret) {
    res.status(400).send(renderCallbackHtml('X connection failed', 'OAuth request is incomplete.'));
    return;
  }

  try {
    const client = new TwitterApi({
      ...getAppConfig(),
      accessToken: oauthToken,
      accessSecret: requestData.oauthTokenSecret,
    });
    const login = await client.login(oauthVerifier);
    const verified = await login.client.v2.me();
    const existingSnap = await firestore.collection('users').doc(requestData.userId).get();
    const existingData = existingSnap.exists ? existingSnap.data() : {};
    if (!existingData?.socialAccounts?.twitter) {
      await consumeUsage(
        resolveBillingScope(
          requestData.userId,
          requestData.orgId || undefined,
          requestData.email || (typeof existingData?.email === 'string' ? existingData.email : undefined),
        ),
        'connectedSocials',
        1,
      );
    }
    await firestore.collection('users').doc(requestData.userId).set(
      {
        socialAccounts: {
          twitter: {
            accessToken: login.accessToken,
            accessSecret: login.accessSecret,
            username: verified.data?.username ?? null,
            userId: verified.data?.id ?? null,
            connectedAt: admin.firestore.FieldValue.serverTimestamp(),
          },
        },
      },
      { merge: true },
    );
    await requestRef.delete();
  } catch (error) {
    console.warn('[twitter] legacy OAuth callback failed', { firestoreQuota: isFirestoreResourceExhausted(error) });
    res.status(400).send(renderCallbackHtml('X connection failed', 'Unable to finish X authorization.'));
    return;
  }

  res.redirect(303, oauthSuccessRedirect('twitter', requestData.returnUrl));
});

const renderCallbackHtml = (title: string, message: string) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(title)}</title>
    <style>
      body { font-family: Arial, sans-serif; background:#0b0b13; color:#f4f4f8; display:flex; align-items:center; justify-content:center; min-height:100vh; margin:0; }
      .card { background:#161623; padding:32px; border-radius:16px; max-width:480px; border:1px solid #2b2b3d; }
      h1 { font-size:20px; margin:0 0 12px 0; }
      p { margin:0; color:#c7c7d8; line-height:1.5; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>${escapeHtml(title)}</h1>
      <p>${escapeHtml(message)}</p>
    </div>
  </body>
</html>`;

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, char => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      case "'":
        return '&#039;';
      default:
        return char;
    }
  });

export default router;
