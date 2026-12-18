import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isExpectedInstagramAccount } from '../services/metaAdsRotationIdentity.js';

test('rotation binds the Page to the selected Instagram account by stable numeric ID', () => {
  assert.equal(isExpectedInstagramAccount('17841414110816982', '17841414110816982'), true);
  assert.equal(isExpectedInstagramAccount('17841414110816982', '17841414110816983'), false);
  assert.equal(isExpectedInstagramAccount('carmarketplace_uganda', '17841414110816982'), false);
  assert.equal(isExpectedInstagramAccount('17841414110816982', ''), false);
});
