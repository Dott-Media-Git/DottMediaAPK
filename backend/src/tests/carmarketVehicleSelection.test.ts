import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CARMARKET_AUTOPOST_SOURCES,
  CARMARKET_HIGH_VALUE_MIN_UGX,
  getCarmarketAppListingCandidates,
  hasRecentCarmarketStock,
  isHighValueCarmarketVehicle,
} from '../services/carmarketVehicleSelection';

test('marketplace listing IDs match history regardless of casing', () => {
  const mixed = 'CARMARKET-usr_8205335367722_10864c3d-dfef-46ca-b8f3-50c9d7b8a6ef';
  assert.equal(hasRecentCarmarketStock(mixed, new Set([mixed.toUpperCase()])), true);
  assert.equal(hasRecentCarmarketStock(mixed.toUpperCase(), new Set([mixed])), true);
  assert.equal(hasRecentCarmarketStock('CARMARKET-different', new Set([mixed])), false);
});

test('autopost sources exclude BE FORWARD', () => {
  assert.deepEqual([...CARMARKET_AUTOPOST_SOURCES], ['carmarketplace', 'carbarn', 'milele', 'providence']);
});

test('selects unseen eligible inventory with a real listed currency', () => {
  const match = { id: 'toyota-fresh', year: 2025, make: 'Toyota', model: 'LandCruiser J250', price: 90_000, currency: 'USD' };
  const duplicate = { ...match, id: 'already-posted' };
  const old = { ...match, id: 'old', year: 2015 };
  const currencyUnknown = { ...match, id: 'wrong', currency: '' };
  const invalidId = { ...match, id: 'https://other.example/vehicle' };
  const rows = getCarmarketAppListingCandidates([match, duplicate, old, currencyUnknown, invalidId], new Set(['CARMARKET-ALREADY-POSTED']));
  assert.deepEqual(rows.map(row => ({ id: row.id, year: row.year, usd: row.priceUsd })),
    [{ id: 'toyota-fresh', year: '2025', usd: '90000' }]);
});

test('all autopost inventory must meet the UGX 100 million minimum', () => {
  assert.ok(CARMARKET_HIGH_VALUE_MIN_UGX >= 100_000_000);
  assert.equal(isHighValueCarmarketVehicle({ priceUgx: 99_999_999 }), false);
  assert.equal(isHighValueCarmarketVehicle({ priceUgx: 0 }), false);
  assert.equal(isHighValueCarmarketVehicle({}), false);
  assert.equal(isHighValueCarmarketVehicle({ priceUgx: 100_000_000 }), true);
});
