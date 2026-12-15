import { Router } from 'express';
import axios from 'axios';
import admin from 'firebase-admin';
import {
  generateReply,
  generateDirectMessageReply,
  replyToFacebookComment,
  replyToInstagramComment,
  replyToInstagramMessage,
  replyToFacebookMessage,
  likeInstagramComment,
  likeFacebookComment,
} from '../services/autoReplyService.js';
import { getInstagramAutoResponseEnabledForAccount } from '../services/instagramInboxService';
import { incrementEngagementAnalytics, incrementInboundAnalytics } from '../services/analyticsService.js';
import {
  getBwinAccountClosureMessage,
  getBwinAccountClosureState,
  isBwinAccountClosureActive,
} from '../services/bwinAccountClosureService.js';
import fs from 'fs';
import path from 'path';
import { firestore } from '../db/firestore.js';
import {
  isOptOutText,
  recordOptOutIfRequested,
  recordOutreachOptIn,
} from '../services/outreachConsentService.js';
import {
  buildCommentToDmMessage,
  buildCommentToDmPublicReply,
  isCommentToDmTrigger,
} from '../services/commentToDmService.js';
import { supabaseFallbackService } from '../services/supabaseFallbackService.js';
import { verifyMetaWebhookSignature } from '../utils/metaWebhookSignature';
import { isInMessengerReplyWindow, storeFacebookPageEvents, type FacebookPageMessage } from '../services/facebookPageWebhook';
import { replyWithDeadline } from '../services/replyWithDeadline';
import { isCarmarketOwner } from '../services/carmarketDmReply';
import { routesToDottiInstagramCommentPoller } from '../services/dottiInstagramCommentService';
import { DOTT_ENERGY_OWNER_ID, DOTT_ENERGY_INSTAGRAM_ID, DOTT_ENERGY_PAGE_ID, dottEnergyRepliesSince } from '../services/dottEnergyReplyScope';
import { replyToDottEnergyPageComment } from '../services/dottEnergyReplyService';
import { ngogoRepliesSince, NGOGO_REPLY_INSTAGRAM_ID, NGOGO_REPLY_INSTAGRAM_PROFESSIONAL_ID, NGOGO_REPLY_OWNER_ID, NGOGO_REPLY_PAGE_ID, replyToNgogoPageComment, sendNgogoDirectMessage } from '../services/ngogoReplyService';

const router = Router();
const verifyToken = process.env.META_VERIFY_TOKEN ?? process.env.VERIFY_TOKEN;
const igBusinessId = process.env.INSTAGRAM_BUSINESS_ID;
const pageId = process.env.FACEBOOK_PAGE_ID;
const logFile = path.join(process.cwd(), 'meta-webhook.log');
const SUPABASE_URL = (process.env.SUPABASE_URL ?? '').trim().replace(/\/$/, '');
const SUPABASE_SERVICE_ROLE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY ?? '').trim();
const WORKER_CONFIG_BUCKET = 'worker-config';
const CONTEXT_CACHE_TTL_MS = 60 * 1000;
const KNOWN_FALLBACK_CONTEXTS = [
  { userId: '1zvY9nNyXMcfxdPQEyx0bIdK7r53', objectName: 'bwin-meta-accounts.json' },
  { userId: 'HAo6YtFvhKgSySa8EoERKYYq2IV2', objectName: 'dott-main-meta-accounts.json' },
  { userId: 'cMPZQccGggbhZe9dbvtxFmBehP02', objectName: 'aux-wellness-meta-accounts.json' },
] as const;

async function replyToOptedInPageMessage(event: FacebookPageMessage) {
  let replyConfirmed = false;
  try {
    if (isOptOutText(event.message)) {
      await recordOptOutIfRequested({ platform: 'facebook', ownerId: event.ownerId, recipientId: event.senderId, text: event.message });
      return;
    }
    const stored = await supabaseFallbackService.getSocialAccounts(event.ownerId, { includePrivate: true });
    const page = stored?.socialAccounts?.facebook as { pageId?: string; pageName?: string; accessToken?: string } | undefined;
    if (page?.pageId !== event.pageId || !page.accessToken) throw new Error('Page credential unavailable');
    const fallback = `Thanks for contacting ${page.pageName || 'us'}! Please share a few details so our team can help.`;
    const generated = generateDirectMessageReply(event.message, 'facebook', event.ownerId, { pageId: event.pageId }, {
      senderId: event.senderId, storageId: event.id,
    });
    const ngogo = event.ownerId === NGOGO_REPLY_OWNER_ID && event.pageId === NGOGO_REPLY_PAGE_ID && Boolean(ngogoRepliesSince());
    const reply = isCarmarketOwner(event.ownerId) || event.ownerId === DOTT_ENERGY_OWNER_ID || ngogo
      ? await generated : await replyWithDeadline(generated, fallback, 4000);
    const binding = await supabaseFallbackService.findFacebookPageBinding(event.pageId);
    if (!binding?.messengerAutoReplySince || binding.userId !== event.ownerId ||
      event.timestamp < binding.messengerAutoReplySince || !isInMessengerReplyWindow(event.timestamp)) return;
    const version = process.env.META_GRAPH_VERSION ?? 'v25.0';
    const formatted = `Automated reply · ${reply.trim() || fallback}`.slice(0, 2000);
    const send = async (text: string) => {
      const { data } = await axios.post(
        `https://graph.facebook.com/${encodeURIComponent(version)}/${encodeURIComponent(event.pageId)}/messages`,
        { recipient: { id: event.senderId }, messaging_type: 'RESPONSE', message: { text } },
        { headers: { Authorization: `Bearer ${page.accessToken}` }, timeout: 8000 },
      );
      if (!data?.message_id) throw new Error('Missing Messenger send receipt');
      replyConfirmed = true;
    };
    let text = formatted;
    if (ngogo) text = await sendNgogoDirectMessage('facebook', event.senderId, formatted, send);
    else await send(formatted);
    await supabaseFallbackService.updateInboundMessage(event.id, { status: 'sent', reply: text, error: null });
  } catch (error) {
    if (replyConfirmed) {
      console.warn('[meta-webhook] Messenger acknowledged the reply, but the inbox receipt could not be saved');
      return;
    }
    const status = axios.isAxiosError(error) ? error.response?.status : undefined;
    const code = axios.isAxiosError(error) ? error.response?.data?.error?.code : undefined;
    console.warn('[meta-webhook] Messenger reply could not be confirmed', { status, code });
    await supabaseFallbackService.updateInboundMessage(event.id, {
      status: 'failed',
      error: status ? `Messenger request failed (HTTP ${status})` : 'Messenger reply could not be confirmed',
    }).catch(() => console.warn('[meta-webhook] Messenger status could not be saved'));
  }
}
const KNOWN_META_ACCOUNTS = [
  {
    userId: 'HAo6YtFvhKgSySa8EoERKYYq2IV2',
    pageId: '1120716914467835',
    instagramAccountId: '17841448754415534',
    pageTokenEnv: 'DOTT_MAIN_FACEBOOK_PAGE_TOKEN',
  },
  {
    userId: 'cMPZQccGggbhZe9dbvtxFmBehP02',
    pageId: '1371096759416007',
    instagramAccountId: '17841420336656466',
    pageTokenEnv: 'AUXWELLNESS_FACEBOOK_PAGE_TOKEN',
  },
  {
    userId: 'tCE1FQ1cOFgdupOXP23mPUMQRAz1',
    pageId: '1114686181730831',
    instagramAccountId: '17841437471047291',
    pageTokenEnv: 'SHECARE_FACEBOOK_PAGE_TOKEN',
  },
  {
    userId: '80bYIeiuukNFtUvXTUobXmfC7pu1',
    pageId: '1158550557346330',
    instagramAccountId: '17841426388091930',
    pageTokenEnv: 'DOTT_HR_FACEBOOK_PAGE_TOKEN',
  },
  {
    userId: 'LVR7p3WzdFM51ds92Kacf6S40og2',
    pageId: '1165009866702868',
    pageTokenEnv: 'DOTTENERGY_FACEBOOK_PAGE_TOKEN',
  },
  {
    userId: 'acmVetCcOiTHeGk5D7eDYieamDF3',
    pageId: '1191892417341226',
    instagramAccountId: '17841414110816982',
    pageTokenEnv: 'CARMARKETPLACE_FACEBOOK_PAGE_TOKEN',
  },
  {
    userId: 'D1iNgjLKNRaQhH35M0NmGfw1LVD2',
    pageId: '1254924081027995',
    instagramAccountId: '17841448080672466',
    pageTokenEnv: 'STAYSPHERE_FACEBOOK_PAGE_TOKEN',
  },
  {
    userId: 'vzdH1DnfFLVjlY8bBgC26WACmmw2',
    pageId: '1121885391014110',
    instagramAccountId: '17841412643148539',
    pageTokenEnv: 'GAMERS44LIFE_FACEBOOK_PAGE_TOKEN',
  },
] as const;

type SocialAccount = {
  accessToken?: string;
  accountId?: string;
  pageId?: string;
};

type AccountContext = {
  userId?: string;
  orgId?: string;
  accessToken?: string;
  accountId?: string;
  pageId?: string;
};

type WorkerConfigPayload = {
  facebook?: SocialAccount & { pageName?: string };
  instagram?: SocialAccount & { username?: string };
};

const workerConfigCache = new Map<string, { value: WorkerConfigPayload | null; fetchedAt: number }>();

const hasSupabaseConfig = () => Boolean(SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY);

const getWorkerConfig = async (objectName: string): Promise<WorkerConfigPayload | null> => {
  if (!hasSupabaseConfig()) return null;
  const now = Date.now();
  const cached = workerConfigCache.get(objectName);
  if (cached && now - cached.fetchedAt < CONTEXT_CACHE_TTL_MS) {
    return cached.value;
  }
  try {
    const response = await axios.get(
      `${SUPABASE_URL}/storage/v1/object/authenticated/${WORKER_CONFIG_BUCKET}/${objectName}`,
      {
        headers: {
          apikey: SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        },
        timeout: 30000,
      },
    );
    const value = (response.data as WorkerConfigPayload | undefined) ?? null;
    workerConfigCache.set(objectName, { value, fetchedAt: now });
    return value;
  } catch (error) {
    console.warn('[meta-webhook] failed to read Supabase worker config', objectName, (error as Error).message);
    workerConfigCache.set(objectName, { value: null, fetchedAt: now });
    return null;
  }
};

const resolvePlatformContextFromSupabase = async (
  platform: 'instagram' | 'facebook',
  entryId?: string,
): Promise<AccountContext | null> => {
  if (!entryId || !hasSupabaseConfig()) return null;
  const field = platform === 'instagram' ? 'accountId' : 'pageId';
  for (const candidate of KNOWN_FALLBACK_CONTEXTS) {
    const payload = await getWorkerConfig(candidate.objectName);
    const account = payload?.[platform];
    if (!account || account[field] !== entryId) continue;
    return {
      userId: candidate.userId,
      orgId: candidate.userId,
      accessToken: account.accessToken,
      accountId: account.accountId,
      pageId: account.pageId,
    };
  }
  return null;
};

const resolveKnownMetaContext = async (
  platform: 'instagram' | 'facebook',
  entryId?: string,
): Promise<AccountContext | null> => {
  if (!entryId) return null;
  const known = KNOWN_META_ACCOUNTS.find(account =>
    platform === 'facebook' ? account.pageId === entryId : account.instagramAccountId === entryId,
  );
  if (!known) return null;
  const knownPageToken = (process.env[known.pageTokenEnv] ?? '').trim();
  if (knownPageToken) {
    return {
      userId: known.userId,
      orgId: known.userId,
      accessToken: knownPageToken,
      accountId: known.instagramAccountId,
      pageId: known.pageId,
    };
  }

  const rootToken = (
    process.env.META_GRAPH_TOKEN ??
    process.env.CLIENT_META_USER_TOKEN ??
    process.env.FACEBOOK_PAGE_TOKEN ??
    process.env.INSTAGRAM_ACCESS_TOKEN ??
    ''
  ).trim();
  if (!rootToken) {
    return {
      userId: known.userId,
      orgId: known.userId,
      accountId: known.instagramAccountId,
      pageId: known.pageId,
    };
  }

  try {
    const response = await axios.get(`https://graph.facebook.com/${process.env.META_GRAPH_VERSION ?? 'v23.0'}/${known.pageId}`, {
      params: {
        fields: 'id,name,access_token,instagram_business_account{id,username}',
        access_token: rootToken,
      },
      timeout: 30000,
    });
    const pageToken = String(response.data?.access_token || '').trim();
    const instagramId = String(response.data?.instagram_business_account?.id || known.instagramAccountId);
    return {
      userId: known.userId,
      orgId: known.userId,
      accessToken: pageToken || rootToken,
      accountId: instagramId,
      pageId: known.pageId,
    };
  } catch (error) {
    console.warn('[meta-webhook] known Meta context fallback token lookup failed', (error as Error).message);
    return {
      userId: known.userId,
      orgId: known.userId,
      accessToken: rootToken,
      accountId: known.instagramAccountId,
      pageId: known.pageId,
    };
  }
};

const resolvePlatformContext = async (platform: 'instagram' | 'facebook', entryId?: string): Promise<AccountContext | null> => {
  if (!entryId) return null;
  const field = platform === 'instagram' ? 'accountId' : 'pageId';
  try {
    const snap = await firestore
      .collection('users')
      .where(`socialAccounts.${platform}.${field}`, '==', entryId)
      .limit(1)
      .get();
    if (!snap.empty) {
      const doc = snap.docs[0];
      const data = doc.data() as { orgId?: string; socialAccounts?: Record<string, SocialAccount> };
      const account = data.socialAccounts?.[platform] ?? {};
      return {
        userId: doc.id,
        orgId: data.orgId,
        accessToken: account.accessToken,
        accountId: account.accountId,
        pageId: account.pageId,
      };
    }
  } catch (error) {
    console.warn('[meta-webhook] failed to resolve user context', (error as Error).message);
  }
  return (await resolvePlatformContextFromSupabase(platform, entryId)) ?? resolveKnownMetaContext(platform, entryId);
};

const buildDedupeKey = (platform: 'instagram' | 'facebook', type: 'comment' | 'dm', id?: string) => {
  if (!id) return undefined;
  return `${platform}_${type}_${id}`;
};

const isAlreadyExistsError = (error: unknown) => {
  const err = error as { code?: number | string; message?: string };
  return err.code === 6 || err.code === 'already-exists' || err.message?.includes('ALREADY_EXISTS') === true;
};

const timestampToMs = (value: unknown) => {
  if (!value) return null;
  if (typeof value === 'number') return value;
  const maybe = value as { toMillis?: () => number; toDate?: () => Date };
  if (typeof maybe.toMillis === 'function') return maybe.toMillis();
  if (typeof maybe.toDate === 'function') return maybe.toDate().getTime();
  return null;
};

const shouldSkipExistingReply = (existing?: admin.firestore.DocumentData | null) => {
  if (!existing) return false;
  const status = existing.replyStatus as string | undefined;
  if (status === 'sent' || status === 'pending') return true;
  if (status !== 'failed') return false;
  const retryDelayMs = Math.max(Number(process.env.META_COMMENT_RETRY_DELAY_MS ?? 300000), 0);
  if (!retryDelayMs) return false;
  const replyAtMs = timestampToMs(existing.replyAt);
  if (!replyAtMs) return true;
  return Date.now() - replyAtMs < retryDelayMs;
};

const logEvent = (message: string, payload?: unknown) => {
  const line = `[${new Date().toISOString()}] ${message} ${payload ? JSON.stringify(payload).slice(0, 2000) : ''}\n`;
  console.info(line.trim());
  try {
    fs.appendFileSync(logFile, line);
  } catch {
    // ignore file logging failures
  }
};

const saveInbound = async (event: {
  platform: 'instagram' | 'facebook';
  type: 'comment' | 'dm';
  senderId?: string;
  text?: string;
  commentId?: string;
  accountId?: string;
  ownerId?: string;
  scopeId?: string;
  raw?: unknown;
}) => {
  try {
    await recordOutreachOptIn({
      platform: event.platform,
      recipientId: event.senderId,
      ownerId: event.ownerId,
      source: event.type,
      text: event.text,
      metadata: event.commentId ? { commentId: event.commentId } : undefined,
    }).catch(error => console.warn('Failed to record outreach opt-in', (error as Error).message));
    await recordOptOutIfRequested({
      platform: event.platform,
      recipientId: event.senderId,
      ownerId: event.ownerId,
      text: event.text,
    }).catch(error => console.warn('Failed to record outreach opt-out', (error as Error).message));
    let docRef: admin.firestore.DocumentReference<admin.firestore.DocumentData> | null = null;
    try {
      docRef = await firestore.collection('messages').add({
        ...event,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        replyStatus: 'pending',
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    } catch (error) {
      console.warn('Failed to persist inbound message in Firestore; using Supabase inbox', (error as Error).message);
    }
    const rawId = event.raw && typeof event.raw === 'object' ? String((event.raw as any).id ?? '') : '';
    const storageId = rawId || event.commentId || `${event.platform}_${event.type}_${event.senderId ?? 'unknown'}_${Date.now()}`;
    await supabaseFallbackService.addInboundMessage({
      id: storageId,
      channel: event.platform,
      senderId: String(event.senderId ?? 'unknown'),
      message: event.text ?? null,
      messageType: event.type,
      status: 'pending',
      receivedAt: new Date().toISOString(),
      payload: { ownerId: event.ownerId, scopeId: event.scopeId, accountId: event.accountId, raw: event.raw },
    }).catch(error => console.warn('Failed to persist inbound message in Supabase', (error as Error).message));
    const analyticsScope = event.scopeId ? { scopeId: event.scopeId } : undefined;
    try {
      if (event.type === 'dm') {
        await incrementInboundAnalytics({ messages: 1 }, analyticsScope);
      } else {
        await incrementEngagementAnalytics({ commentsDetected: 1 }, analyticsScope);
      }
    } catch (error) {
      console.warn('Failed to update analytics for inbound event', (error as Error).message);
    }
    return docRef;
  } catch (err) {
    console.warn('Failed to persist inbound webhook event', (err as Error).message);
    return null;
  }
};

const reserveInbound = async (event: {
  platform: 'instagram' | 'facebook';
  type: 'comment';
  senderId?: string;
  text?: string;
  commentId?: string;
  ownerId?: string;
  scopeId?: string;
  raw?: unknown;
}) => {
  const dedupeKey = buildDedupeKey(event.platform, event.type, event.commentId);
  if (!dedupeKey) {
    const ref = await saveInbound(event);
    return { ref, shouldProcess: true };
  }
  try {
    const ref = firestore.collection('messages').doc(dedupeKey);
    await recordOutreachOptIn({
      platform: event.platform,
      recipientId: event.senderId,
      ownerId: event.ownerId,
      source: event.type,
      text: event.text,
      metadata: event.commentId ? { commentId: event.commentId } : undefined,
    }).catch(error => console.warn('Failed to record outreach opt-in', (error as Error).message));
    await recordOptOutIfRequested({
      platform: event.platform,
      recipientId: event.senderId,
      ownerId: event.ownerId,
      text: event.text,
    }).catch(error => console.warn('Failed to record outreach opt-out', (error as Error).message));
    const payload = {
      ...event,
      replyStatus: 'pending',
      dedupeKey,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    await ref.create(payload);
    return { ref, shouldProcess: true };
  } catch (error) {
    try {
      if (!isAlreadyExistsError(error)) throw error;
      const ref = firestore.collection('messages').doc(dedupeKey);
      const snap = await ref.get();
      const existing = snap.exists ? snap.data() : null;
      if (shouldSkipExistingReply(existing)) {
        return { ref, shouldProcess: false };
      }
      await ref.set(
        {
          ...event,
          replyStatus: 'pending',
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
      return { ref, shouldProcess: true };
    } catch (innerError) {
      console.warn('[meta-webhook] inbound reservation fallback', (innerError as Error).message);
      return { ref: null, shouldProcess: true };
    }
  }
};

const updateReplyStatus = async (
  ref: admin.firestore.DocumentReference<admin.firestore.DocumentData> | null,
  status: 'sent' | 'failed' | 'disabled',
  error?: string,
) => {
  if (!ref) return;
  const update: Record<string, unknown> = {
    replyStatus: status,
    replyAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  if (error) {
    update.replyError = error;
  }
  try {
    await ref.update(update);
  } catch (err) {
    console.warn('Failed to update reply status', (err as Error).message);
  }
};

router.get('/meta/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === verifyToken) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

router.post('/meta/webhook', async (req, res) => {
  try {
    const body = req.body;
    if (body?.object === 'instagram' && Array.isArray(body.entry)) {
      const isNgogo = (entry: { id?: string } | null) =>
        [NGOGO_REPLY_INSTAGRAM_ID, NGOGO_REPLY_INSTAGRAM_PROFESSIONAL_ID].includes(String(entry?.id ?? ''));
      if (body.entry.some(isNgogo)) {
        const raw = (req as typeof req & { metaWebhookRawBody?: Buffer }).metaWebhookRawBody;
        const signature = req.header('x-hub-signature-256');
        const secrets = [process.env.META_APP_SECRET, process.env.FACEBOOK_APP_SECRET, process.env.INSTAGRAM_APP_SECRET, process.env.INSTAGRAM_CLIENT_SECRET];
        if (!secrets.some(secret => verifyMetaWebhookSignature(raw, signature, secret?.trim()))) {
          return res.sendStatus(403);
        }
        // Ngogo's inbox and comment pollers remain responsible for claiming and replying to events.
        console.info('[ngogo-replies] verified Instagram webhook', { entries: body.entry.filter(isNgogo).length });
        body.entry = body.entry.filter((entry: { id?: string } | null) => !isNgogo(entry));
        if (!body.entry.length) return res.sendStatus(200);
      }
    }
    if (body?.object === 'page') {
      const secret = (process.env.META_APP_SECRET ?? process.env.FACEBOOK_APP_SECRET ?? '').trim();
      const raw = (req as typeof req & { metaWebhookRawBody?: Buffer }).metaWebhookRawBody;
      if (!verifyMetaWebhookSignature(raw, req.header('x-hub-signature-256'), secret)) {
        return res.sendStatus(403);
      }
      if (!Array.isArray(body.entry)) return res.sendStatus(400);
      try {
        const eventOwners = new Map<string, { userId: string; messengerAutoReplySince?: number }>();
        const afterStorage: Array<() => Promise<void>> = [];
        const newEntries: any[] = [];
        const existingEntries: any[] = [];
        for (const entry of body.entry) {
          const pageId = String(entry?.id ?? '');
          const binding = await supabaseFallbackService.findFacebookPageBinding(pageId);
          if (!binding) continue;
            if (binding.eventsOnly) { eventOwners.set(pageId, binding); newEntries.push(entry); }
          else existingEntries.push(entry);
        }
        await storeFacebookPageEvents({ entry: newEntries }, {
            findOwner: async pageId => eventOwners.get(pageId)?.userId ?? null,
          reserve: event => supabaseFallbackService.reserveInboundMessage(event),
            onNewMessage: async event => {
              const since = eventOwners.get(event.pageId)?.messengerAutoReplySince;
              if (!since || event.timestamp < since) return;
              if ((event.ownerId === DOTT_ENERGY_OWNER_ID && event.pageId === DOTT_ENERGY_PAGE_ID) ||
                  (event.ownerId === NGOGO_REPLY_OWNER_ID && event.pageId === NGOGO_REPLY_PAGE_ID && ngogoRepliesSince())) {
                afterStorage.push(() => replyToOptedInPageMessage(event));
              } else {
                await replyToOptedInPageMessage(event);
              }
            },
          onNewComment: async event => {
            if (event.ownerId === DOTT_ENERGY_OWNER_ID && event.pageId === DOTT_ENERGY_PAGE_ID) {
              afterStorage.push(() => replyToDottEnergyPageComment(event));
            }
            if (event.ownerId === NGOGO_REPLY_OWNER_ID && event.pageId === NGOGO_REPLY_PAGE_ID) {
              afterStorage.push(() => replyToNgogoPageComment(event));
            }
          },
        });
        if (afterStorage.length) setImmediate(() => {
          void Promise.allSettled(afterStorage.map(send => send()));
        });
        if (!existingEntries.length) return res.sendStatus(200);
        // Existing Page subscriptions retain their established processing path.
        body.entry = existingEntries;
      } catch {
        // A non-2xx response lets Meta retry when durable storage is unavailable.
        console.warn('[meta-webhook] Page event could not be stored');
        return res.sendStatus(503);
      }
    }
    logEvent('meta/webhook received', { object: body?.object, hasEntry: Array.isArray(body?.entry) });
    if (!body?.object || !Array.isArray(body.entry)) {
      return res.sendStatus(400);
    }
    // Acknowledge quickly to prevent retries; processing continues asynchronously.
    res.sendStatus(200);

    for (const entry of body.entry) {
      const entryId = entry?.id as string | undefined;
      const instagramContext = body.object === 'instagram' ? await resolvePlatformContext('instagram', entryId) : null;
      const facebookContext = body.object === 'page' ? await resolvePlatformContext('facebook', entryId) : null;
      for (const change of entry.changes ?? []) {
        // Instagram comments
        if (change.field === 'comments' && body.object === 'instagram') {
          if (routesToDottiInstagramCommentPoller(entryId) || routesToDottiInstagramCommentPoller(instagramContext?.accountId)) continue;
          if (dottEnergyRepliesSince() && [entryId, instagramContext?.accountId].includes(DOTT_ENERGY_INSTAGRAM_ID)) continue;
          // These Instagram Login comments are claimed by the durable poller.
          // Do not let the legacy Facebook Login webhook also reply to them.
          if (['ouwaugr76lhdQ6IJbTuoCK9yMV93', 'tCE1FQ1cOFgdupOXP23mPUMQRAz1'].includes(instagramContext?.userId ?? '') ||
              ['28534542979575439', '29367679299588358'].includes(entryId ?? '')) continue;
          const commentId = change.value?.id as string | undefined;
          const text = change.value?.text as string | undefined;
          const fromId = change.value?.from?.id as string | undefined;
          logEvent('IG comment event', { commentId, fromId, text });
          if (!commentId || !text) continue;
          const igAccountId = instagramContext?.accountId ?? igBusinessId;
          if (igAccountId && fromId && fromId === igAccountId) continue; // avoid replying to self
          const analyticsScopeId = instagramContext?.orgId ?? instagramContext?.userId;
          const inbound = await reserveInbound({
            platform: 'instagram',
            type: 'comment',
            senderId: fromId,
            text,
            commentId,
            ownerId: instagramContext?.userId,
            scopeId: analyticsScopeId,
            raw: change,
          });
          if (!inbound.shouldProcess) {
            logEvent('IG comment duplicate skipped', { commentId });
            continue;
          }
          const instagramClosureState = await getBwinAccountClosureState(instagramContext?.userId);
          if (instagramClosureState?.enabled && (await isBwinAccountClosureActive(instagramContext?.userId))) {
            await updateReplyStatus(inbound.ref, 'failed', getBwinAccountClosureMessage(instagramClosureState));
            continue;
          }
          try {
            const commentToDm = isCommentToDmTrigger(text);
            const reply = commentToDm
              ? buildCommentToDmPublicReply({ platform: 'instagram', userId: instagramContext?.userId })
              : await generateReply(text, 'instagram', instagramContext?.userId, 'comment', {
                accountId: instagramContext?.accountId,
                pageId: instagramContext?.pageId,
              });
            await likeInstagramComment(commentId, instagramContext?.accessToken).catch(err => console.warn('IG comment like failed', err));
            await replyToInstagramComment(commentId, reply, instagramContext?.accessToken);
            await updateReplyStatus(inbound.ref, 'sent');
            if (analyticsScopeId) {
              await incrementEngagementAnalytics({ repliesSent: 1 }, { scopeId: analyticsScopeId });
            }
            if (commentToDm && fromId) {
              const dmFollowUp = buildCommentToDmMessage({
                platform: 'instagram',
                userId: instagramContext?.userId,
                commentText: text,
              });
              await replyToInstagramMessage(fromId, dmFollowUp, {
                accessToken: instagramContext?.accessToken,
                igBusinessId: igAccountId ?? undefined,
                pageId: instagramContext?.pageId,
              }).catch(err => console.warn('IG DM follow-up failed', err));
            }
          } catch (err) {
            await updateReplyStatus(inbound.ref, 'failed', (err as Error).message);
            logEvent('IG comment handler error', { commentId, error: (err as Error).message });
          }
        }

        // Instagram message events (changes payload)
        if (change.field === 'messages' && body.object === 'instagram') {
          if (dottEnergyRepliesSince() && [entryId, instagramContext?.accountId].includes(DOTT_ENERGY_INSTAGRAM_ID)) continue;
          // Account inbox polling owns these DM replies and uses an
          // atomic message reservation; avoid a second independent sender.
          if (instagramContext?.userId === 'ouwaugr76lhdQ6IJbTuoCK9yMV93' || isCarmarketOwner(instagramContext?.userId)) continue;
          const messages = Array.isArray(change.value?.messages) ? change.value.messages : [];
          for (const msg of messages) {
            const senderId = typeof msg?.from === 'string' ? msg.from : msg?.from?.id as string | undefined;
            const text = typeof msg?.text === 'string' ? msg.text : msg?.text?.body as string | undefined;
            logEvent('IG message (changes)', { senderId, text });
            if (!senderId || !text) continue;
            const igAccountId = instagramContext?.accountId ?? igBusinessId;
            if (igAccountId && senderId === igAccountId) continue; // avoid replying to self
            const analyticsScopeId = instagramContext?.orgId ?? instagramContext?.userId;
            const inboundRef = await saveInbound({
              platform: 'instagram',
              type: 'dm',
              senderId,
              text,
              ownerId: instagramContext?.userId,
              scopeId: analyticsScopeId,
              accountId: instagramContext?.accountId,
              raw: msg,
            });
            if (!(await getInstagramAutoResponseEnabledForAccount(instagramContext?.userId ?? '', instagramContext?.accountId))) {
              await updateReplyStatus(inboundRef, 'disabled');
              continue;
            }
            const instagramClosureState = await getBwinAccountClosureState(instagramContext?.userId);
            if (instagramClosureState?.enabled && (await isBwinAccountClosureActive(instagramContext?.userId))) {
              await updateReplyStatus(inboundRef, 'failed', getBwinAccountClosureMessage(instagramClosureState));
              continue;
            }
            try {
              const reply = await generateReply(text, 'instagram', instagramContext?.userId, 'message', {
                accountId: instagramContext?.accountId,
                pageId: instagramContext?.pageId,
              });
              if (!(await getInstagramAutoResponseEnabledForAccount(instagramContext?.userId ?? '', instagramContext?.accountId))) {
                await updateReplyStatus(inboundRef, 'disabled');
                continue;
              }
              await replyToInstagramMessage(senderId, reply, {
                accessToken: instagramContext?.accessToken,
                igBusinessId: igAccountId ?? undefined,
                pageId: instagramContext?.pageId,
              });
              await updateReplyStatus(inboundRef, 'sent');
            } catch (err) {
              await updateReplyStatus(inboundRef, 'failed', (err as Error).message);
              logEvent('IG message handler error', { senderId, error: (err as Error).message });
            }
          }
        }

        // Facebook page comments
        if (change.field === 'feed' && body.object === 'page') {
          const item = change.value?.item as string | undefined;
          const commentId = change.value?.comment_id as string | undefined;
          const message = change.value?.message as string | undefined;
          const fromId = change.value?.from?.id as string | undefined;
          logEvent('FB feed event', { item, commentId, fromId, message });
          if (item === 'comment' && commentId && message) {
            const fbPageId = facebookContext?.pageId ?? pageId;
            if (fbPageId && fromId && fromId === fbPageId) continue; // avoid replying to self
            const analyticsScopeId = facebookContext?.orgId ?? facebookContext?.userId;
            const inbound = await reserveInbound({
              platform: 'facebook',
              type: 'comment',
              senderId: fromId,
              text: message,
              commentId,
              ownerId: facebookContext?.userId,
              scopeId: analyticsScopeId,
              raw: change,
            });
            if (!inbound.shouldProcess) {
              logEvent('FB comment duplicate skipped', { commentId });
              continue;
            }
            const facebookClosureState = await getBwinAccountClosureState(facebookContext?.userId);
            if (facebookClosureState?.enabled && (await isBwinAccountClosureActive(facebookContext?.userId))) {
              await updateReplyStatus(inbound.ref, 'failed', getBwinAccountClosureMessage(facebookClosureState));
              continue;
            }
            try {
              const commentToDm = isCommentToDmTrigger(message);
              const reply = commentToDm
                ? buildCommentToDmPublicReply({ platform: 'facebook', userId: facebookContext?.userId })
                : await generateReply(message, 'facebook', facebookContext?.userId, 'comment', {
                  pageId: facebookContext?.pageId,
                });
              await likeFacebookComment(commentId, facebookContext?.accessToken).catch(err =>
                console.warn('FB comment like failed', err)
              );
              await replyToFacebookComment(commentId, reply, facebookContext?.accessToken);
              await updateReplyStatus(inbound.ref, 'sent');
              if (analyticsScopeId) {
                await incrementEngagementAnalytics({ repliesSent: 1 }, { scopeId: analyticsScopeId });
              }
              if (commentToDm && fromId) {
                const dmFollowUp = buildCommentToDmMessage({
                  platform: 'facebook',
                  userId: facebookContext?.userId,
                  commentText: message,
                });
                await replyToFacebookMessage(fromId, dmFollowUp, facebookContext?.accessToken).catch(err =>
                  console.warn('FB DM follow-up failed', err)
                );
              }
            } catch (err) {
              await updateReplyStatus(inbound.ref, 'failed', (err as Error).message);
              logEvent('FB comment handler error', { commentId, error: (err as Error).message });
            }
          }
          if (item === 'leadgen') {
            const leadgenId = change.value?.leadgen_id as string | undefined;
            const formId = change.value?.form_id as string | undefined;
            const facebookUserId = change.value?.user_id as string | undefined;
            if (leadgenId || facebookUserId) {
              await recordOutreachOptIn({
                platform: 'facebook',
                recipientId: facebookUserId ?? leadgenId,
                ownerId: facebookContext?.userId,
                source: 'lead_form',
                metadata: { leadgenId, formId, pageId: facebookContext?.pageId ?? pageId },
              }).catch(error => console.warn('Failed to record Facebook lead opt-in', (error as Error).message));
            }
          }
        }
      }

      // Messenger / IG DM events (entry.messaging)
      if (Array.isArray(entry.messaging)) {
        for (const event of entry.messaging) {
          const senderId = event.sender?.id as string | undefined;
          const message = event.message?.text as string | undefined;

          if (!senderId || !message) continue;

          // Avoid replying to self
          const context = body.object === 'instagram' ? instagramContext : facebookContext;
          const carmarket = isCarmarketOwner(context?.userId);
          if (!carmarket) logEvent('DM event', { senderId, message, object: body.object });
          if (body.object === 'instagram' && (context?.userId === 'ouwaugr76lhdQ6IJbTuoCK9yMV93' || carmarket ||
              (dottEnergyRepliesSince() && [entryId, context?.accountId].includes(DOTT_ENERGY_INSTAGRAM_ID)))) continue;
          const ownId = body.object === 'instagram'
            ? (context?.accountId ?? igBusinessId)
            : (context?.pageId ?? pageId);
          if (ownId && senderId === ownId) continue;

          if (carmarket && body.object === 'page' && context?.userId && context.pageId) {
            const id = String(event.message?.mid ?? '');
            const timestamp = Number(event.timestamp);
            if (!id || event.message?.is_echo || String(event.recipient?.id ?? '') !== context.pageId ||
                !isInMessengerReplyWindow(timestamp)) continue;
            const storageId = `facebook_page_dm_${context.pageId}_${id}`;
            const reserved = await supabaseFallbackService.reserveInboundMessage({
              id: storageId, channel: 'facebook', senderId, message, messageType: 'dm', status: 'pending',
              payload: { ownerId: context.userId, accountId: context.pageId, source: 'page_webhook' },
            });
            if (!reserved) continue;
            if (isOptOutText(message)) {
              await recordOptOutIfRequested({ platform: 'facebook', ownerId: context.userId, recipientId: senderId, text: message });
              await supabaseFallbackService.updateInboundMessage(storageId, { status: 'disabled' });
              continue;
            }
            try {
              const reply = await generateDirectMessageReply(message, 'facebook', context.userId, { pageId: context.pageId }, {
                senderId, storageId,
              });
              if (!isInMessengerReplyWindow(timestamp)) {
                await supabaseFallbackService.updateInboundMessage(storageId, { status: 'expired' });
                continue;
              }
              await replyToFacebookMessage(senderId, reply, context.accessToken, { requireReceipt: true });
              await supabaseFallbackService.updateInboundMessage(storageId, { status: 'sent', reply }).catch(() => {
                console.warn('[carmarket-dm] Messenger accepted a reply but its receipt could not be saved');
              });
              await incrementInboundAnalytics({ messages: 1 }, { scopeId: context.orgId ?? context.userId }).catch(() => undefined);
            } catch {
              await supabaseFallbackService.updateInboundMessage(storageId, { status: 'failed', error: 'Messenger reply could not be confirmed' }).catch(() => undefined);
            }
            continue;
          }

          const analyticsScopeId = context?.orgId ?? context?.userId;
          const inboundRef = await saveInbound({
            platform: body.object === 'instagram' ? 'instagram' : 'facebook',
            type: 'dm',
            senderId,
            text: message,
            ownerId: context?.userId,
            scopeId: analyticsScopeId,
            accountId: body.object === 'instagram' ? context?.accountId : undefined,
            raw: event,
          });
          const closureState = await getBwinAccountClosureState(context?.userId);
          if (closureState?.enabled && (await isBwinAccountClosureActive(context?.userId))) {
            await updateReplyStatus(inboundRef, 'failed', getBwinAccountClosureMessage(closureState));
            continue;
          }
          try {
            const platform = body.object === 'instagram' ? 'instagram' : 'facebook';
            const reply = await generateReply(message, platform, context?.userId, 'message', {
              accountId: context?.accountId,
              pageId: context?.pageId,
            });
            if (body.object === 'instagram') {
              await replyToInstagramMessage(senderId, reply, {
                accessToken: context?.accessToken,
                igBusinessId: (context?.accountId ?? igBusinessId) ?? undefined,
                pageId: context?.pageId,
              });
            } else {
              await replyToFacebookMessage(senderId, reply, context?.accessToken);
            }
            await updateReplyStatus(inboundRef, 'sent');
          } catch (err) {
            await updateReplyStatus(inboundRef, 'failed', (err as Error).message);
            logEvent('DM handler error', { senderId, error: (err as Error).message });
          }
        }
      }
    }

  } catch (error) {
    // Never block the webhook; log and ack so Meta doesn't retry forever.
    console.error('[meta-webhook] handler failed', error);
    return;
  }
});

// Simple health endpoint for webhook visibility
router.get('/meta/webhook/health', (_req, res) => res.json({ ok: true }));

export default router;
