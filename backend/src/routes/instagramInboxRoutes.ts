import { Router } from 'express';
import { z } from 'zod';
import { requireFirebaseStrict, AuthedRequest } from '../middleware/firebaseAuth';
import { firestore } from '../db/firestore';
import { InstagramDmDeliveryError } from '../services/autoReplyService';
import {
  getStoredInstagramAccount,
  readInstagramAutoResponsePreference,
  sendStoredInstagramReply,
  serializeInstagramMessage,
  setInstagramAutoResponseEnabled,
} from '../services/instagramInboxService';
import { supabaseFallbackService } from '../services/supabaseFallbackService';
import { syncInstagramInboxForUser } from '../services/instagramInboxSyncService';

const router = Router();

const withTimeout = async <T>(operation: Promise<T>, timeoutMs: number, fallback: T): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>(resolve => {
        timer = setTimeout(() => resolve(fallback), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const requireUserId = (req: AuthedRequest) => {
  const userId = req.authUser?.uid?.trim();
  if (!userId) throw new Error('Unauthorized');
  return userId;
};

type InboxRow = { id: string; data: Record<string, unknown> };

export const mapStoredInstagramDm = (row: Record<string, unknown>, owners: string[]): InboxRow | null => {
  if (row.channel !== 'instagram' || row.message_type !== 'dm' || !row.id) return null;
  const payload = (row.payload ?? {}) as Record<string, unknown>;
  const ownerId = String(payload.ownerId || payload.userId || payload.scopeId || '').trim();
  if (!owners.includes(ownerId)) return null;
  return {
    id: String(row.id),
    data: {
      ownerId,
      platform: 'instagram',
      type: 'dm',
      senderId: row.sender_id,
      senderUsername: row.profile_name ?? payload.senderUsername,
      text: row.message,
      replyStatus: row.status === 'replied' ? 'sent' : row.status,
      replyText: row.reply,
      replyError: row.error,
      createdAt: row.received_at,
      updatedAt: row.updated_at,
      replyAt: row.reply ? row.updated_at : null,
      accountId: payload.accountId,
      pageId: payload.pageId,
      targetKey: payload.targetKey,
      source: payload.source,
    },
  };
};

export const assembleInstagramInboxMessages = (
  firestoreMessages: InboxRow[], supabaseMessages: Record<string, unknown>[], owners: string[],
) => {
  const merged = new Map<string, ReturnType<typeof serializeInstagramMessage>>();
  const add = ({ id, data }: InboxRow) => {
    if (data.platform !== 'instagram' || data.type !== 'dm') return;
    const message = serializeInstagramMessage(id, data);
    const previous = merged.get(id);
    if (!previous || (message.updatedAt ?? '') >= (previous.updatedAt ?? '')) merged.set(id, message);
  };
  firestoreMessages.forEach(add);
  supabaseMessages.forEach(row => {
    const stored = mapStoredInstagramDm(row, owners);
    if (stored) add(stored);
  });
  return [...merged.values()]
    .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))
    .slice(0, 200);
};

router.get('/instagram/messages', requireFirebaseStrict, async (req, res) => {
  try {
    const userId = requireUserId(req as AuthedRequest);
    const user = (req as AuthedRequest).authUser;
    const authEmail = user?.email_verified ? user.email : undefined;
    const account = await getStoredInstagramAccount(userId, authEmail);
    const accountId = String(account.accountId ?? '').trim();
    const username = account.username ? String(account.username) : null;
    const connection = { connected: Boolean(accountId && account.accessToken), username };
    const preference = await readInstagramAutoResponsePreference(userId, [accountId, username ?? '']);
    const autoResponseEnabled = preference === true;
    const response = { autoResponseEnabled, autoResponsePreferenceKnown: preference !== null, connection };
    if (!connection.connected || preference !== false) return res.json({ ...response, messages: [] });

    // The SheCare webhook previously wrote with a different owner ID.
    const owners = [userId];
    if (authEmail?.trim().toLowerCase() === 'shecaredoctor@gmail.com') owners.push('tCE1FQ1cOFgdupOXP23mPUMQRAz1');
    const [primary, fallback] = await Promise.allSettled([
      withTimeout(firestore.collection('messages').where('ownerId', '==', userId).limit(200).get(), 5000, null),
      supabaseFallbackService.isConfigured()
        ? withTimeout(supabaseFallbackService.listInstagramInboxMessages(owners), 5000, null)
        : Promise.resolve(null),
    ]);
    const snapshot = primary.status === 'fulfilled' ? primary.value : null;
    const rows = fallback.status === 'fulfilled' ? fallback.value : null;
    if (!snapshot && !rows) return res.status(503).json({ message: 'Instagram message history is temporarily unavailable. Try refreshing the inbox.' });

    const messages = assembleInstagramInboxMessages(
      snapshot?.docs.map(doc => ({ id: doc.id, data: doc.data() })) ?? [], rows ?? [], owners,
    );
    return res.json({ ...response, messages });
  } catch (error) {
    console.error('[instagram-inbox] unable to load inbox', (error as Error).message);
    return res.status(503).json({ message: 'The Instagram inbox is temporarily unavailable. Try refreshing it.' });
  }
});

router.post('/instagram/messages/sync', requireFirebaseStrict, async (req, res) => {
  try {
    const userId = requireUserId(req as AuthedRequest);
    const { synced, replied, conversations } = await syncInstagramInboxForUser(userId, (req as AuthedRequest).authUser?.email, { sendReplies: false });
    res.json({ synced, replied, conversations });
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : 'Instagram inbox sync failed.';
    const message = /HTTP 403|permission for this action|does not have permission/i.test(rawMessage)
      ? 'Instagram denied inbox access because this connection was not granted the messaging permission. Disconnect Instagram, reconnect it, and approve Instagram messaging access. If the account is not an app tester, the permission must be approved for production first.'
      : rawMessage;
    // Provider failures are actionable for the user, but never include tokens
    // or the raw OAuth response in the API response.
    const status = /not available|reconnect Instagram/i.test(message) ? 409 : 502;
    res.status(status).json({ message });
  }
});

router.put('/instagram/auto-response', requireFirebaseStrict, async (req, res, next) => {
  try {
    const userId = requireUserId(req as AuthedRequest);
    const payload = z.object({ enabled: z.boolean() }).parse(req.body ?? {});
    const account = await getStoredInstagramAccount(userId, (req as AuthedRequest).authUser?.email);
    const enabled = await setInstagramAutoResponseEnabled(
      userId,
      payload.enabled,
      [String(account.accountId ?? ''), String(account.username ?? '')],
    );
    res.json({ enabled });
  } catch (error) {
    next(error);
  }
});

export function describeInstagramReplyFailure(error: InstagramDmDeliveryError) {
  if (error.providerSubcode === 2534022) {
    return {
      status: 422,
      message: 'Instagram rejected this reply under its messaging-window rules. You can open the conversation in Instagram to reply directly.',
    };
  }
  if (error.providerCode === 190) {
    return { status: 409, message: 'Your Instagram authorization needs attention. Reconnect Instagram and try again.' };
  }
  if (error.httpStatus === 403 || error.providerCode === 10 || error.providerCode === 200) {
    return { status: 403, message: 'Instagram denied permission to send this reply. Check the account’s messaging access in Meta.' };
  }
  return {
    status: 502,
    message: 'Dotti couldn’t confirm this reply with Instagram. Check the conversation in Instagram before sending it again.',
  };
}

router.post('/instagram/messages/reply', requireFirebaseStrict, async (req, res, next) => {
  try {
    const userId = requireUserId(req as AuthedRequest);
    const payload = z.object({ messageId: z.string().trim().min(1), text: z.string().trim().min(1).max(2000) }).parse(req.body ?? {});
    const storedAccount = await getStoredInstagramAccount(userId, (req as AuthedRequest).authUser?.email);
    const preference = await readInstagramAutoResponsePreference(userId, [String(storedAccount.accountId ?? ''), String(storedAccount.username ?? '')]);
    if (preference !== false) {
      return res.status(409).json({ message: 'Set Instagram to manual mode before sending a reply.' });
    }
    const ref = firestore.collection('messages').doc(payload.messageId);
    const row = await withTimeout(supabaseFallbackService.getInboundMessage(payload.messageId), 5000, null).catch(() => null);
    const stored = row ? mapStoredInstagramDm(row, [userId]) : null;
    const snapshot = !stored ? await withTimeout(ref.get(), 5000, null) : null;
    const data = stored?.data ?? snapshot?.data();
    if (!data) return res.status(404).json({ message: 'Message not found.' });
    if (data.ownerId !== userId || data.platform !== 'instagram' || data.type !== 'dm') {
      return res.status(404).json({ message: 'Message not found.' });
    }
    try {
      await sendStoredInstagramReply({ userId, message: data, text: payload.text, account: storedAccount });
    } catch (error) {
      if (!(error instanceof InstagramDmDeliveryError)) throw error;
      const { status, message } = describeInstagramReplyFailure(error);
      console.warn('[instagram-inbox] Instagram reply unconfirmed', {
        status: error.httpStatus, code: error.providerCode, subcode: error.providerSubcode, traceId: error.traceId,
      });
      return res.status(status).json({ message });
    }
    const now = new Date();
    try {
      if (stored) {
        await supabaseFallbackService.updateInboundMessage(payload.messageId, { status: 'manual_sent', reply: payload.text, error: null });
      }
      if (!stored || await withTimeout(ref.get(), 3000, null).then(doc => doc?.exists).catch(() => false)) {
        await ref.set({ replyStatus: 'manual_sent', replyText: payload.text, replyError: null, replyAt: now, updatedAt: now }, { merge: true });
      }
    } catch {
      console.warn('[instagram-inbox] Instagram accepted a manual reply, but reply history could not be updated');
    }
    res.json({ message: serializeInstagramMessage(payload.messageId, { ...data, replyStatus: 'manual_sent', replyText: payload.text, replyError: null, replyAt: now, updatedAt: now }) });
  } catch (error) {
    next(error);
  }
});

export default router;
