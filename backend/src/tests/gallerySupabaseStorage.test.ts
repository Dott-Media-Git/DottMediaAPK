import assert from 'node:assert/strict';
import test from 'node:test';
import { GalleryAutoPostService, type GalleryJob } from '../services/galleryAutoPostService';
import { supabaseFallbackService } from '../services/supabaseFallbackService';

test('gallery scheduling survives replacement of the standard job and claims a run only once', async t => {
  const owner = 'lodge-account';
  const galleryKey = `gallery:${owner}`;
  const tick = 1_000;
  const rows = new Map<string, { user_id: string; updated_at: string; data: Record<string, unknown>; active: boolean }>();
  rows.set(owner, { user_id: owner, updated_at: new Date(0).toISOString(), data: {}, active: true });
  t.mock.method(supabaseFallbackService, 'isConfigured', () => true);
  t.mock.method(supabaseFallbackService as unknown as {
    request: (method: string, table: string, options: unknown) => Promise<unknown>;
  }, 'request', async (method, _table, raw) => {
    const { params, body } = raw as {
      params: { user_id?: string; updated_at?: string };
      body?: any;
    };
    const key = params?.user_id?.slice(3) ?? '';
    if (method === 'GET') return structuredClone(key ? (rows.has(key) ? [rows.get(key)] : []) : [...rows.values()]);
    if (method === 'POST') {
      const row = body[0];
      if (rows.has(row.user_id)) return [];
      rows.set(row.user_id, row);
      return [row];
    }
    const row = rows.get(key);
    if (!row || params.updated_at !== `eq.${row.updated_at}`) return [];
    const next = { ...row, ...body };
    rows.set(key, next);
    return [next];
  });

  const asset = { id: 'lodge-1', name: 'Lodge', url: 'https://example.test/lodge.jpg', kind: 'image' as const };
  const legacy: GalleryJob = {
    userId: owner, generation: 'legacy', intervalHours: 1, assets: [asset], platforms: ['instagram'],
    caption: 'Ngogo Safari Lodge', active: true, cursor: 0, cycles: 0, nextRunAt: tick,
    runToken: null, runStartedAt: null, lastRunAt: null, lastResults: [], error: null,
  };
  rows.get(owner)!.data.galleryAutoPostJob = legacy;

  let publishCount = 0;
  const service = new GalleryAutoPostService({
    now: () => tick,
    store: {
      get: userId => supabaseFallbackService.getGalleryAutoPostJob(userId),
      update: (userId, change) => supabaseFallbackService.updateGalleryAutoPostJob(userId, change),
      due: now => supabaseFallbackService.getDueGalleryAutoPostUsers(now),
    },
    connected: async () => ['instagram'],
    publish: async () => {
      publishCount++;
      // The standard feed updates independently while the gallery post is in flight.
      rows.get(owner)!.data = { nextRun: tick + 60_000 };
      return { platform: 'instagram', status: 'posted' };
    },
  });
  assert.deepEqual(await supabaseFallbackService.getDueGalleryAutoPostUsers(tick), [owner]);
  await Promise.all([service.runDueJobs(), service.runDueJobs()]);
  assert.equal(publishCount, 1);
  assert.equal(rows.get(galleryKey)?.active, false);
  assert.equal(rows.get(owner)?.active, true);
  const saved = await service.status(owner);
  assert.equal(saved?.cycles, 1);
  assert.equal(saved?.nextRunAt, tick + 3_600_000);
  rows.get(owner)!.data.galleryAutoPostJob = legacy;
  assert.deepEqual(await supabaseFallbackService.getDueGalleryAutoPostUsers(tick), []);
});
