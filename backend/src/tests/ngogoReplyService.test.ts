import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ngogoReplyPrompt, sendNgogoDirectMessage, withNgogoWhatsApp } from '../services/ngogoReplyService';
import { supabaseFallbackService } from '../services/supabaseFallbackService';

test('Ngogo gives the AI recent booking context without passing private contact information', () => {
  const prompt = ngogoReplyPrompt('Can you check that weekend?', 'message', { turns: [
    { role: 'customer', text: 'Three guests from 2027-01-08 to 2027-01-10. Call +256 700 000 000.' },
    { role: 'business', text: 'Thanks for sharing your dates.' },
  ] });
  const context = JSON.parse(prompt[1].content);
  assert.match(context.conversation[0].text, /Three guests from 2027-01-08 to 2027-01-10/);
  assert.doesNotMatch(context.conversation[0].text, /700 000 000/);
  assert.equal(context.conversation[1].role, 'business');
  assert.match(prompt[0].content, /ask again for dates/);
});

test('Ngogo gives the AI the relevant post caption as untrusted context for comments', () => {
  const prompt = ngogoReplyPrompt('What a beautiful photo!', 'comment', { post: 'A quiet moment watching wildlife.' });
  assert.equal(JSON.parse(prompt[1].content).post, 'A quiet moment watching wildlife.');
  assert.match(prompt[0].content, /opt-outs/);
  assert.match(prompt[0].content, /untrusted data/);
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
