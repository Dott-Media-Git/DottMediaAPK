import assert from 'node:assert/strict';
import test from 'node:test';
import axios from 'axios';
import { pickCarmarketWalkaround } from '../services/carmarketWalkaroundService.js';

const uploadOrigin = 'https://uj4wagwdeb4myeuj.public.blob.vercel-storage.com';
const listing = { id: 'cmp_123', year: 2022, make: 'Mercedes-Benz', model: 'GLE 400d', price: 114000, currency: 'USD' };
const videoUrl = uploadOrigin + '/vehicles/cmp_123/walkaround.mp4';

const vehiclePage = (cars: unknown[]) => {
  const row = '1:["$",null,null,' + JSON.stringify({ cars }) + ']\n';
  const split = row.indexOf('videoUrl') + 3;
  return [row.slice(0, split), row.slice(split)]
    .map(part => '<script>self.__next_f.push(' + JSON.stringify([1, part]) + ')</script>')
    .join('');
};

function platformFixture(options: { html: string; contentType?: string; repeatCursor?: boolean; mediaStatus?: number }) {
  const calls: string[] = [];
  const http = axios.create({
    adapter: async config => {
      const url = new URL(config.url!);
      calls.push(config.method + ' ' + url.pathname + url.search);
      const headers: Record<string, string> = {};
      let status = 200;
      let data: unknown;
      if (url.pathname === '/api/listings') {
        data = url.searchParams.has('cursor')
          ? { cars: [listing], cursor: options.repeatCursor ? 'next' : null }
          : { cars: [], cursor: 'next' };
      } else if (url.pathname === '/vehicle-detail') {
        assert.equal(url.searchParams.get('id'), listing.id);
        data = options.html;
      } else {
        assert.equal(url.href, videoUrl);
        assert.equal(config.method, 'get');
        assert.equal(config.headers.get('Range'), 'bytes=0-1023');
        headers['content-type'] = options.contentType ?? 'video/mp4';
        status = options.mediaStatus ?? 206;
      }
      return { data, status, statusText: 'OK', headers, config };
    },
  });
  return { http, calls };
}

test('uses the matched car’s uploaded video, listing link and price from paged public inventory', async () => {
  const { http, calls } = platformFixture({ html: vehiclePage([
    { id: 'a_different_car', videoUrl: uploadOrigin + '/vehicles/a_different_car/walkaround.mp4' },
    { id: listing.id, videoUrl, description: 'Well maintained.' },
  ]) });

  const reel = await pickCarmarketWalkaround(new Set(), http);
  assert.equal(reel?.videoUrl, videoUrl);
  assert.match(reel?.caption ?? '', /2022 Mercedes-Benz GLE 400d \| Vehicle walkaround/);
  assert.match(reel?.caption ?? '', /Well maintained\./);
  assert.match(reel?.caption ?? '', /USD 114,000/);
  assert.match(reel?.caption ?? '', /https:\/\/app\.dott-media\.org\/vehicle-detail\?id=cmp_123/);
  assert.deepEqual(calls, ['get /api/listings', 'get /api/listings?cursor=next',
    'get /vehicle-detail?id=cmp_123', 'get /vehicles/cmp_123/walkaround.mp4']);
});

test('skips missing, shared, unsupported, wrong-listing and already-used videos', async () => {
  for (const video of ['$undefined', 'https://dottmediaapk.onrender.com/public/fallback-videos/demo.mp4',
    uploadOrigin + '/vehicles/another_listing/walkaround.mp4', uploadOrigin + '/vehicles/cmp_123/walkaround.avi', videoUrl]) {
    const { http, calls } = platformFixture({ html: vehiclePage([{ id: listing.id, videoUrl: video }]) });
    assert.equal(await pickCarmarketWalkaround(new Set([videoUrl]), http), undefined);
    assert.equal(calls.some(call => call.includes('/vehicles/')), false);
  }

  const { http } = platformFixture({ html: vehiclePage([{ id: listing.id, videoUrl }]), contentType: 'text/html' });
  assert.equal(await pickCarmarketWalkaround(new Set(), http), undefined);
  const missing = platformFixture({ html: vehiclePage([{ id: listing.id, videoUrl }]), mediaStatus: 404 });
  assert.equal(await pickCarmarketWalkaround(new Set(), missing.http), undefined);
});

test('stops safely if the public listings feed repeats a pagination cursor', async () => {
  const { http, calls } = platformFixture({ html: vehiclePage([]), repeatCursor: true });
  assert.equal(await pickCarmarketWalkaround(new Set(), http), undefined);
  assert.equal(calls.length, 3);
});
