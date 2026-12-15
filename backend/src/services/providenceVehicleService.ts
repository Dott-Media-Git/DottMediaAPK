import axios from 'axios';
import * as cheerio from 'cheerio';
import type { BeforwardVehicle } from './beforwardVehicleService.js';
import { hasRecentCarmarketStock, isEligibleCarmarketVehicle } from './carmarketVehicleSelection.js';

const ORIGIN = 'https://www.providenceauto.co.uk';
const GALLERY = '/b2c/gallery';
const PREMIUM_MODELS = /\b(?:mercedes-(?:amg-g-?63|benz-g-?(?:450d|580)|maybach)|land-rover-defender|(?:land-rover-)?range-rover(?!-electric)|lexus-(?:lx|gx)(?:-?\d{3}d?)?|toyota-land-cruiser-(?:300|250|prado)|porsche|bentley|nissan-patrol)\b/i;
const UPCOMING = /\b(?:coming soon|upcoming|sold|out of stock|no longer available)\b/i;

const clean = (text: string) => text.replace(/\s+/g, ' ').trim();
const stockNo = (slug: string) => `PROVIDENCE-${slug}`;

function detailUrl(href: string) {
  try {
    const url = new URL(href, ORIGIN);
    if (url.origin !== ORIGIN || !/^\/b2c\/gallery\/[a-z\d-]+$/.test(url.pathname)) return null;
    return { url: `${ORIGIN}${url.pathname}`, slug: url.pathname.split('/').pop()! };
  } catch { return null; }
}

export function isProvidenceVehicleImage(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !/\.(?:jpe?g|png|webp|avif)$/i.test(url.pathname)) return false;
    return (url.origin === ORIGIN && url.pathname.startsWith('/cars/')) ||
      (/^pub-[a-f\d]{32}\.r2\.dev$/i.test(url.hostname) && url.pathname.startsWith('/dossiers/'));
  } catch { return false; }
}

function imageUrl(value: unknown) {
  if (typeof value !== 'string') return '';
  try {
    const url = new URL(value, ORIGIN).href;
    return isProvidenceVehicleImage(url) ? url : '';
  } catch { return ''; }
}

export function providenceVehicleLinks(html: string, recentStockNos?: Set<string>) {
  const $ = cheerio.load(html);
  const links = new Set<string>();
  $('a[href]').each((_, card) => {
    const link = detailUrl($(card).attr('href') ?? '');
    const unavailable = UPCOMING.test(clean($(card).text())) ||
      $(card).find('span').toArray().some(label => UPCOMING.test(clean($(label).text())));
    if (link && PREMIUM_MODELS.test(link.slug) && !unavailable &&
        !hasRecentCarmarketStock(stockNo(link.slug), recentStockNos)) links.add(link.url);
  });
  return [...links];
}

function galleryImages($: cheerio.CheerioAPI) {
  const thumbnails = $('img').toArray().filter(element => /^(?:Thumbnail \d+|.+\s[—–-]\sview 1)$/i.test($(element).attr('alt') ?? ''))
    .map(element => imageUrl($(element).attr('src'))).filter(Boolean);
  if (!thumbnails.length) return [];

  // The public page shows a few thumbnails in HTML and sends the full gallery in its browser payload.
  const embedded = $('script').toArray().flatMap(element => {
    const match = $(element).text().match(/^self\.__next_f\.push\(([\s\S]+)\)\s*;?$/);
    if (!match) return [];
    try {
      const payload = JSON.parse(match[1]);
      return typeof payload[1] === 'string' ? [payload[1]] : [];
    } catch { return []; }
  }).join('');
  const fullGallery = Array.from(embedded.matchAll(/"images"\s*:\s*(\[(?:\s*"(?:[^"\\]|\\.)*"\s*,?)*\])/g)).flatMap(match => {
    try {
      const photos: string[] = JSON.parse(match[1]).map(imageUrl).filter(Boolean);
      return photos.includes(thumbnails[0]) ? [photos] : [];
    } catch { return []; }
  }).sort((a, b) => b.length - a.length)[0] ?? [];
  return [...new Set([thumbnails[0], ...fullGallery, ...thumbnails.slice(1)])].slice(0, 10);
}

export function parseProvidenceVehicle(html: string, url: string, enquiryUrl: string): BeforwardVehicle | null {
  const listing = detailUrl(url);
  if (!listing || !PREMIUM_MODELS.test(listing.slug)) return null;
  const $ = cheerio.load(html);
  const heading = clean($('h1').first().text());
  if (!heading || UPCOMING.test(clean($('h1').first().parent().text()))) return null;
  const year = heading.match(/\b((?:19|20)\d{2})$/)?.[1];
  if (!year) return null;
  const model = heading.replace(/\s+(?:19|20)\d{2}$/, '');
  const spec = (label: string) => clean($('dt').filter((_, element) => clean($(element).text()) === label).first().next('dd').text());
  const steering = spec('Steering');
  if (!/\b(?:RHD|right[- ]hand drive)\b/i.test(steering) || /\b(?:LHD|left[- ]hand drive)\b/i.test(steering)) return null;
  const trim = spec('Variant / Trim');
  const extraTrim = trim && trim.length <= 45 && !/^standard(?: specification)?$/i.test(trim) &&
    !model.toLowerCase().includes(trim.toLowerCase()) ? ` ${trim}` : '';
  const title = `${year} ${model}${extraTrim}`;
  if (!isEligibleCarmarketVehicle({ title, summary: { year } })) return null;
  const images = galleryImages($);
  if (!images.length) return null;
  const fuel = spec('Fuel System');
  const origin = spec('Origin');
  const facts = ['Right-hand drive', fuel && fuel.length < 24 ? fuel : '', origin && origin.length < 28 ? `Origin ${origin}` : ''].filter(Boolean).join(' · ');
  return {
    title, stockNo: stockNo(listing.slug), source: 'Providence Auto', url: listing.url, images,
    summary: { year, steering, fuel, origin },
    description: `${title}\n${facts}\n\nImport on request through Providence Auto. DM Car Market Place to confirm availability and get a Uganda landed-price quote.\n${enquiryUrl}`,
  };
}

export async function pickProvidenceVehicle(enquiryUrl: string, options: { recentStockNos?: Set<string> } = {}) {
  const fetchPage = async (url: string) => {
    const response = await axios.get<string>(url, { timeout: 8000, maxRedirects: 0, maxContentLength: 3_000_000 });
    return response.data;
  };
  const links = providenceVehicleLinks(await fetchPage(`${ORIGIN}${GALLERY}`), options.recentStockNos);
  for (let index = 0; index < links.length; index += 3) {
    const group = await Promise.allSettled(links.slice(index, index + 3).map(async url => parseProvidenceVehicle(await fetchPage(url), url, enquiryUrl)));
    for (const result of group) if (result.status === 'fulfilled' && result.value) return result.value;
  }
  throw new Error('No unseen premium right-hand-drive Providence Auto listing with photos');
}
