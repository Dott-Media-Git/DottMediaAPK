export const DOTT_ENERGY_OWNER_ID = 'LVR7p3WzdFM51ds92Kacf6S40og2';
export const DOTT_ENERGY_PAGE_ID = '1165009866702868';
export const DOTT_ENERGY_INSTAGRAM_ID = '17841433799368009';
export const DOTT_ENERGY_THREADS_ID = '27610824738535971';
export const DOTT_ENERGY_HANDLE = 'dottenergy100';

export function dottEnergyRepliesSince() {
  const timestamp = Date.parse(process.env.DOTT_ENERGY_AI_REPLIES_FROM ?? '');
  return Number.isFinite(timestamp) ? timestamp : undefined;
}
