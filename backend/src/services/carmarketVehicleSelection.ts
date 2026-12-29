// Keep the channel focused on modern executive cars and substantial SUVs.
const preferredModels = /\b(?:jeep[ -]+wrangler|lexus|mercedes(?:[ -]benz)?|bmw|audi|porsche|volvo|land[ -]rover|range[ -]rover|jaguar|toyota[ -]+(?:land[ -]*cruiser|prado|harrier|rav[ -]?4|fortuner|highlander|camry|crown|mark[ -]?x|alphard|vellfire)|nissan[ -]+(?:x[ -]?trail|patrol|murano|fuga|skyline)|mazda[ -]+(?:cx[ -]?[5689]|6|atenza)|honda[ -]+(?:cr[ -]?v|accord)|mitsubishi[ -]+(?:pajero|outlander)|subaru[ -]+(?:forester|outback|legacy)|volkswagen[ -]+(?:tiguan|touareg|passat))\b/i;

export const isPreferredCarmarketModel = (title: string): boolean => preferredModels.test(title);

// Listing identifiers from the marketplace include lowercase UUIDs. Compare
// them consistently with the normalized keys kept in posting history.
export function hasRecentCarmarketStock(stockNo: string | null | undefined, recentStockNos?: Set<string>): boolean {
  if (!stockNo || !recentStockNos?.size) return false;
  const normalized = stockNo.trim().toUpperCase();
  return [...recentStockNos].some(value => value.trim().toUpperCase() === normalized);
}

export const CARMARKET_AUTOPOST_SOURCES = ['carmarketplace', 'carbarn', 'milele', 'providence'] as const;
export const isProvidenceImportCaption = (caption?: string) => Boolean(caption?.includes('Import on request through Providence Auto.'));

const REQUIRED_CARMARKET_MINIMUM_UGX = 100_000_000;
const configuredHighValueMinimum = Number(process.env.CARMARKET_HIGH_VALUE_MIN_UGX ?? REQUIRED_CARMARKET_MINIMUM_UGX);
// Configuration may raise the business minimum but cannot lower it.
export const CARMARKET_HIGH_VALUE_MIN_UGX = Number.isFinite(configuredHighValueMinimum)
  ? Math.max(configuredHighValueMinimum, REQUIRED_CARMARKET_MINIMUM_UGX)
  : REQUIRED_CARMARKET_MINIMUM_UGX;

export function isHighValueCarmarketVehicle(vehicle: { priceUgx?: number }): boolean {
  return Number.isFinite(vehicle.priceUgx) && Number(vehicle.priceUgx) >= CARMARKET_HIGH_VALUE_MIN_UGX;
}

export function isEligibleCarmarketVehicle(vehicle: {
  title: string;
  summary: Record<string, string>;
  priceUgx?: number;
}): boolean {
  const yearText = vehicle.summary.year || vehicle.title;
  const years = Array.from(yearText.matchAll(/\b(?:19|20)\d{2}\b/g), match => Number(match[0]));
  // Unknown or conflicting years must not silently admit an older vehicle.
  return years.length > 0 && years.every(year => year >= 2016 && year <= new Date().getFullYear() + 1)
    && isPreferredCarmarketModel(vehicle.title);
}

export function getCarmarketAppListingCandidates(rows: unknown[], recentStockNos?: Set<string>) {
  return rows.flatMap(row => {
    if (!row || typeof row !== 'object') return [];
    const listing = row as Record<string, unknown>;
    const id = typeof listing.id === 'string' ? listing.id : '';
    if (!/^[\w-]{1,140}$/.test(id) || hasRecentCarmarketStock('CARMARKET-' + id, recentStockNos)) return [];
    const year = typeof listing.year === 'number' ? String(listing.year) : '';
    const title = [listing.make, listing.model].filter(value => typeof value === 'string').join(' ').trim();
    if (!year || !isEligibleCarmarketVehicle({ title, summary: { year } })) return [];
    const amount = typeof listing.price === 'number' && Number.isFinite(listing.price) && listing.price > 0 ? listing.price : undefined;
    const currency = typeof listing.currency === 'string' ? listing.currency.trim().toUpperCase() : '';
    if (!amount || !['USD', 'UGX'].includes(currency)) return [];
    return [{ id, year, priceUsd: currency === 'USD' ? String(amount) : undefined, priceUgx: currency === 'UGX' ? amount : undefined }];
  });
}
