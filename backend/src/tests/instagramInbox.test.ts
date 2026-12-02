import assert from 'node:assert/strict';
import test from 'node:test';

process.env.ALLOW_MOCK_AUTH = 'true';
const { assembleInstagramInboxMessages, describeInstagramReplyFailure } = await import('../routes/instagramInboxRoutes');
const { InstagramDmDeliveryError } = await import('../services/autoReplyService');

test('combines persisted Instagram DMs and keeps the latest saved reply', () => {
  const messages = assembleInstagramInboxMessages([
    { id: 'dm-1', data: {
      platform: 'instagram', type: 'dm', text: 'First message', replyStatus: 'pending',
      createdAt: '2026-12-02T08:00:00Z', updatedAt: '2026-12-02T08:00:00Z',
    } },
    { id: 'other', data: { platform: 'facebook', type: 'dm' } },
    { id: 'comment', data: { platform: 'instagram', type: 'comment' } },
  ], [
    {
      id: 'dm-1', channel: 'instagram', message_type: 'dm', message: 'First message',
      payload: { ownerId: 'test-owner' }, status: 'manual_sent', reply: 'Thanks!',
      received_at: '2026-12-02T08:00:00Z', updated_at: '2026-12-02T08:05:00Z',
    },
    {
      id: 'dm-2', channel: 'instagram', message_type: 'dm', message: 'Second message',
      payload: { ownerId: 'test-owner', senderUsername: 'example' },
      received_at: '2026-12-02T08:10:00Z', updated_at: '2026-12-02T08:10:00Z',
    },
  ], ['test-owner']);
  assert.deepEqual(messages.map(message => message.id), ['dm-2', 'dm-1']);
  assert.equal(messages[0].senderUsername, 'example');
  assert.equal(messages[1].replyStatus, 'manual_sent');
  assert.equal(messages[1].replyText, 'Thanks!');
});

test('shared scopes cannot expose messages belonging to a different owner', () => {
  const messages = assembleInstagramInboxMessages([], [
    {
      id: 'dm-1', channel: 'instagram', message_type: 'dm',
      payload: { ownerId: 'other-owner', scopeId: 'test-owner', accountId: 'connected-account' },
    },
    {
      id: 'dm-2', channel: 'instagram', message_type: 'dm',
      payload: { accountId: 'connected-account' },
    },
    {
      id: 'dm-3', channel: 'instagram', message_type: 'dm',
      payload: { scopeId: 'test-owner' },
    },
  ], ['test-owner']);
  assert.deepEqual(messages.map(message => message.id), ['dm-3']);
});

test('manual reply errors distinguish a Meta window rejection from missing authorization', () => {
  const windowRejection = describeInstagramReplyFailure(new InstagramDmDeliveryError(403, 10, 2534022, 'internal-trace'));
  assert.equal(windowRejection.status, 422);
  assert.match(windowRejection.message, /messaging-window/);
  assert.doesNotMatch(windowRejection.message, /internal-trace/);
  assert.equal(describeInstagramReplyFailure(new InstagramDmDeliveryError(400, 190)).status, 409);
  assert.equal(describeInstagramReplyFailure(new InstagramDmDeliveryError(403, 10)).status, 403);
});

test('a missing Instagram send receipt maps to an unconfirmed reply', () => {
  const failure = describeInstagramReplyFailure(new InstagramDmDeliveryError(200));
  assert.equal(failure.status, 502);
  assert.match(failure.message, /Check the conversation in Instagram/);
});
