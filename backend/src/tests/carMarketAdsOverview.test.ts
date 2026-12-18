import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarizeCarMarketAds } from '../services/carMarketAdsOverview.js';
import { getCarMarketListingUrl } from '../services/metaAdsRotationWebsite.js';

test('combines the 30-day website ad reports and keeps link clicks distinct from conversions', () => {
  const window = { since: '2026-10-26', until: '2026-11-24' };
  const website = 'https://cmp.dott-media.org/';
  const ad = {
    creative: { object_story_spec: { link_data: { link: website } } },
    overview_report: { data: [
      { date_start: window.since, date_stop: window.until, impressions: '20', actions: [
        { action_type: 'post_engagement', value: '4' },
        { action_type: 'page_engagement', value: '4' },
        { action_type: 'link_click', value: '2' },
        { action_type: 'lead', value: '1' },
        { action_type: 'offsite_conversion.fb_pixel_lead', value: '1' },
      ] },
      { date_start: '2026-10-25', date_stop: '2026-10-25', impressions: '90' },
    ] },
  };
  const secondAd = {
    ...ad,
    overview_report: { data: [{ date_start: '2026-11-23', date_stop: '2026-11-23', impressions: '7' }] },
  };
  assert.deepEqual(summarizeCarMarketAds([
    ad, secondAd, { ...ad, creative: undefined }, { ...ad, overview_report: undefined },
  ], window, website), { ...window, views: 27, interactions: 4, conversions: 1 });
});

test('aggregates impressions and engagement for direct CarMarketplace listing ads', () => {
  const window = { since: '2026-12-18', until: '2026-12-18' };
  const listing = 'https://app.dott-media.org/vehicle-detail?id=usr_8202911685400_143fa0be-3692-47ff-b0ea-3cae2baea1c9';
  const isListingUrl = (link: string) => getCarMarketListingUrl(link) === link;
  const directAd = {
    creative: { object_story_spec: { link_data: { link: listing } } },
    overview_report: { data: [{ date_start: window.since, date_stop: window.until, impressions: '12', actions: [
      { action_type: 'post_engagement', value: '3' },
    ] }] },
  };
  const unrelatedAd = {
    ...directAd,
    creative: { object_story_spec: { link_data: { link: 'https://cmp.dott-media.org/' } } },
  };
  assert.deepEqual(summarizeCarMarketAds([directAd, unrelatedAd], window, isListingUrl), {
    ...window, views: 12, interactions: 3, conversions: 0,
  });
});
