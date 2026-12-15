type EventRecord = { id: string; channel: string; senderId: string; message: string; messageType: string;
  status: string; payload: Record<string, unknown> };

export type FacebookPageMessage = {
  id: string; pageId: string; ownerId: string; senderId: string; message: string; timestamp: number;
};
export type FacebookPageComment = {
  id: string; commentId: string; pageId: string; ownerId: string; message: string; timestamp?: number; isTopLevel: boolean; postText?: string;
};

export function isInMessengerReplyWindow(timestamp: number, now = Date.now()) {
  return Number.isFinite(timestamp) && timestamp <= now + 60_000 && now - timestamp < 24 * 60 * 60_000;
}

export async function storeFacebookPageEvents(body: any, dependencies: {
  findOwner: (pageId: string) => Promise<string | null>;
  reserve: (event: EventRecord) => Promise<boolean>;
  onNewMessage?: (message: FacebookPageMessage) => Promise<void>;
  onNewComment?: (comment: FacebookPageComment) => Promise<void>;
}) {
  for (const entry of body.entry) {
    const pageId = String(entry?.id ?? '');
    const ownerId = await dependencies.findOwner(pageId);
    if (!ownerId) continue;
    for (const change of entry.changes ?? []) {
      const value = change?.value;
      const id = String(value?.comment_id ?? '');
      const senderId = String(value?.from?.id ?? '');
      if (change?.field !== 'feed' || value?.item !== 'comment' || !id || !value?.message || senderId === pageId) continue;
      if (value?.verb && value.verb !== 'add') continue;
      const recordId = `facebook_page_comment_${pageId}_${id}`;
      const stored = await dependencies.reserve({ id: recordId, channel: 'facebook',
        senderId: senderId || 'unknown', message: String(value.message), messageType: 'comment', status: 'received',
        payload: { ownerId, accountId: pageId, commentId: id, source: 'page_webhook' } });
      if (stored && senderId) {
        const created = Number(value.created_time ?? 0);
        const timestamp = created > 1e12 ? created : created * 1000;
        await dependencies.onNewComment?.({ id: recordId, commentId: id, ownerId, pageId,
          message: String(value.message), timestamp: timestamp || undefined,
          isTopLevel: !value.parent_id || String(value.parent_id) === String(value.post_id ?? ''),
          postText: typeof value.post?.message === 'string' ? value.post.message : undefined });
      }
    }
    for (const event of entry.messaging ?? []) {
      const senderId = String(event?.sender?.id ?? '');
      const id = String(event?.message?.mid ?? '');
      if (!id || !senderId || senderId === pageId || event?.message?.is_echo || !event?.message?.text) continue;
      if (event?.recipient?.id && String(event.recipient.id) !== pageId) continue;
      const recordId = `facebook_page_dm_${pageId}_${id}`;
      const message = String(event.message.text).trim();
      if (!message) continue;
      const stored = await dependencies.reserve({ id: recordId, channel: 'facebook',
        senderId, message, messageType: 'dm', status: 'received',
        payload: { ownerId, accountId: pageId, source: 'page_webhook' } });
      const timestamp = Number(event.timestamp);
      if (stored && String(event?.recipient?.id ?? '') === pageId && isInMessengerReplyWindow(timestamp)) {
        await dependencies.onNewMessage?.({ id: recordId, pageId, ownerId, senderId, message, timestamp });
      }
    }
  }
}
