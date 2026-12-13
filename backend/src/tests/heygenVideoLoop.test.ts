import assert from 'node:assert/strict';
import { test } from 'node:test';
import { beginEpisode, canStartEpisode, isRepeatedScript, shouldAutoQueue, videoLoopSettings } from '../services/heygenVideoLoopState';
import type { VideoLoopRow, VideoLoopState } from '../services/heygenVideoLoopState';

process.env.ALLOW_MOCK_AUTH = 'true';
process.env.AI_PROVIDER = 'openai';
process.env.OPENAI_API_KEY = 'test-writer-key';
process.env.OPENAI_BASE_URL = 'https://writer.example.test/v1';
process.env.SUPABASE_URL = 'https://storage.example.test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-storage-key';
process.env.HEYGEN_VIDEO_OWNER_ID = 'test-dotti-owner';
process.env.HEYGEN_API_KEY = 'test-heygen-key';
process.env.HEYGEN_VIDEO_DESTINATIONS = JSON.stringify({ instagram_reels: 'test-ig-account' });

const settings = videoLoopSettings.parse({
  brief: 'Write a Dotti AI advert about turning customer messages into follow-ups.',
  intervalHours: 24,
  monthlyLimit: 1,
  enabled: true,
  mode: 'automatic',
  platforms: ['instagram_reels'],
});

const episodeDraft = {
  title: 'The inquiry that got away',
  script: 'One missed message can cost you a sale. Keep customer conversations moving with Dotti AI.',
  scene: 'A glowing paper plane lands on the desk beside a small purple robot while a desk lamp slowly comes on.',
  caption: 'Turn every new inquiry into a conversation worth continuing.',
};

test('monthly limit, fresh scripts and private review apply across scheduler runs', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  const empty: VideoLoopState = { settings, nextRun: null, period: '2026-12', used: 0, recent: [] };
  const queued = beginEpisode(empty, 'draft1', now);
  assert.equal(queued.nextRun, '2026-12-02T12:00:00.000Z');
  assert.equal(queued.used, 1);
  assert.equal(canStartEpisode(queued, now), false);
  assert.equal(canStartEpisode({ ...queued, episode: undefined }, new Date('2027-01-01')), true);
  assert.equal(isRepeatedScript([episodeDraft], { ...episodeDraft, title: 'THE INQUIRY THAT GOT AWAY!' }), true);
  assert.equal(isRepeatedScript([episodeDraft], {
    title: 'Learning which posts work', script: 'Review your best-performing posts to see what your audience responds to.',
  }), false);
  const ready = { ...queued, episode: { ...queued.episode!, status: 'ready' as const } };
  assert.equal(shouldAutoQueue(ready), true);
  assert.equal(shouldAutoQueue({ ...ready, settings: { ...ready.settings, enabled: false } }), false);
  assert.equal(shouldAutoQueue({ ...ready, episode: { ...ready.episode, mode: 'review' } }), false);
});

test('concurrent workers submit one video and queue it once after HeyGen completes', async t => {
  const { firestore } = await import('../db/firestore');
  const { supabaseFallbackService: store } = await import('../services/supabaseFallbackService');
  const { socialSchedulingService } = await import('../packages/services/socialSchedulingService');
  const { saveVideoLoopSettings, queueVideoEpisode, runHeyGenVideoLoop } = await import('../services/heygenVideoLoopService');
  const owner = 'test-dotti-owner';
  let accountId = 'test-ig-account';
  let row: VideoLoopRow | null = null;
  let submits = 0;
  let mediaUploads = 0;
  let postingReservations = 0;
  const fakeMp4 = Buffer.concat([Buffer.from([0, 0, 0, 12]), Buffer.from('ftypisom')]);
  const calls: string[] = [];

  t.mock.method(store, 'getHeyGenVideoLoop', async (requested: string) => {
    assert.equal(requested, owner);
    return structuredClone(row);
  });
  t.mock.method(store, 'createHeyGenVideoLoop', async (requested: string, state: VideoLoopState) => {
    assert.equal(requested, owner);
    row = { user_id: owner, version: 0, state: structuredClone(state) };
    return structuredClone(row);
  });
  t.mock.method(store, 'updateHeyGenVideoLoop', async (expected: VideoLoopRow, state: VideoLoopState) => {
    if (!row || row.version !== expected.version) return null;
    row = { user_id: owner, version: expected.version + 1, state: structuredClone(state) };
    return structuredClone(row);
  });
  t.mock.method(store, 'getSocialAccounts', async () => ({
    socialAccounts: { instagram: { accountId, accessToken: 'test-ig-key' } },
  }));
  t.mock.method(firestore, 'runTransaction', async () => {
    postingReservations++;
    return { ok: true };
  });
  t.mock.method(globalThis, 'fetch', async (request: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof request === 'string' || request instanceof URL ? request : request.url);
    calls.push(url.hostname);
    if (url.hostname === 'writer.example.test') {
      return Response.json({ choices: [{ message: { content: JSON.stringify(episodeDraft) } }] });
    }
    if (url.hostname === 'api.heygen.com' && init?.method === 'POST') {
      submits++;
      assert.equal(new Headers(init.headers).get('idempotency-key'), row?.state.episode?.id);
      const payload = JSON.parse(String(init.body));
      assert.match(payload.prompt, /One missed message/);
      assert.equal(payload.aspect_ratio, '9:16');
      return Response.json({ data: { video_id: 'test-heygen-video', status: 'pending' } }, { status: 202 });
    }
    if (url.hostname === 'api.heygen.com') {
      return Response.json({ data: { status: 'completed', video_url: 'https://cdn.heygen.ai/example.mp4' } });
    }
    if (url.hostname === 'cdn.heygen.ai') return new Response(fakeMp4, { headers: { 'content-type': 'video/mp4' } });
    if (url.hostname === 'storage.example.test') {
      mediaUploads++;
      return Response.json({ key: 'test-video' });
    }
    throw new Error('Unexpected network call');
  });
  const scheduler = t.mock.method(socialSchedulingService, 'schedulePosts', async (payload: Parameters<typeof socialSchedulingService.schedulePosts>[0]) => {
    assert.equal(payload.userId, owner);
    assert.deepEqual(payload.platforms, ['instagram_reels']);
    assert.equal(payload.instagramReelsVideoUrl, payload.videoUrl);
    assert.match(payload.videoUrl ?? '', /storage\.example\.test/);
    assert.ok(payload.reservePostingAllowance);
    await payload.reservePostingAllowance(1);
    return { scheduled: 1, postIds: ['test-post'], trimmed: false };
  });

  await saveVideoLoopSettings(owner, settings);
  await runHeyGenVideoLoop();
  await Promise.all([runHeyGenVideoLoop(), runHeyGenVideoLoop()]);
  await runHeyGenVideoLoop();
  assert.equal(submits, 1);
  assert.equal(scheduler.mock.callCount(), 0);
  await Promise.all([runHeyGenVideoLoop(), runHeyGenVideoLoop()]);
  await runHeyGenVideoLoop();
  assert.equal(mediaUploads, 1);
  assert.equal(scheduler.mock.callCount(), 1);
  assert.equal(postingReservations, 2);
  assert.equal((await store.getHeyGenVideoLoop(owner))?.state.episode?.status, 'scheduled');
  await assert.rejects(queueVideoEpisode(owner), /monthly video limit/);
  assert.ok(calls.includes('writer.example.test'));

  accountId = 'another-instagram-account';
  await assert.rejects(saveVideoLoopSettings(owner, settings), /connected channels/);
  const paused = await saveVideoLoopSettings(owner, { ...settings, enabled: false });
  assert.equal(paused.settings.enabled, false);
  assert.equal(paused.destinationIds?.instagram_reels, 'test-ig-account');
});
