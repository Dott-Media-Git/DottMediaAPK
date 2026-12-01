import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMetaVehicleCatalogClient, inventoryBatch, inventoryInput } from '../services/metaVehicleCatalog';

const vehicle = {
  operation: 'sync', stockId: 'DEALER-104', title: '2021 Ford Ranger', description: 'Used Ford Ranger',
  make: 'Ford', model: 'Ranger', year: '2021', vin: 'DEMOCHASSIS001', exteriorColor: 'White',
  bodyStyle: 'PICKUP', condition: 'USED', mileage: '12300', mileageUnit: 'KM', price: '110000000', currency: 'UGX',
  listingUrl: 'https://inventory.example/listings/104', images: ['https://inventory.example/listings/104.jpg'],
  streetAddress: '10 Example Road', city: 'Kampala', region: 'Kampala', country: 'UG',
};

test('a stable stock ID upserts the intended vehicle in the quoted currency', () => {
  const batch = inventoryBatch(inventoryInput.parse(vehicle));
  assert.equal(batch.item_type, 'VEHICLE');
  assert.equal(batch.allow_upsert, 'true');
  const [request] = JSON.parse(batch.requests);
  assert.equal(request.method, 'UPDATE');
  assert.equal(request.data.vehicle_id, vehicle.stockId);
  assert.equal(request.data.price, '110000000 UGX');
  assert.deepEqual(request.data.mileage, { value: '12300', unit: 'KM' });
  assert.deepEqual(request.data.image, [{ url: vehicle.images[0] }]);
  assert.deepEqual(request.data.address, { addr1: vehicle.streetAddress, city: vehicle.city, region: vehicle.region, country: vehicle.country });
  assert.equal(inventoryInput.safeParse({ ...vehicle, streetAddress: '' }).success, false);
  assert.equal(inventoryInput.safeParse({ ...vehicle, region: '' }).success, false);
  assert.equal(inventoryInput.safeParse({ ...vehicle, listingUrl: 'not-a-url' }).success, false);
  assert.equal(inventoryInput.safeParse({ ...vehicle, images: ['http://inventory.example/car.jpg'] }).success, false);
});

test('availability-only updates never create an item', () => {
  const batch = inventoryBatch(inventoryInput.parse({ operation: 'unavailable', stockId: vehicle.stockId }));
  assert.equal(batch.allow_upsert, 'false');
  assert.deepEqual(JSON.parse(batch.requests), [
    { method: 'UPDATE', data: { vehicle_id: vehicle.stockId, availability: 'NOT_AVAILABLE' } },
  ]);
});

function graphFixture() {
  const writes: string[] = [];
  let canManage = true;
  let result: Record<string, unknown> = { status: 'pending' };
  const graph = {
    async get(path: string) {
      if (path === 'me/permissions') {
        return { data: { data: [{ permission: 'catalog_management', status: canManage ? 'granted' : 'declined' }] } };
      }
      if (path === 'me/businesses') return { data: { data: [{
        id: '10', name: 'Dealer', owned_product_catalogs: { data: [
          { id: '70', name: 'Vehicles', vertical: 'vehicles' },
          { id: '71', name: 'Products', vertical: 'commerce' },
        ] },
      }] } };
      if (path === '70/check_batch_request_status') return { data: { data: [result] } };
      throw Error('Unexpected Graph request');
    },
    async post(path: string) {
      writes.push(path);
      return { data: { handles: ['sync-test-handle'] } };
    },
  } as unknown as NonNullable<Parameters<typeof createMetaVehicleCatalogClient>[1]>;
  return {
    client: createMetaVehicleCatalogClient('example-token', graph),
    writes,
    revokePermission: () => { canManage = false; },
    finish: (value: Record<string, unknown>) => { result = value; },
  };
}

test('submission uses only accessible vehicle catalogs for the signed-in connection', async () => {
  const { client, writes, revokePermission } = graphFixture();
  assert.deepEqual(await client.listCatalogs(), [{ id: '70', name: 'Vehicles', businessName: 'Dealer' }]);
  const item = inventoryInput.parse(vehicle);
  await assert.rejects(() => client.submit('71', item), /unavailable/);
  assert.deepEqual(await client.submit('70', item), { handle: 'sync-test-handle', warning: false });
  revokePermission();
  await assert.rejects(() => client.submit('70', item), /grant catalog management/);
  assert.deepEqual(writes, ['70/items_batch']);
});

test('the client distinguishes pending work, successful batches, warnings, and finished batches with invalid items', async () => {
  const { client, finish } = graphFixture();
  assert.equal(await client.status('70', 'sync-test-handle'), 'pending');
  finish({ status: 'finished' });
  assert.equal(await client.status('70', 'sync-test-handle'), 'complete');
  finish({ status: 'finished', warnings: [{ message: 'Warning' }] });
  assert.equal(await client.status('70', 'sync-test-handle'), 'warnings');
  finish({ status: 'finished', errors_total_count: 1 });
  assert.equal(await client.status('70', 'sync-test-handle'), 'failed');
});
