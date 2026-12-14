import assert from 'node:assert/strict';
import { test } from 'node:test';
import OpenAI from 'openai';
import { config } from '../config';
import { dottiInstagramCommentPrompt, isNewDottiInstagramComment, pollDottiInstagramComments, readDottiInstagramReply, routesToDottiInstagramCommentPoller } from '../services/dottiInstagramCommentService';
import { supabaseFallbackService } from '../services/supabaseFallbackService';

test('only fresh visitor comments are eligible', () => {
  const timestamp = '2026-12-14T09:00:00Z';
  const now = Date.parse(timestamp);
  const comment = { id: '123', text: 'Can I schedule posts?', from: { id: '87', username: 'shop' }, timestamp };
  assert.equal(isNewDottiInstagramComment(comment, now - 1, now), true);
  assert.equal(isNewDottiInstagramComment(comment, now + 1, now), false);
  assert.equal(isNewDottiInstagramComment({ ...comment, from: { username: 'dotti.ai' } }, now - 1, now), false);
  assert.equal(isNewDottiInstagramComment({ ...comment, from: { id: '17841448754415534' } }, now - 1, now), false);
  assert.equal(isNewDottiInstagramComment({ ...comment, from: {} }, now - 1, now), false);
});

test('keeps post and comment in context and filters private contacts and unrelated links', () => {
  const messages = dottiInstagramCommentPrompt('Email me at alice@example.com or call 0776435561.', 'Schedule Reels');
  const content = JSON.parse(messages[1].content);
  assert.equal(content.postCaption, 'Schedule Reels');
  assert.match(content.publicComment, /email removed.*number removed/);
  assert.equal(readDottiInstagramReply('{"reply":"Yes, schedule Reels from your dashboard."}'), 'Yes, schedule Reels from your dashboard.');
  assert.equal(readDottiInstagramReply('{"reply":"See https://dotti.dott-media.org for details."}'), 'See https://dotti.dott-media.org for details.');
  assert.equal(readDottiInstagramReply('{"reply":"Go to https://dotti.dott-media.org.evil.example."}'), null);
  assert.equal(readDottiInstagramReply('{"reply":"Send the details to me at alice@example.com."}'), null);
  assert.equal(readDottiInstagramReply('{"reply":null}'), null);
});

test('poller publishes an AI reply once using a verified Dotti connection and records delivery', async t => {
  const originalKey = config.assistantAI.apiKey;
  const env = {
    DOTTI_REEL_OWNER_ID: 'dotti-owner',
    DOTTI_INSTAGRAM_AI_COMMENTS_FROM: new Date(Date.now() - 3_600_000).toISOString(),
    DOTT_MAIN_INSTAGRAM_ACCESS_TOKEN: 'test-dotti-token',
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  config.assistantAI.apiKey = 'test-key';
  t.after(() => {
    config.assistantAI.apiKey = originalKey;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  assert.equal(routesToDottiInstagramCommentPoller('17841448754415534'), true);
  assert.equal(routesToDottiInstagramCommentPoller('17841420336656466'), false);
  const { Completions } = OpenAI.Chat;
  const generated = 'Yes. Connect Instagram and schedule a Reel for the time you choose.';
  const generate = t.mock.method(Completions.prototype, 'create', async () => ({ choices: [{ message: { content: JSON.stringify({ reply: generated }) } }] }));
  const posted: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options?: RequestInit) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/17841448754415534')) return Response.json({ id: '17841448754415534', username: 'dotti.ai' });
    if (path.endsWith('/media')) return Response.json({ data: [{ id: '123', caption: 'Schedule your Reels' }] });
    if (path.endsWith('/comments')) return Response.json({ data: [{ id: '321', text: 'Can I schedule mine?', timestamp: new Date().toISOString(), from: { id: '987', username: 'viewer' } }] });
    assert.ok(path.endsWith('/321/replies'));
    posted.push(JSON.parse(String(options?.body)).message);
    return Response.json({ id: '456' });
  });
  let status = '';
  t.mock.method(supabaseFallbackService, 'getInboundMessage', async () => status ? { status } : null);
  const reserve = t.mock.method(supabaseFallbackService, 'reserveInboundMessage', async () => { status = 'pending'; return true; });
  const update = t.mock.method(supabaseFallbackService, 'updateInboundMessage', async (_id: string, data: { status?: string }) => {
    status = data.status ?? status;
  });
  await pollDottiInstagramComments();
  await pollDottiInstagramComments();
  assert.deepEqual(posted, [generated]);
  assert.equal(generate.mock.callCount(), 1);
  assert.equal(reserve.mock.callCount(), 1);
  assert.deepEqual(update.mock.calls[0]?.arguments, ['instagram_comment_321', { status: 'sent', reply: generated }]);
});
