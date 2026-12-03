import fs from 'node:fs';
import assert from 'node:assert/strict';
import ts from 'typescript';

const compile = source => {
  const result = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS }, reportDiagnostics: true });
  assert.equal(result.diagnostics?.length ?? 0, 0);
  return result.outputText;
};
const helper = {};
new Function('exports', compile(fs.readFileSync('src/services/configuredMediaSelection.ts', 'utf8')))(helper);
const { selectConfiguredMedia } = helper;
assert.deepEqual(selectConfiguredMedia(['a', 'b', 'c'], 1, new Set(['a', 'b', 'c'])), { url: 'b', nextCursor: 2 });
assert.deepEqual(selectConfiguredMedia(['a', 'b', 'c'], 0, new Set(['a', 'b'])), { url: 'c', nextCursor: 0 });
assert.equal(selectConfiguredMedia([]), null);

// Exercise the production methods with isolated dependencies: no network or publishing.
const source = fs.readFileSync('src/services/autoPostService.ts', 'utf8');
compile(source);
compile(fs.readFileSync('src/index.ts', 'utf8'));
const ast = ts.createSourceFile('service.ts', source, ts.ScriptTarget.Latest, true);
const cls = ast.statements.find(node => ts.isClassDeclaration(node) && node.name.text === 'AutoPostService');
const methods = ['runDueJobsFromFallback', 'runDueCarmarketReel', 'selectNextVideo'].map(
  name => cls.members.find(member => member.name?.getText(ast) === name).getText(ast));
const due = { toMillis: () => 0 };
const stored = { userId: 'simplicity', active: true, nextRun: due, reelsNextRun: due, storyNextRun: due };
let queries = 0;
const db = { getDueAutopostJobs: async field => { queries++; return field === 'trend_next_run' ? [] : [stored]; } };
const carMarketAdsOwnerId = 'carmarketplace';
let listingVideo;
const Harness = new Function('supabaseFallbackService', 'selectConfiguredMedia', 'carMarketAdsOwnerId', 'pickCarmarketWalkaround',
  compile('class Harness {' + methods.join('\n') + '}') + '; return Harness;')(
  db, selectConfiguredMedia, carMarketAdsOwnerId, async () => listingVideo);
const h = new Harness();
h.memoryStore = new Map([['pinned', { active: true, nextRun: due }]]);
h.seedPinnedClientRuntimeJobs = () => {};
h.cacheJob = (id, job) => h.memoryStore.set(id, job);
h.claimDueRun = async () => true;
h.getReelsIntervalHours = () => 3;
h.getStoryIntervalHours = () => 2;
h.getStoryPlatforms = () => ['instagram_story'];
h.isBwinScopeUser = () => false;
let preserved = 0;
h.executeJob = async (id, job, options) => {
  if (id === 'pinned') throw new Error('simulated unrelated account failure');
  if (!options) h.memoryStore.set(id, { ...job, lastRunAt: 'fresh feed' });
  else { assert.equal(job.lastRunAt, 'fresh feed'); preserved++; }
  return { posted: 1, failed: [], nextRun: 'later' };
};
const result = await h.runDueJobsFromFallback({ toMillis: () => 1000 });
assert.equal(queries, 4);
assert.equal(result.processed, 4);
assert.equal(preserved, 2);
assert.equal(result.results.find(row => row.userId === 'simplicity').posted, 1);
h.getClientFallbackProfile = () => null;
assert.deepEqual(await h.selectNextVideo({ reelsSourceMode: 'static', reelsVideoUrls: ['a', 'b'], reelsVideoCursor: 1 }, 'instagram_reels', [], 'simplicity', new Set(['a', 'b'])), { videoUrl: 'b', nextCursor: 0 });
const carMarketJob = { reelsSourceMode: 'static', reelsVideoUrls: ['old video'] };
assert.deepEqual(await h.selectNextVideo(carMarketJob, 'instagram_reels', ['shared video'], carMarketAdsOwnerId), {});
listingVideo = { videoUrl: 'matching listing walkaround', caption: 'Listing caption' };
assert.deepEqual(await h.selectNextVideo(carMarketJob, 'instagram_reels', ['shared video'], carMarketAdsOwnerId), listingVideo);
const future = { toMillis: () => 2000 };
const reelJob = { active: true, reelsNextRun: future, reelsIntervalHours: 4 };
const now = { toMillis: () => 1000 };
db.getAutopostJob = async id => { assert.equal(id, carMarketAdsOwnerId); return reelJob; };
let reelClaims = 0;
h.claimDueRun = async (id, job, field) => {
  assert.equal(id, carMarketAdsOwnerId);
  assert.equal(job, reelJob);
  assert.equal(field, 'reels_next_run');
  return ++reelClaims === 1;
};
h.executeJob = async (_id, _job, options) => {
  assert.deepEqual(options.platforms, ['instagram_reels']);
  assert.equal(options.useGenericVideoFallback, false);
  return { posted: 1 };
};
assert.equal(await h.runDueCarmarketReel(now), undefined);
assert.equal(reelClaims, 0);
reelJob.reelsNextRun = due;
assert.deepEqual(await Promise.all([h.runDueCarmarketReel(now), h.runDueCarmarketReel(now)]), [{ posted: 1 }, undefined]);
console.log('Configured schedules passed: durable discovery, account failure isolation, retained feed state, static media rotation and Car Market Place walkarounds.');
