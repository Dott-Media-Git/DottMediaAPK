import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { requireFirebaseStrict, type AuthedRequest } from '../middleware/firebaseAuth';
import { supabaseFallbackService } from '../services/supabaseFallbackService';
import { carMarketAdsOwnerId } from '../services/carMarketAdsAccount';
import { fetchCarmarketAppVehicle } from '../services/beforwardVehicleService';
import { catalogError, catalogIdSchema, CatalogError, createMetaVehicleCatalogClient, inventoryInput } from '../services/metaVehicleCatalog';

const router = Router();
router.use('/social/facebook/catalogs', requireFirebaseStrict);

async function clientFor(req: Request) {
  const owner = (req as AuthedRequest).authUser?.uid;
  if (!owner) throw new CatalogError(401, 'Please sign in again.');
  const connection = await supabaseFallbackService.getSocialAccounts(owner, { includePrivate: true });
  const facebook = connection?.socialAccounts?.facebook as { userAccessToken?: string; pageId?: string } | undefined;
  if (!facebook?.pageId || !facebook?.userAccessToken) {
    throw new CatalogError(403, 'Connect Facebook with Meta Business Login in Social Integrations first.');
  }
  return createMetaVehicleCatalogClient(facebook.userAccessToken);
}

function respondError(res: Response, error: unknown) {
  const safe = catalogError(error);
  return res.status(safe.status).json({ message: safe.message });
}

router.get('/social/facebook/catalogs', async (req, res) => {
  try {
    const client = await clientFor(req);
    const catalogs = await client.listCatalogs();
    return res.set('Cache-Control', 'no-store').json({
      catalogs, canImportCarMarket: (req as AuthedRequest).authUser?.uid === carMarketAdsOwnerId,
    });
  } catch (error) { return respondError(res, error); }
});

router.post('/social/facebook/catalogs/car-market-preview', async (req, res) => {
  if ((req as AuthedRequest).authUser?.uid !== carMarketAdsOwnerId) {
    return res.status(403).json({ message: 'Car Market Place listing import is available on the Car Market Place account.' });
  }
  const input = z.object({ listingUrl: z.string().max(500).url() }).safeParse(req.body);
  if (!input.success) return res.status(400).json({ message: 'Enter a Car Market Place listing link.' });
  const url = new URL(input.data.listingUrl);
  const id = url.searchParams.get('id') ?? '';
  if (url.origin !== 'https://app.dott-media.org' || url.username || url.password ||
      url.pathname !== '/vehicle-detail' || !/^[a-z0-9_-]{1,90}$/i.test(id)) {
    return res.status(400).json({ message: 'Use the vehicle detail link from app.dott-media.org.' });
  }
  try {
    const canonical = new URL('/vehicle-detail', 'https://app.dott-media.org');
    canonical.searchParams.set('id', id);
    const listing = await fetchCarmarketAppVehicle(canonical.toString());
    const quotedUsd = listing.priceUsd?.replace(/[,$\s]/g, '') ?? '';
    const ugx = listing.priceUgx && listing.priceUgx > 0 ? String(listing.priceUgx) : '';
    return res.set('Cache-Control', 'no-store').json({
      stockId: listing.stockNo, title: listing.title, description: listing.description || '',
      year: listing.summary.year || '', mileage: listing.summary.mileage || '', mileageUnit: 'MI',
      listingUrl: canonical.toString(), images: listing.images, price: ugx || (/^\d+(\.\d+)?$/.test(quotedUsd) ? quotedUsd : ''),
      currency: ugx ? 'UGX' : quotedUsd ? 'USD' : '', country: 'UG',
    });
  } catch {
    return res.status(502).json({ message: 'Could not load that Car Market Place listing. Check that it is still public.' });
  }
});

router.post('/social/facebook/catalogs/:catalogId/vehicles', async (req, res) => {
  const catalogId = catalogIdSchema.safeParse(req.params.catalogId);
  const item = inventoryInput.safeParse(req.body);
  if (!catalogId.success) return res.status(400).json({ message: 'Choose a valid vehicle catalog.' });
  if (!item.success) {
    return res.status(400).json({ message: `Check the vehicle details. Invalid or missing fields: ${[...new Set(item.error.issues.map(i => i.path[0]).filter(Boolean))].join(', ')}.` });
  }
  try {
    const client = await clientFor(req);
    return res.status(202).json(await client.submit(catalogId.data, item.data));
  } catch (error) { return respondError(res, error); }
});

router.post('/social/facebook/catalogs/:catalogId/status', async (req, res) => {
  const catalogId = catalogIdSchema.safeParse(req.params.catalogId);
  const request = z.object({ handle: z.string().min(1).max(512).regex(/^[a-z0-9_=+/-]+$/i) }).safeParse(req.body);
  if (!catalogId.success || !request.success) return res.status(400).json({ message: 'Invalid catalog sync reference.' });
  try {
    const client = await clientFor(req);
    return res.set('Cache-Control', 'no-store').json({ status: await client.status(catalogId.data, request.data.handle) });
  } catch (error) { return respondError(res, error); }
});

export default router;
