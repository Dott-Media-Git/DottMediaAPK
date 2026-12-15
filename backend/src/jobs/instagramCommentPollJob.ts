import cron from 'node-cron';
import axios from 'axios';
import admin from 'firebase-admin';
import { config } from '../config';
import { firestore } from '../db/firestore';
import { generateReply, likeInstagramComment, replyToInstagramComment, replyToInstagramMessage } from '../services/autoReplyService';
import {
  buildCommentToDmMessage,
  buildCommentToDmPublicReply,
  isCommentToDmTrigger,
} from '../services/commentToDmService';
import { getPollSocialAccounts } from '../services/pollSocialAccountResolver';
import { supabaseFallbackService } from '../services/supabaseFallbackService';
import { pickFallbackReply } from '../services/fallbackReplyLibrary';
import { pollDottiInstagramComments, routesToDottiInstagramCommentPoller } from '../services/dottiInstagramCommentService';
import { DOTT_ENERGY_OWNER_ID, DOTT_ENERGY_INSTAGRAM_ID, DOTT_ENERGY_HANDLE, dottEnergyRepliesSince } from '../services/dottEnergyReplyScope';
import { replyToDottEnergyMetaComment } from '../services/dottEnergyReplyService';
import { generateNgogoReply, ngogoRepliesSince, NGOGO_REPLY_INSTAGRAM_ID, withNgogoWhatsApp } from '../services/ngogoReplyService';

const GRAPH_VERSION = process.env.META_GRAPH_VERSION ?? 'v19.0';
const enabled = process.env.IG_COMMENT_POLL_ENABLED !== 'false';
const scheduleExpression = process.env.IG_COMMENT_POLL_CRON ?? '*/1 * * * *';
const mediaLimit = Math.max(Number(process.env.IG_COMMENT_MEDIA_LIMIT ?? 5), 1);
const commentLimit = Math.max(Number(process.env.IG_COMMENT_LIMIT ?? 10), 1);
const windowHours = Math.max(Number(process.env.IG_COMMENT_WINDOW_HOURS ?? 24), 1);
let loggedEnergyCommentCheck = false;

type MediaItem = { id: string; timestamp?: string; caption?: string };
type CommentItem = { id: string; text?: string; timestamp?: string; from?: { id?: string; username?: string } };
type PollTarget = { userId?: string; igBusinessId: string; accessToken: string; instagramLogin?: boolean };
const NGOGO_USER_ID = 'ouwaugr76lhdQ6IJbTuoCK9yMV93';
const instagramLoginTargets: Record<string, { username: string; startAt: number }> = {
  [NGOGO_USER_ID]: { username: 'ngogo_safari_lodge', startAt: Date.parse('2026-11-09T08:53:00Z') },
  tCE1FQ1cOFgdupOXP23mPUMQRAz1: { username: 'shecaredoctor', startAt: Date.parse('2026-11-09T09:48:00Z') },
};

const KNOWN_IG_TARGETS: Record<string, { igBusinessId: string }> = {
  tCE1FQ1cOFgdupOXP23mPUMQRAz1: { igBusinessId: '17841437471047291' },
  '80bYIeiuukNFtUvXTUobXmfC7pu1': { igBusinessId: '17841426388091930' },
};

const CLIENT_POLL_USER_IDS = [
  NGOGO_USER_ID,
  'cMPZQccGggbhZe9dbvtxFmBehP02',
  'tCE1FQ1cOFgdupOXP23mPUMQRAz1',
  '80bYIeiuukNFtUvXTUobXmfC7pu1',
  'LVR7p3WzdFM51ds92Kacf6S40og2',
  'acmVetCcOiTHeGk5D7eDYieamDF3',
  'D1iNgjLKNRaQhH35M0NmGfw1LVD2',
  'vzdH1DnfFLVjlY8bBgC26WACmmw2',
  'X0ObAFQft0UWZee9IbUyYaeaBfO2',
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

const fetchRecentMedia = async (igBusinessId: string, accessToken: string, instagramLogin = false, includeCaption = false) => {
  const url = instagramLogin ? `https://graph.instagram.com/${GRAPH_VERSION}/me/media` : `https://graph.facebook.com/${GRAPH_VERSION}/${igBusinessId}/media`;
  const response = await axios.get(url, {
    params: {
      fields: includeCaption ? 'id,timestamp,caption' : 'id,timestamp',
      limit: mediaLimit,
      access_token: accessToken,
    },
    timeout: 30000,
  });
  return (response.data?.data as MediaItem[] | undefined) ?? [];
};

const fetchComments = async (mediaId: string, accessToken: string, instagramLogin = false) => {
  const url = `${instagramLogin ? 'https://graph.instagram.com' : 'https://graph.facebook.com'}/${GRAPH_VERSION}/${mediaId}/comments`;
  const response = await axios.get(url, {
    params: {
      fields: 'id,text,timestamp,from',
      limit: commentLimit,
      access_token: accessToken,
    },
    timeout: 30000,
  });
  return (response.data?.data as CommentItem[] | undefined) ?? [];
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

const processComment = async (comment: CommentItem, target: PollTarget, postCaption?: string) => {
  const commentId = comment.id;
  const text = comment.text?.trim();
  const fromId = comment.from?.id;
  if (!commentId || !text) return;
  if (fromId && fromId === target.igBusinessId) return;
  if (!withinWindow(comment.timestamp)) return;

  const loginTarget = target.userId ? instagramLoginTargets[target.userId] : undefined;
  if (loginTarget) {
    if (!target.instagramLogin || !fromId || comment.from?.username?.toLowerCase() === loginTarget.username) return;
    const created = Date.parse(comment.timestamp ?? '');
    const ngogoSince = target.userId === NGOGO_USER_ID ? ngogoRepliesSince() : undefined;
    if (!Number.isFinite(created) || created < (ngogoSince ?? loginTarget.startAt) ||
        (ngogoSince && (target.igBusinessId !== NGOGO_REPLY_INSTAGRAM_ID || created > Date.now() + 60_000))) return;
    const storageId = `instagram_comment_${commentId}`;
    const claimed = await supabaseFallbackService.reserveInboundMessage({ id: storageId, channel: 'instagram',
      senderId: fromId, recipientId: target.userId, message: text, messageType: 'comment', status: 'pending',
      payload: { accountId: target.igBusinessId, source: 'poller' } });
    if (!claimed) return;
    try {
      const fallback = pickFallbackReply({ channel: 'instagram', kind: 'comment',
        profile: target.userId === NGOGO_USER_ID ? 'ngogo' : 'shecare' });
      let reply: string | null;
      if (ngogoSince) {
        reply = await generateNgogoReply(text, 'comment', { post: postCaption });
      } else {
        let timeout: NodeJS.Timeout | undefined;
        try {
          reply = await Promise.race([
            generateReply(text, 'instagram', target.userId, 'comment', { accountId: target.igBusinessId }),
            new Promise<string>(resolve => { timeout = setTimeout(() => resolve(fallback), 10000); }),
          ]);
        } finally { if (timeout) clearTimeout(timeout); }
      }
      if (!reply) {
        await supabaseFallbackService.updateInboundMessage(storageId, { status: 'skipped' });
        return;
      }
      const url = `https://graph.instagram.com/${GRAPH_VERSION}/${commentId}/replies`;
      if (ngogoSince) {
        reply = withNgogoWhatsApp(reply);
        const sent = await axios.post(url, { message: reply },
          { headers: { Authorization: `Bearer ${target.accessToken}` }, timeout: 15000 });
        if (!sent.data?.id) throw new Error('Instagram did not confirm the comment reply');
      } else {
        await axios.post(url, null, { params: { message: reply, access_token: target.accessToken }, timeout: 30000 });
      }
      await supabaseFallbackService.updateInboundMessage(storageId, { status: 'sent', reply });
    } catch (error) {
      await supabaseFallbackService.updateInboundMessage(storageId, { status: 'failed', error: 'Comment reply failed' });
      console.warn('[ig-comment-poll] Instagram Login reply failed', (error as Error).message);
    }
    return;
  }

  const dedupeKey = `instagram_comment_${commentId}`;
  const legacyDedupeKey = `instagram_comment_${target.igBusinessId}_${commentId}`;
  const docRef = firestore.collection('messages').doc(dedupeKey);
  try {
    await docRef.create({
      platform: 'instagram',
      type: 'comment',
      senderId: fromId,
      text,
      commentId,
      ownerId: target.userId,
      accountId: target.igBusinessId,
      source: 'poller',
      replyStatus: 'pending',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  } catch (error) {
    if (isAlreadyExistsError(error)) {
      const snap = await docRef.get();
      if (!shouldRetryExisting(snap.data())) return;
      await docRef.set(
        {
          platform: 'instagram',
          type: 'comment',
          senderId: fromId,
          text,
          commentId,
          ownerId: target.userId,
          accountId: target.igBusinessId,
          source: 'poller',
          replyStatus: 'pending',
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    } else {
      const legacySnap = await firestore.collection('messages').doc(legacyDedupeKey).get();
      if (legacySnap.exists && !shouldRetryExisting(legacySnap.data())) return;
      throw error;
    }
  }

  try {
    const commentToDm = isCommentToDmTrigger(text);
    const reply = commentToDm
      ? buildCommentToDmPublicReply({ platform: 'instagram', userId: target.userId })
      : await generateReply(text, 'instagram', target.userId, 'comment', { accountId: target.igBusinessId });
    await replyToInstagramComment(commentId, reply, target.accessToken);
    await upsertReplyStatus(docRef, 'sent');
    await likeInstagramComment(commentId, target.accessToken).catch(err =>
      console.warn('[ig-comment-poll] like failed', (err as Error).message)
    );
    if (commentToDm && fromId) {
      await replyToInstagramMessage(fromId, buildCommentToDmMessage({ platform: 'instagram', userId: target.userId, commentText: text }), {
        accessToken: target.accessToken,
        igBusinessId: target.igBusinessId,
      }).catch(err => console.warn('[ig-comment-poll] DM follow-up failed', (err as Error).message));
    }
  } catch (error) {
    await upsertReplyStatus(docRef, 'failed', (error as Error).message);
    console.warn('[ig-comment-poll] reply failed', (error as Error).message);
  }
};

const loadClientTargets = async (): Promise<PollTarget[]> => {
  const targets: PollTarget[] = [];
  const rootToken = (
    process.env.META_GRAPH_TOKEN ??
    process.env.CLIENT_META_USER_TOKEN ??
    process.env.INSTAGRAM_ACCESS_TOKEN ??
    process.env.FACEBOOK_PAGE_TOKEN ??
    ''
  ).trim();
  if (config.channels.instagram.businessId && config.channels.instagram.accessToken) {
    targets.push({
      igBusinessId: config.channels.instagram.businessId,
      accessToken: config.channels.instagram.accessToken,
    });
  }

  const configuredIds = (process.env.IG_COMMENT_POLL_USER_IDS ?? '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);
  const userIds = Array.from(new Set([...CLIENT_POLL_USER_IDS, ...configuredIds]));

  await Promise.all(
    userIds.map(async userId => {
      const stored = await getPollSocialAccounts(userId);
      const instagram = (stored?.socialAccounts?.instagram as { accountId?: string; accessToken?: string; provider?: string; username?: string } | undefined);
      if (instagram?.accountId && instagram.accessToken) {
        const loginTarget = instagramLoginTargets[userId];
        if (loginTarget && instagram.username?.toLowerCase() !== loginTarget.username) return;
        targets.push({ userId, igBusinessId: instagram.accountId, accessToken: instagram.accessToken,
          instagramLogin: Boolean(loginTarget) && instagram.provider === 'instagram_login' });
        return;
      }

      const known = KNOWN_IG_TARGETS[userId];
      if (known && rootToken) {
        targets.push({ userId, igBusinessId: known.igBusinessId, accessToken: rootToken });
      }
    }),
  );

  const seen = new Set<string>();
  return targets.filter(target => {
    const key = `${target.igBusinessId}:${target.accessToken}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

const pollDottEnergyInstagramComments = async () => {
  const since = dottEnergyRepliesSince();
  if (!since) return;
  try {
    const stored = await supabaseFallbackService.getSocialAccounts(DOTT_ENERGY_OWNER_ID, { includePrivate: true });
    const account = stored?.socialAccounts?.instagram as { accountId?: string; accessToken?: string; username?: string } | undefined;
    if (account?.accountId !== DOTT_ENERGY_INSTAGRAM_ID || !account.accessToken || account.username?.toLowerCase() !== DOTT_ENERGY_HANDLE) return;
    const posts = await fetchRecentMedia(account.accountId, account.accessToken, false, true);
    for (const post of posts) {
      const comments = await fetchComments(post.id, account.accessToken);
      if (!loggedEnergyCommentCheck) {
        console.info('[dott-energy-replies] Instagram comments online');
        loggedEnergyCommentCheck = true;
      }
      for (const comment of comments) {
        const time = Date.parse(comment.timestamp ?? '');
        const text = comment.text?.trim();
        const senderId = comment.from?.id;
        if (!comment.id || !text || !senderId || !Number.isFinite(time) || time < since || time > Date.now() + 60_000 ||
            !withinWindow(comment.timestamp) || senderId === account.accountId || comment.from?.username?.toLowerCase() === DOTT_ENERGY_HANDLE) continue;
        const storageId = `instagram_comment_${comment.id}`;
        const reserved = await supabaseFallbackService.reserveInboundMessage({
          id: storageId, channel: 'instagram', senderId, recipientId: DOTT_ENERGY_OWNER_ID, message: text, messageType: 'comment',
          payload: { ownerId: DOTT_ENERGY_OWNER_ID, accountId: account.accountId, source: 'dott_energy_replies' },
        });
        if (reserved) await replyToDottEnergyMetaComment({ platform: 'instagram', commentId: comment.id,
          storageId, text, caption: post.caption, accessToken: account.accessToken });
      }
    }
  } catch (error) {
    console.warn('[dott-energy-replies] Instagram comment check failed', { status: axios.isAxiosError(error) ? error.response?.status : undefined });
  }
};

export const pollInstagramCommentsOnce = async () => {
  // Start the Dotti worker independently of legacy Firestore lookups.
  const dottiPoll = Promise.all([pollDottiInstagramComments(), pollDottEnergyInstagramComments()]);
  try {
    await pollClientInstagramComments();
  } finally {
    await dottiPoll;
  }
};

const pollClientInstagramComments = async () => {
  const targets = (await loadClientTargets()).filter(target => !routesToDottiInstagramCommentPoller(target.igBusinessId) &&
    !(dottEnergyRepliesSince() && target.igBusinessId === DOTT_ENERGY_INSTAGRAM_ID));
  if (!targets.length) {
    console.warn('[ig-comment-poll] missing IG credentials; polling skipped');
    return;
  }

  for (const target of targets) {
    try {
      const media = await fetchRecentMedia(target.igBusinessId, target.accessToken, target.instagramLogin, target.userId === NGOGO_USER_ID);
      for (const item of media) {
        const comments = await fetchComments(item.id, target.accessToken, target.instagramLogin);
        for (const comment of comments) {
          await processComment(comment, target, item.caption);
        }
      }
    } catch (error) {
      console.warn('[ig-comment-poll] poll failed', {
        igBusinessId: target.igBusinessId,
        error: (error as Error).message,
      });
    }
  }
};

export function scheduleInstagramCommentPollJob() {
  if (!enabled) {
    console.info('[ig-comment-poll] disabled');
    return;
  }

  cron.schedule(scheduleExpression, async () => {
    await pollInstagramCommentsOnce();
  });
  console.info(`[ig-comment-poll] job scheduled (${scheduleExpression}).`);

  if (process.env.META_COMMENT_POLL_ON_STARTUP === 'true') {
    void pollInstagramCommentsOnce();
  }
}

scheduleInstagramCommentPollJob();
