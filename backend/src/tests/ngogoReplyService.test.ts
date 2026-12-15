import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ngogoReplyWhenAiUnavailable } from '../services/ngogoReplyService';

test('Ngogo answers obvious booking and price requests during an AI outage', () => {
  assert.match(ngogoReplyWhenAiUnavailable('How much is a room?', 'comment') ?? '', /DM.*rate/);
  assert.match(ngogoReplyWhenAiUnavailable('Is a room available?', 'message') ?? '', /dates.*guests.*availability/);
});

test('Ngogo sends no canned reply to opt-outs or unrecognized public comments', () => {
  assert.equal(ngogoReplyWhenAiUnavailable('Please do not reply to my booking request', 'comment'), null);
  assert.equal(ngogoReplyWhenAiUnavailable('stop asking about rooms', 'message'), null);
  assert.equal(ngogoReplyWhenAiUnavailable('a random link', 'comment'), null);
});
