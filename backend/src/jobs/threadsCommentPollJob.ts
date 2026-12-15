import cron from 'node-cron';
import axios from 'axios';
import admin from 'firebase-admin';
import { firestore } from '../db/firestore';
import { generateReply, replyToThreadsComment } from '../services/autoReplyService';
import { getPollSocialAccounts } from '../services/pollSocialAccountResolver';
import { supabaseFallbackService } from '../services/supabaseFallbackService';
import { optedInAfter, replyIsAfterOptIn } from '../services/threadsReplyEligibility';
import { pickFallbackReply } from '../services/fallbackReplyLibrary';
import { DOTT_ENERGY_OWNER_ID, DOTT_ENERGY_THREADS_ID, DOTT_ENERGY_HANDLE, dottEnergyRepliesSince } from '../services/dottEnergyReplyScope';
import { generateDottEnergyReply } from '../services/dottEnergyReplyService';
import { generateNgogoReply, ngogoRepliesSince, NGOGO_REPLY_OWNER_ID, NGOGO_REPLY_THREADS_ID, NGOGO_REPLY_USERNAME, withNgogoWhatsApp } from '../services/ngogoReplyService';

const GRAPH_VERSION = process.env.THREADS_GRAPH_VERSION ?? 'v1.0';
const GRAPH_BASE_URL = process.env.THREADS_GRAPH_BASE_URL ?? 'https://graph.threads.net';
const enabled = process.env.THREADS_COMMENT_POLL_ENABLED !== 'false';
const scheduleExpression = process.env.THREADS_COMMENT_POLL_CRON ?? '*/1 * * * *';
const threadLimit = Math.max(Number(process.env.THREADS_COMMENT_THREAD_LIMIT ?? 8), 1);
const replyLimit = Math.max(Number(process.env.THREADS_COMMENT_LIMIT ?? 25), 1);
const windowHours = Math.max(Number(process.env.THREADS_COMMENT_WINDOW_HOURS ?? 24), 1);

type ThreadItem = { id: string; timestamp?: string; is_reply?: boolean; text?: string };
type ReplyItem = {
  id: string;
  text?: string;
  timestamp?: string;
  username?: string;
  is_reply_owned_by_me?: boolean;
};
type PollTarget = {
  userId: string;
  accountId: string;
  accessToken: string;
  username?: string;
  supabaseReplies?: boolean;
  repliesAfter?: string;
};

const CLIENT_POLL_USER_IDS = [
  'ouwaugr76lhdQ6IJbTuoCK9yMV93',
  'cMPZQccGggbhZe9dbvtxFmBehP02',
  '80bYIeiuukNFtUvXTUobXmfC7pu1',
  'LVR7p3WzdFM51ds92Kacf6S40og2',
  '1zvY9nNyXMcfxdPQEyx0bIdK7r53',
  'acmVetCcOiTHeGk5D7eDYieamDF3',
  'D1iNgjLKNRaQhH35M0NmGfw1LVD2',
  'vzdH1DnfFLVjlY8bBgC26WACmmw2',
];

const isAlreadyExistsError = (error: unknown) => {
  const err = error as { code?: number | string; message?: string };
  return err.code === 6 || err.code === 'already-exists' || err.message?.includes('ALREADY_EXISTS') === true;
};

const shouldRetryExisting = (data?: admin.firestore.DocumentData) => {
  if (!data) return true;
  const status = data.replyStatus as string | undefined;
  if (status === 'sent' || status === 'pending') return false;
  if (status !== 'failed') return true;
  const retryDelayMs = Math.max(Number(process.env.META_COMMENT_RETRY_DELAY_MS ?? 300000), 0);
  if (!retryDelayMs) return true;
  const replyAtMs =
    typeof data.replyAt?.toMillis === 'function'
      ? data.replyAt.toMillis()
      : typeof data.replyAt?.toDate === 'function'
        ? data.replyAt.toDate().getTime()
        : 0;
  return !replyAtMs || Date.now() - replyAtMs >= retryDelayMs;
};

const withinWindow = (timestamp?: string) => {
  if (!timestamp) return true;
  const createdAt = new Date(timestamp).getTime();
  if (!Number.isFinite(createdAt)) return true;
  return Date.now() - createdAt <= windowHours * 60 * 60 * 1000;
};

const loadAccountsWithDeadline = async (userId: string) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      getPollSocialAccounts(userId),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 3000); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

// A failed or stalled Firebase read means the AI usage ledger cannot be
// checked reliably. Use a non-AI acknowledgement instead of starting an
// uncancellable billing transaction and then racing it against a reply.
const canCheckAiUsage = async (userId: string) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      firestore.collection('users').doc(userId).get().then(() => true).catch(() => false),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 3000); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const fetchRecentThreads = async (target: PollTarget) => {
  const response = await axios.get(`${GRAPH_BASE_URL}/${GRAPH_VERSION}/${target.accountId}/threads`, {
    params: {
      fields: target.userId === NGOGO_REPLY_OWNER_ID ? 'id,timestamp,is_reply,text' : 'id,timestamp,is_reply',
      limit: threadLimit,
      access_token: target.accessToken,
    },
    timeout: 30000,
  });
  return ((response.data?.data as ThreadItem[] | undefined) ?? []).filter(item => item.id && !item.is_reply);
};

const fetchReplies = async (threadId: string, accessToken: string) => {
  const response = await axios.get(`${GRAPH_BASE_URL}/${GRAPH_VERSION}/${threadId}/replies`, {
    params: {
      fields: 'id,text,timestamp,username,is_reply_owned_by_me',
      limit: replyLimit,
      access_token: accessToken,
    },
    timeout: 30000,
  });
  return (response.data?.data as ReplyItem[] | undefined) ?? [];
};

const upsertReplyStatus = async (
  docRef: admin.firestore.DocumentReference<admin.firestore.DocumentData>,
  status: 'sent' | 'failed',
  error?: string,
) => {
  const update: Record<string, unknown> = {
    replyStatus: status,
    replyAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  if (error) update.replyError = error;
  await docRef.update(update);
};

const reserveReply = async (reply: ReplyItem, threadId: string, target: PollTarget) => {
  const replyId = reply.id;
  const text = reply.text?.trim();
  if (!replyId || !text) return null;
  if (reply.is_reply_owned_by_me) return null;
  if (target.username && reply.username?.toLowerCase() === target.username.toLowerCase()) return null;
  if (!withinWindow(reply.timestamp)) return null;
  if (!replyIsAfterOptIn(reply.timestamp, target.repliesAfter)) return null;

  // Use one authoritative store for Ngogo even when Firestore later recovers.
  if (target.userId === 'ouwaugr76lhdQ6IJbTuoCK9yMV93' || target.supabaseReplies) {
    const storageId = `threads_reply_${replyId}`;
    const claimed = await supabaseFallbackService.reserveInboundMessage({
      id: storageId, channel: 'threads', senderId: reply.username ?? 'unknown',
      recipientId: target.userId, message: text, messageType: 'comment', status: 'pending',
      payload: { postId: threadId, accountId: target.accountId },
    });
    return claimed ? { docRef: null, storageId, text, replyId } : null;
  }

  const docRef = firestore.collection('messages').doc(`threads_reply_${replyId}`);
  try {
    await docRef.create({
      platform: 'threads',
      type: 'comment',
      senderId: reply.username ?? null,
      text,
      commentId: replyId,
      postId: threadId,
      ownerId: target.userId,
      accountId: target.accountId,
      source: 'poller',
      replyStatus: 'pending',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return { docRef, text, replyId };
  } catch (error) {
    if (!isAlreadyExistsError(error)) throw error;
    const snap = await docRef.get();
    if (!shouldRetryExisting(snap.data())) return null;
    await docRef.set(
      {
        platform: 'threads',
        type: 'comment',
        senderId: reply.username ?? null,
        text,
        commentId: replyId,
        postId: threadId,
        ownerId: target.userId,
        accountId: target.accountId,
        source: 'poller',
        replyStatus: 'pending',
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
    return { docRef, text, replyId };
  }
};

export const processReply = async (reply: ReplyItem, threadId: string, target: PollTarget, threadText?: string) => {
  const reserved = await reserveReply(reply, threadId, target);
  if (!reserved) return;

  try {
    const energy = target.userId === DOTT_ENERGY_OWNER_ID && target.accountId === DOTT_ENERGY_THREADS_ID &&
      target.username?.toLowerCase() === DOTT_ENERGY_HANDLE && dottEnergyRepliesSince();
    const ngogo = target.userId === NGOGO_REPLY_OWNER_ID && target.accountId === NGOGO_REPLY_THREADS_ID &&
      target.username?.toLowerCase() === NGOGO_REPLY_USERNAME && ngogoRepliesSince();
    const fallback = target.userId === 'ouwaugr76lhdQ6IJbTuoCK9yMV93'
      ? pickFallbackReply({ channel: 'threads', kind: 'comment', profile: 'ngogo' })
      : 'Thank you for your comment! We appreciate your interest.';
    const response = ngogo ? await generateNgogoReply(reserved.text, 'comment', { post: threadText })
      : energy ? await generateDottEnergyReply(reserved.text, 'comment') : await canCheckAiUsage(target.userId)
      ? await generateReply(reserved.text, 'threads', target.userId, 'comment',
          { accountId: target.accountId, username: target.username }, { neutralUnknown: true })
      : fallback;
    if (target.supabaseReplies) {
      const current = await supabaseFallbackService.getInboundMessage(`threads_auto_response_setting_${target.userId}`);
      const setting = current?.payload as { enabled?: boolean } | undefined;
      if (setting?.enabled !== true) {
        if ('storageId' in reserved && reserved.storageId) await supabaseFallbackService.updateInboundMessage(reserved.storageId, { status: 'skipped' });
        return;
      }
    }
    if (!response) {
      if ('storageId' in reserved && reserved.storageId) await supabaseFallbackService.updateInboundMessage(reserved.storageId, { status: 'skipped' });
      return;
    }
    const sentText = ngogo ? withNgogoWhatsApp(response) : response;
    await replyToThreadsComment(reserved.replyId, sentText, {
      accountId: target.accountId,
      accessToken: target.accessToken,
      requireReceipt: Boolean(ngogo),
    });
    if (reserved.docRef) await upsertReplyStatus(reserved.docRef, 'sent');
    else if ('storageId' in reserved && reserved.storageId) await supabaseFallbackService.updateInboundMessage(reserved.storageId, { status: 'sent', reply: sentText });
  } catch (error) {
    if (reserved.docRef) await upsertReplyStatus(reserved.docRef, 'failed', (error as Error).message);
    else if ('storageId' in reserved && reserved.storageId) await supabaseFallbackService.updateInboundMessage(reserved.storageId, { status: 'failed', error: 'Reply failed' });
    console.warn('[threads-comment-poll] reply failed', (error as Error).message);
  }
};

const loadClientTargets = async (): Promise<PollTarget[]> => {
  const configuredIds = (process.env.THREADS_COMMENT_POLL_USER_IDS ?? '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);
  const userIds = Array.from(new Set([...CLIENT_POLL_USER_IDS, ...configuredIds]));
  const targets: PollTarget[] = [];

  await Promise.all(
    userIds.map(async userId => {
      const stored = await loadAccountsWithDeadline(userId);
      const threads = (stored?.socialAccounts?.threads as { accountId?: string; accessToken?: string; username?: string } | undefined);
      if (threads?.accountId && threads.accessToken) {
        const setting = await supabaseFallbackService.getInboundMessage(`threads_auto_response_setting_${userId}`);
        const payload = setting?.payload as { enabled?: boolean } | undefined;
        if (payload?.enabled === false) return;
        const since = typeof setting?.received_at === 'string' ? setting.received_at : '';
        if (userId === DOTT_ENERGY_OWNER_ID && dottEnergyRepliesSince() &&
            (!optedInAfter(setting) || threads.accountId !== DOTT_ENERGY_THREADS_ID || threads.username?.toLowerCase() !== DOTT_ENERGY_HANDLE)) return;
        if (userId === NGOGO_REPLY_OWNER_ID && ngogoRepliesSince() &&
            (!optedInAfter(setting) || threads.accountId !== NGOGO_REPLY_THREADS_ID || threads.username?.toLowerCase() !== NGOGO_REPLY_USERNAME)) return;
        targets.push({
          userId,
          accountId: threads.accountId,
          accessToken: threads.accessToken,
          username: threads.username,
          ...(payload?.enabled === true && since && Number.isFinite(Date.parse(since))
            ? { supabaseReplies: true, repliesAfter: since } : {}),
        });
      }
    }),
  );

  // Newly opted-in businesses use Supabase for both their connection and
  // deduplicated reply records. Do not replay replies from before opt-in.
  const legacyIds = new Set(userIds);
  let cursor = '';
  for (;;) {
    const rows = await supabaseFallbackService.getAllSocialAccounts(250, cursor);
    for (const row of rows) {
      if (!row.userId || legacyIds.has(row.userId)) continue;
      const threads = row.socialAccounts.threads as { accountId?: string; accessToken?: string; username?: string } | undefined;
      if (!threads?.accountId || !threads.accessToken) continue;
      const setting = await supabaseFallbackService.getInboundMessage(`threads_auto_response_setting_${row.userId}`);
      const since = optedInAfter(setting);
      if (!since) continue;
      targets.push({ userId: row.userId, accountId: threads.accountId, accessToken: threads.accessToken,
        username: threads.username, supabaseReplies: true, repliesAfter: since });
    }
    const next = rows.at(-1)?.userId ?? '';
    if (rows.length < 250 || !next || next <= cursor) break;
    cursor = next;
  }

  const seen = new Set<string>();
  return targets.filter(target => {
    const key = `${target.accountId}:${target.accessToken}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

export const pollThreadsCommentsOnce = async () => {
  const targets = await loadClientTargets();
  if (!targets.length) {
    console.warn('[threads-comment-poll] missing Threads credentials; polling skipped');
    return;
  }

  for (const target of targets) {
    try {
      const threads = await fetchRecentThreads(target);
      for (const thread of threads) {
        const replies = await fetchReplies(thread.id, target.accessToken);
        for (const reply of replies) {
          await processReply(reply, thread.id, target, thread.text);
        }
      }
    } catch (error) {
      console.warn('[threads-comment-poll] poll failed', {
        accountId: target.accountId,
        error: (error as Error).message,
      });
    }
  }
};

export function scheduleThreadsCommentPollJob() {
  if (!enabled) {
    console.info('[threads-comment-poll] disabled');
    return;
  }

  cron.schedule(scheduleExpression, async () => {
    await pollThreadsCommentsOnce();
  });
  console.info(`[threads-comment-poll] job scheduled (${scheduleExpression}).`);

  if (process.env.META_COMMENT_POLL_ON_STARTUP === 'true') {
    void pollThreadsCommentsOnce();
  }
}

scheduleThreadsCommentPollJob();
