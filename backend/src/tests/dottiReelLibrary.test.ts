import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDottiLibrary, selectDottiLibraryReel, usesDottiReelLibrary, verifyDottiInstagramAccount } from '../services/dottiReelLibraryService';

test('only the main Dotti profile uses the verified Reel library', t => {
  const previous = process.env.DOTTI_REEL_LIBRARY;
  const previousOwner = process.env.DOTTI_REEL_OWNER_ID;
  t.after(() => {
    if (previous === undefined) delete process.env.DOTTI_REEL_LIBRARY;
    else process.env.DOTTI_REEL_LIBRARY = previous;
    if (previousOwner === undefined) delete process.env.DOTTI_REEL_OWNER_ID;
    else process.env.DOTTI_REEL_OWNER_ID = previousOwner;
  });
  process.env.DOTTI_REEL_LIBRARY = 'dotti-reels-2026-12';
  process.env.DOTTI_REEL_OWNER_ID = 'dotti-pilot';
  assert.equal(usesDottiReelLibrary('dotti-pilot'), true);
  assert.equal(usesDottiReelLibrary('cMPZQccGggbhZe9dbvtxFmBehP02'), false);
});

test('fresh clips keep their captions and the existing Reel list remains available', () => {
  const library = [
    { url: 'https://media.example.test/1.mp4', title: 'The first Reel', caption: 'First caption' },
    { url: 'https://media.example.test/2.mp4', title: 'The next Reel', caption: 'Second caption' },
  ];
  const old = 'https://media.example.test/existing.mp4';
  const selected = selectDottiLibraryReel(library, [old], 0, new Set([library[0].url]));
  assert.deepEqual(selected, { videoUrl: library[1].url, caption: library[1].caption, title: library[1].title, nextCursor: 2 });
  assert.equal(selectDottiLibraryReel(library, [old], 2, new Set()).videoUrl, old);
});

test('rejects a manifest with unsafe or ambiguous asset paths', () => {
  assert.throws(() => parseDottiLibrary('https://media.example.test/', {
    items: [{ filename: '../foreign.mp4', title: 'A misplaced video', caption: 'Example caption' }],
  }));
});

test('does not use a valid token if Instagram identifies it as another account', async t => {
  const previous = process.env.DOTT_MAIN_INSTAGRAM_ACCESS_TOKEN;
  const earlierPage = process.env.DOTT_MAIN_FACEBOOK_PAGE_TOKEN;
  t.after(() => {
    if (previous === undefined) delete process.env.DOTT_MAIN_INSTAGRAM_ACCESS_TOKEN;
    else process.env.DOTT_MAIN_INSTAGRAM_ACCESS_TOKEN = previous;
    if (earlierPage === undefined) delete process.env.DOTT_MAIN_FACEBOOK_PAGE_TOKEN;
    else process.env.DOTT_MAIN_FACEBOOK_PAGE_TOKEN = earlierPage;
  });
  process.env.DOTT_MAIN_INSTAGRAM_ACCESS_TOKEN = 'fixture-token';
  delete process.env.DOTT_MAIN_FACEBOOK_PAGE_TOKEN;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ id: '17841448754415534', username: 'aux_wellness_hub' }));
  await assert.rejects(verifyDottiInstagramAccount(), /could not verify/);
});
