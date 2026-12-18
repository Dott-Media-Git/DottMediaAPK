const listingIdPattern = /^usr_\d{13}_[a-f0-9-]{36}$/i;

export const carMarketWebsiteHeadline = 'View this vehicle';
// Kept for legacy callers while new Car Market Place ads use direct listings.
export const carMarketWebsite = 'https://cmp.dott-media.org/';

/** Return only canonical, public CarMarketplace listing URLs from post copy. */
export function getCarMarketListingUrl(text: string | undefined): string | null {
  if (!text) return null;
  const match = /https:\/\/app\.dott-media\.org\/vehicle-detail\?id=([A-Za-z0-9_-]+)/i.exec(text);
  const id = match?.[1];
  if (!id || !listingIdPattern.test(id)) return null;
  return `https://app.dott-media.org/vehicle-detail?id=${encodeURIComponent(id)}`;
}

export function buildCarMarketWebsiteCreative(input: {
  pageId: string;
  instagramId?: string;
  imageHash: string;
  listingUrl: string;
  caption?: string;
}) {
  const listingUrl = getCarMarketListingUrl(input.listingUrl);
  if (!listingUrl) throw new Error('A valid CarMarketplace vehicle listing URL is required.');

  const caption = (input.caption ?? '')
    .replace(/https?:\/\/[^\s<>]+/gi, '')
    .trim()
    .slice(0, 1700)
    .trimEnd();
  return {
    page_id: input.pageId,
    ...(input.instagramId ? { instagram_user_id: input.instagramId } : {}),
    link_data: {
      link: listingUrl,
      name: carMarketWebsiteHeadline,
      message: [caption, carMarketWebsiteHeadline].filter(Boolean).join('\n\n'),
      image_hash: input.imageHash,
      call_to_action: { type: 'LEARN_MORE', value: { link: listingUrl } },
    },
  };
}
