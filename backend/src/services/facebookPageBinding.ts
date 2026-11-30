type PageRow = { user_id?: unknown; accounts?: { facebook?: { webhookEventsOnly?: unknown } } };
type PageControl = { status?: unknown; payload?: { ownerId?: unknown; messengerAutoReplySince?: unknown } } | null;

export type FacebookPageBinding = {
  userId: string;
  eventsOnly: boolean;
  messengerAutoReplySince?: number;
};

export function resolveFacebookPageBinding(rows: PageRow[], control: PageControl): FacebookPageBinding | null {
  if (!Array.isArray(rows) || rows.length === 0 || rows.length >= 20) return null;
  const controlOwner = control?.payload?.ownerId;
  const matches = control ? rows.filter(row => row.user_id === controlOwner) : rows;
  if (matches.length !== 1 || typeof matches[0].user_id !== 'string') return null;
  const userId = matches[0].user_id;
  if (control && (controlOwner !== userId || control.status !== 'events_only')) return null;
  const since = control?.payload?.messengerAutoReplySince;
  return {
    userId,
    eventsOnly: control?.status === 'events_only' || matches[0].accounts?.facebook?.webhookEventsOnly === true,
    ...(typeof since === 'number' && Number.isSafeInteger(since) && since > 0 ? { messengerAutoReplySince: since } : {}),
  };
}
