import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildCarMarketWebsiteCreative,
  getCarMarketListingUrl,
  carMarketWebsiteHeadline,
} from '../services/metaAdsRotationWebsite.js';

const listingUrl = 'https://app.dott-media.org/vehicle-detail?id=usr_8202911685400_143fa0be-3692-47ff-b0ea-3cae2baea1c9';

test('only published CarMarketplace listing links are accepted', () => {
  assert.equal(getCarMarketListingUrl(`Toyota Land Cruiser\n${listingUrl}`), listingUrl);
  assert.equal(getCarMarketListingUrl('https://cmp.dott-media.org/'), null);
  assert.equal(getCarMarketListingUrl('https://example.com/vehicle-detail?id=usr_8202911685400_143fa0be-3692-47ff-b0ea-3cae2baea1c9'), null);
  assert.equal(getCarMarketListingUrl('https://app.dott-media.org/vehicle-detail?id=not-a-listing'), null);
});

test('ad card and CTA both point directly to the selected vehicle listing', () => {
  const story = buildCarMarketWebsiteCreative({
    pageId: '1', instagramId: '2', imageHash: 'photo-hash', listingUrl,
    caption: `Toyota Land Cruiser 🌟\n${listingUrl}`,
  });
  assert.equal(story.instagram_user_id, '2');
  assert.equal(story.link_data.name, carMarketWebsiteHeadline);
  assert.equal(story.link_data.link, listingUrl);
  assert.equal(story.link_data.call_to_action.value.link, listingUrl);
  assert.equal(story.link_data.message, `Toyota Land Cruiser 🌟\n\n${carMarketWebsiteHeadline}`);
});

test('creative builder refuses non-listing destinations', () => {
  assert.throws(() => buildCarMarketWebsiteCreative({
    pageId: '1', imageHash: 'photo-hash', listingUrl: 'https://cmp.dott-media.org/',
  }), /valid CarMarketplace vehicle listing URL/);
});
