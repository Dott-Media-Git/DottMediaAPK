import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ngogoReplyWhenAiUnavailable, sendNgogoDirectMessage, withNgogoWhatsApp } from '../services/ngogoReplyService';
import { supabaseFallbackService } from '../services/supabaseFallbackService';

test('Ngogo answers obvious booking and price requests during an AI outage', () => {
  assert.match(ngogoReplyWhenAiUnavailable('How much is a room?', 'comment') ?? '', /DM.*rate/);
  assert.match(ngogoReplyWhenAiUnavailable('Is a room available?', 'message') ?? '', /dates.*guests.*availability/);
});

test('Ngogo sends no canned reply to opt-outs or unrecognized public comments', () => {
  assert.equal(ngogoReplyWhenAiUnavailable('Please do not reply to my booking request', 'comment'), null);
  assert.equal(ngogoReplyWhenAiUnavailable('stop asking about rooms', 'message'), null);
  assert.equal(ngogoReplyWhenAiUnavailable('a random link', 'comment'), null);
});

test('opening replies fit the Threads limit while retaining the WhatsApp number', () => {
  assert.equal(withNgogoWhatsApp('Thanks for asking.'), 'Thanks for asking.\n(or WhatsApp +256 775442799)');
  const longReply = withNgogoWhatsApp('A'.repeat(530));
  assert.equal(longReply.length, 500);
  assert.match(longReply, /\(or WhatsApp \+256 775442799\)$/);
});

test('the first DM includes the WhatsApp number once, including concurrent sends', async t => {
  const reservations = new Set<string>();
  t.mock.method(supabaseFallbackService, 'hasSentDirectMessageReply', async () => false);
  t.mock.method(supabaseFallbackService, 'reserveInboundMessage', async ({ id }: { id: string }) => {
    if (reservations.has(id)) return false;
    reservations.add(id);
    return true;
  });
  t.mock.method(supabaseFallbackService, 'updateInboundMessage', async () => undefined);
  const outgoing: string[] = [];
  const send = async (text: string) => { outgoing.push(text); };
  await Promise.all([
    sendNgogoDirectMessage('instagram', 'new-visitor', 'Welcome.', send),
    sendNgogoDirectMessage('instagram', 'new-visitor', 'How can we help?', send),
  ]);
  await sendNgogoDirectMessage('instagram', 'new-visitor', 'Certainly.', send);
  assert.equal(outgoing.filter(reply => reply.includes('+256 775442799')).length, 1);
  assert.equal(outgoing[2], 'Certainly.');
});

test('existing DM conversations keep their follow-ups clean', async t => {
  t.mock.method(supabaseFallbackService, 'hasSentDirectMessageReply', async () => true);
  const claim = t.mock.method(supabaseFallbackService, 'reserveInboundMessage', async () => false);
  const sent = await sendNgogoDirectMessage('facebook', 'returning-visitor', 'Yes, please share your dates.', async () => undefined);
  assert.equal(sent, 'Yes, please share your dates.');
  assert.equal(claim.mock.callCount(), 0);
});

test('a rejected first DM preserves the WhatsApp line for the next eligible reply', async t => {
  t.mock.method(supabaseFallbackService, 'hasSentDirectMessageReply', async () => false);
  t.mock.method(supabaseFallbackService, 'reserveInboundMessage', async () => true);
  const release = t.mock.method(supabaseFallbackService, 'releaseNgogoOpeningReply', async () => undefined);
  await assert.rejects(() => sendNgogoDirectMessage('instagram', 'visitor', 'Welcome.', async () => {
    throw Object.assign(new Error('Meta rejected the send'), { httpStatus: 403 });
  }), /Meta rejected/);
  assert.equal(release.mock.callCount(), 1);
});
