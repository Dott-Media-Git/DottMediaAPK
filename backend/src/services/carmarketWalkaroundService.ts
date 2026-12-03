import axios, { type AxiosInstance } from 'axios';

const marketplaceOrigin = 'https://app.dott-media.org';
const uploadOrigin = 'https://uj4wagwdeb4myeuj.public.blob.vercel-storage.com';
const marketplaceHttp = axios.create({ timeout: 8_000, maxRedirects: 0, maxContentLength: 2_000_000 });
const listingIdPattern = /^[a-z0-9_-]{1,90}$/i;
const detailBatchSize = 8;

type PublicListing = { id: string; year: number; make: string; model: string; price?: number; currency?: string };
type ListingsPage = { cars: PublicListing[]; cursor?: string | null };
type Walkaround = { videoUrl: string; caption: string };

function readListingDetail(html: string, id: string): Record<string, unknown> | undefined {
  // The public detail page streams listing data as JSON strings in Next.js script tags.
  const parts: string[] = [];
  for (const match of html.matchAll(/self\.__next_f\.push\((\[1,.*?\])\)<\/script>/gs)) {
    try {
      const [, part] = JSON.parse(match[1]);
      if (typeof part === 'string') parts.push(part);
    } catch {
      // A malformed or unrelated script can't provide a listing.
    }
  }
  for (const line of parts.join('').split('\n')) {
    const start = line.indexOf(':') + 1;
    if (start === 0 || !/^[\[{]/.test(line.slice(start))) continue;
    try {
      const nodes: unknown[] = [JSON.parse(line.slice(start))];
      while (nodes.length) {
        const node = nodes.pop();
        if (!node || typeof node !== 'object') continue;
        const object = node as Record<string, unknown>;
        if (object.id === id && 'videoUrl' in object) return object;
        nodes.push(...Object.values(object));
      }
    } catch {
      // Flight rows can also contain non-JSON references.
    }
  }
}

function buildCaption(listing: PublicListing, detail: Record<string, unknown>, listingUrl: URL) {
  const title = [listing.year, listing.make, listing.model].join(' ');
  const description = typeof detail.description === 'string' && detail.description !== '$undefined'
    ? detail.description.trim().slice(0, 1_550)
    : '';
  const price = typeof listing.price === 'number' && Number.isFinite(listing.price) && listing.price > 0
    && typeof listing.currency === 'string' && /^[A-Z]{3}$/.test(listing.currency)
    ? 'Price: ' + listing.currency + ' ' + new Intl.NumberFormat('en-US').format(listing.price)
    : '';
  return [title + ' | Vehicle walkaround', description, price, 'View listing: ' + listingUrl.href,
    '#CarMarketPlace #CarWalkaround'].filter(Boolean).join('\n\n');
}

export async function pickCarmarketWalkaround(
  recentVideos: ReadonlySet<string>,
  http: Pick<AxiosInstance, 'get' | 'head'> = marketplaceHttp,
): Promise<Walkaround | undefined> {
  const signal = AbortSignal.timeout(40_000);
  const seenListings = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  const readWalkaround = async (listing: PublicListing): Promise<Walkaround | undefined> => {
    const listingUrl = new URL('/vehicle-detail', marketplaceOrigin);
    listingUrl.searchParams.set('id', listing.id);
    try {
      const { data: html } = await http.get<string>(listingUrl.href, { signal, responseType: 'text' });
      const detail = readListingDetail(html, listing.id);
      if (typeof detail?.videoUrl !== 'string' || !URL.canParse(detail.videoUrl)) return;

      const video = new URL(detail.videoUrl);
      const expectedPath = '/vehicles/' + listing.id + '/walkaround';
      if (video.origin !== uploadOrigin || video.username || video.password || video.search || video.hash
        || ![expectedPath + '.mp4', expectedPath + '.mov'].includes(video.pathname)
        || recentVideos.has(video.href)) return;

      const { headers } = await http.head(video.href, { signal });
      const contentType = String(headers['content-type'] ?? '').split(';')[0].toLowerCase().trim();
      if (!['video/mp4', 'video/quicktime'].includes(contentType)) return;
      return { videoUrl: video.href, caption: buildCaption(listing, detail, listingUrl) };
    } catch {
      // If a listing or its upload is unavailable, keep checking the other listings.
      return;
    }
  };

  do {
    const apiUrl = new URL('/api/listings', marketplaceOrigin);
    if (cursor) apiUrl.searchParams.set('cursor', cursor);
    const { data } = await http.get<ListingsPage>(apiUrl.href, { signal });
    if (!Array.isArray(data?.cars)) throw new Error('Car Market Place returned an invalid listing feed.');
    const listings = data.cars.filter(listing => {
      if (!listing || typeof listing.id !== 'string' || !listingIdPattern.test(listing.id)
        || typeof listing.make !== 'string' || typeof listing.model !== 'string'
        || !Number.isInteger(listing.year) || seenListings.has(listing.id)) return false;
      seenListings.add(listing.id);
      return true;
    });
    for (let offset = 0; offset < listings.length && !signal.aborted; offset += detailBatchSize) {
      const candidates = await Promise.all(listings.slice(offset, offset + detailBatchSize).map(readWalkaround));
      const selected = candidates.find(candidate => candidate !== undefined);
      if (selected) return selected;
    }
    cursor = typeof data.cursor === 'string' && data.cursor && data.cursor.length <= 2_048 ? data.cursor : undefined;
    if (!cursor || seenCursors.has(cursor)) return;
    seenCursors.add(cursor);
  } while (!signal.aborted);
}
