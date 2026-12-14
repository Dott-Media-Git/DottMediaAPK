import { DOTT_ENERGY_OWNER_ID } from '../services/dottEnergyReplyScope.js';

const REPLY_SCOPES = ['threads_read_replies', 'threads_manage_replies'];

export function isThreadsReviewUser(userId: string | undefined, reviewUserIds: string) {
  return Boolean(userId && reviewUserIds.split(',').some(id => id.trim() === userId));
}

/** Request additional permissions only for accounts using those features. */
export function threadsScopesForUser(base: string[], userId: string | undefined, reviewUserIds: string): string[] {
  if (isThreadsReviewUser(userId, reviewUserIds)) {
    return Array.from(new Set([...base, ...REPLY_SCOPES, 'threads_manage_insights']));
  }
  return userId === DOTT_ENERGY_OWNER_ID ? Array.from(new Set([...base, ...REPLY_SCOPES])) : [...base];
}
