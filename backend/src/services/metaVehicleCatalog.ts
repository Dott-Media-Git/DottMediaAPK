import axios from 'axios';
import { z } from 'zod';

const httpsUrl = z.string().trim().max(2048).url().refine(value => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password && !url.port;
}, 'Use a public HTTPS URL.');
const text = (limit: number) => z.string().trim().min(1).max(limit);
const wholeNumber = z.string().trim().regex(/^\d{1,9}$/).transform(Number);
export const catalogIdSchema = z.string().regex(/^\d{1,32}$/);
const stockId = z.string().trim().regex(/^[a-z0-9._-]{1,100}$/i);
export const inventoryInput = z.discriminatedUnion('operation', [
  z.object({
    operation: z.literal('sync'),
    stockId,
    title: text(150),
    description: text(5000),
    make: text(70),
    model: text(70),
    year: wholeNumber.refine(year => year >= 1900 && year <= new Date().getUTCFullYear() + 2),
    vin: z.string().trim().regex(/^[a-z0-9-]{4,40}$/i),
    exteriorColor: text(60),
    bodyStyle: z.enum(['SUV', 'SEDAN', 'PICKUP', 'COUPE', 'HATCHBACK', 'WAGON', 'VAN', 'CONVERTIBLE', 'OTHER']),
    condition: z.enum(['USED', 'NEW', 'CPO']),
    mileage: wholeNumber,
    mileageUnit: z.enum(['KM', 'MI']),
    price: z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/).refine(price => Number(price) > 0),
    currency: z.string().trim().regex(/^[A-Z]{3}$/),
    listingUrl: httpsUrl,
    images: z.array(httpsUrl).min(1).max(10),
    streetAddress: text(200),
    city: text(100),
    region: text(100),
    country: z.string().trim().regex(/^[A-Z]{2}$/),
  }),
  z.object({ operation: z.literal('unavailable'), stockId }),
]);

export function inventoryBatch(item: z.infer<typeof inventoryInput>) {
  const data = item.operation === 'sync' ? {
    vehicle_id: item.stockId,
    availability: 'AVAILABLE',
    title: item.title,
    description: item.description,
    make: item.make,
    model: item.model,
    year: String(item.year),
    vin: item.vin,
    exterior_color: item.exteriorColor,
    body_style: item.bodyStyle.toLowerCase(),
    state_of_vehicle: item.condition.toLowerCase(),
    mileage: { value: String(item.mileage), unit: item.mileageUnit },
    price: item.price + ' ' + item.currency,
    url: item.listingUrl,
    image: [...new Set(item.images)].map(url => ({ url })),
    address: { addr1: item.streetAddress, city: item.city, region: item.region, country: item.country },
  } : { vehicle_id: item.stockId, availability: 'NOT_AVAILABLE' };
  return {
    item_type: 'VEHICLE',
    allow_upsert: String(item.operation === 'sync'),
    requests: JSON.stringify([{ method: 'UPDATE', data }]),
  };
}

type Catalog = { id: string; name: string; vertical: string };
type GraphPage<T> = { data?: T[]; paging?: { next?: string; cursors?: { after?: string } } };
type Business = {
  id: string;
  name: string;
  owned_product_catalogs?: GraphPage<Catalog>;
  client_product_catalogs?: GraphPage<Catalog>;
};
type MetaCatalogClient = Pick<ReturnType<typeof axios.create>, 'get' | 'post'>;

export class CatalogError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function catalogError(error: unknown) {
  if (error instanceof CatalogError) return error;
  if (axios.isAxiosError(error)) {
    const providerCode = error.response?.data?.error?.code;
    if (providerCode === 190) return new CatalogError(403, 'Reconnect Facebook in Social Integrations to renew catalog access.');
    if (providerCode === 10 || providerCode === 200) {
      return new CatalogError(403, 'Meta denied catalog access. Ask your business admin to grant catalog management access.');
    }
    if (providerCode === 100) return new CatalogError(400, 'Meta rejected the catalog request. Check the catalog type and vehicle details.');
  }
  return new CatalogError(502, 'Dotti could not confirm the result with Meta. Check Commerce Manager before retrying.');
}

export function createMetaVehicleCatalogClient(token: string, client?: MetaCatalogClient) {
  const graph = client ?? axios.create({
    baseURL: `https://graph.facebook.com/${process.env.META_GRAPH_VERSION ?? 'v23.0'}`,
    headers: { Authorization: `Bearer ${token}` },
    timeout: 9000,
    maxRedirects: 0,
  });
  const read = async <T>(path: string, params: Record<string, unknown>) => (await graph.get<T>(path, { params })).data;

  async function listCatalogs() {
    const permissions = await read<GraphPage<{ permission: string; status: string }>>('me/permissions', { limit: 100 });
    if (!permissions.data?.some(entry => entry.permission === 'catalog_management' && entry.status === 'granted')) {
      throw new CatalogError(403, 'Reconnect Facebook and grant catalog management access to use Meta Vehicle Catalogs.');
    }
    const catalogs = new Map<string, { id: string; name: string; businessName: string }>();
    const fields = 'id,name,vertical';
    let after: string | undefined;
    do {
      const businesses = await read<GraphPage<Business>>('me/businesses', {
        limit: 50, after, fields: `id,name,owned_product_catalogs.limit(100){${fields}},client_product_catalogs.limit(100){${fields}}`,
      });
      for (const business of businesses.data ?? []) {
        if (!catalogIdSchema.safeParse(business.id).success) continue;
        for (const edge of ['owned_product_catalogs', 'client_product_catalogs'] as const) {
          let page = business[edge];
          while (page) {
            for (const catalog of page.data ?? []) {
              if (catalog.vertical === 'vehicles' && catalogIdSchema.safeParse(catalog.id).success) {
                catalogs.set(catalog.id, { id: catalog.id, name: catalog.name, businessName: business.name });
              }
            }
            const cursor: string | undefined = page.paging?.next ? page.paging.cursors?.after : undefined;
            page = cursor ? await read<GraphPage<Catalog>>(`${business.id}/${edge}`, { fields, limit: 100, after: cursor }) : undefined;
          }
        }
      }
      after = businesses.paging?.next ? businesses.paging.cursors?.after : undefined;
    } while (after);
    return [...catalogs.values()];
  }

  async function requireCatalog(catalogId: string) {
    const catalog = (await listCatalogs()).find(entry => entry.id === catalogId);
    if (!catalog) throw new CatalogError(403, 'This vehicle catalog is unavailable to the connected Facebook account.');
    return catalog;
  }

  return {
    listCatalogs,
    async submit(catalogId: string, item: z.infer<typeof inventoryInput>) {
      await requireCatalog(catalogId);
      const { data } = await graph.post<{ handles?: string[]; validation_status?: { errors?: unknown[]; warnings?: unknown[] }[] }>(
        `${catalogId}/items_batch`, new URLSearchParams(inventoryBatch(item)),
      );
      if (data.validation_status?.some(row => row.errors?.length) || !data.handles?.[0]) {
        throw new CatalogError(422, 'Meta could not accept this vehicle. Check its stock ID and details in Commerce Manager.');
      }
      return { handle: data.handles[0], warning: Boolean(data.validation_status?.some(row => row.warnings?.length)) };
    },
    async status(catalogId: string, handle: string) {
      await requireCatalog(catalogId);
      const result = await read<GraphPage<{ status?: string; warnings?: unknown[]; errors_total_count?: number; ids_of_invalid_requests?: unknown[] }>>(
        `${catalogId}/check_batch_request_status`,
        { handle, fields: 'status,errors_total_count,warnings,ids_of_invalid_requests', load_ids_of_invalid_requests: true },
      );
      const state = result.data?.[0];
      if (!state) throw new CatalogError(404, 'Meta has not returned a status for this submission yet.');
      const status = state.status?.toUpperCase().replaceAll(' ', '_');
      if (state.ids_of_invalid_requests?.length || Number(state.errors_total_count ?? 0) > 0 || status === 'FAILED') return 'failed';
      if (status === 'FINISHED' || status === 'COMPLETED') return state.warnings?.length ? 'warnings' : 'complete';
      return 'pending';
    },
  };
}
