import assert from 'node:assert/strict';
import { test } from 'node:test';
import { storeFacebookPageEvents } from '../services/facebookPageWebhook';

test('Page events are stored once for their own connected owner, excluding echoes', async () => {
  const saved = new Map<string, any>();
  const dependencies = {
    findOwner: async (page: string) => page === 'page-a' ? 'owner-a' : page === 'page-b' ? 'owner-b' : null,
    reserve: async (event: any) => { if (saved.has(event.id)) return false; saved.set(event.id, event); return true; },
  };
  const body = { entry: [
    { id: 'page-a', changes: [{ field: 'feed', value: { item: 'comment', verb: 'add', comment_id: 'comment', message: 'Hello', from: { id: 'visitor' } } }],
      messaging: [{ sender: { id: 'visitor' }, message: { mid: 'mid', text: 'Hello' } }, { sender: { id: 'page-a' }, message: { mid: 'echo', text: 'Hi', is_echo: true } }] },
    { id: 'page-b', changes: [{ field: 'feed', value: { item: 'comment', comment_id: 'other', message: 'Hi', from: { id: 'visitor' } } }] },
    { id: 'unknown', messaging: [{ sender: { id: 'visitor' }, message: { mid: 'unknown', text: 'Hi' } }] },
  ] };
  await storeFacebookPageEvents(body, dependencies);
  await storeFacebookPageEvents(body, dependencies);
  assert.equal(saved.size, 3);
  assert.equal(saved.get('facebook_page_comment_page-a_comment').payload.ownerId, 'owner-a');
  assert.equal(saved.get('facebook_page_dm_page-a_mid').payload.ownerId, 'owner-a');
  assert.equal(saved.get('facebook_page_comment_page-b_other').payload.ownerId, 'owner-b');
});

test('storage errors propagate so Meta can retry', async () => {
  await assert.rejects(() => storeFacebookPageEvents({ entry: [{ id: 'page', messaging: [{ sender: { id: 'user' }, message: { mid: 'm', text: 'Hi' } }] }] }, {
    findOwner: async () => 'owner', reserve: async () => { throw new Error('storage unavailable'); },
  }), /storage unavailable/);
});

test('only a fresh, correctly addressed, newly stored DM can trigger a reply', async () => {
  const saved = new Set<string>();
  const replies: string[] = [];
  const dm = (mid: string, timestamp: number, recipient = 'page') => ({
    sender: { id: 'visitor' }, recipient: { id: recipient }, timestamp, message: { mid, text: 'Hello' },
  });
  const now = Date.now();
  const body = { entry: [{ id: 'page', messaging: [
    dm('fresh', now), dm('fresh', now), dm('old', now - 86_401_000), dm('future', now + 120_000),
    dm('wrong-page', now, 'other'), { ...dm('no-recipient', now), recipient: undefined },
  ] }] };
  await storeFacebookPageEvents(body, {
    findOwner: async () => 'owner',
    reserve: async (event) => {
      if (saved.has(event.id)) return false;
      saved.add(event.id);
      return true;
    },
    onNewMessage: async event => { replies.push(event.id); },
  });
  assert.deepEqual(replies, ['facebook_page_dm_page_fresh']);
  assert.equal(saved.has('facebook_page_dm_page_wrong-page'), false);
});

test('only a new visitor comment triggers its callback and supplies its timestamp', async () => {
  const saved = new Set<string>();
  const replies: { timestamp: number; isTopLevel: boolean }[] = [];
  const now = Math.floor(Date.now() / 1000);
  const change = (id: string, from = 'visitor', verb = 'add', parentId = 'post') => ({ field: 'feed', value: {
    item: 'comment', comment_id: id, message: 'What size do I need?', from: { id: from }, verb, created_time: now,
    post_id: 'post', parent_id: parentId,
  } });
  await storeFacebookPageEvents({ entry: [{ id: 'page', changes: [change('fresh'), change('fresh'),
    change('nested', 'visitor', 'add', 'fresh'), change('self', 'page'), change('edit', 'visitor', 'edited')] }] }, {
    findOwner: async () => 'owner',
    reserve: async event => {
      if (saved.has(event.id)) return false;
      saved.add(event.id);
      return true;
    },
    onNewComment: async event => { if (event.timestamp) replies.push({ timestamp: event.timestamp, isTopLevel: event.isTopLevel }); },
  });
  assert.deepEqual(replies, [
    { timestamp: now * 1000, isTopLevel: true }, { timestamp: now * 1000, isTopLevel: false },
  ]);
  assert.deepEqual([...saved], ['facebook_page_comment_page_fresh', 'facebook_page_comment_page_nested']);
});
