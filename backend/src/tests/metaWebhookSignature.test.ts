import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import { verifyMetaWebhookSignature } from '../utils/metaWebhookSignature';

test('accepts only a valid signature over the exact webhook bytes', () => {
  const body = Buffer.from('{"object":"page"}');
  const signature = `sha256=${createHmac('sha256', 'secret').update(body).digest('hex')}`;
  assert.equal(verifyMetaWebhookSignature(body, signature, 'secret'), true);
  assert.equal(verifyMetaWebhookSignature(Buffer.from('{"object": "page"}'), signature, 'secret'), false);
  assert.equal(verifyMetaWebhookSignature(body, signature, 'wrong'), false);
  assert.equal(verifyMetaWebhookSignature(body, 'sha256=bad', 'secret'), false);
  assert.equal(verifyMetaWebhookSignature(body, undefined, 'secret'), false);
  assert.equal(verifyMetaWebhookSignature(body, signature, undefined), false);
});

test('requires a valid signature for either of Ngogo’s Instagram account IDs', async t => {
  process.env.ALLOW_MOCK_AUTH = 'true';
  const { default: router } = await import('../routes/metaWebhookRoutes');
  const { NGOGO_REPLY_INSTAGRAM_ID, NGOGO_REPLY_INSTAGRAM_PROFESSIONAL_ID } = await import('../services/ngogoReplyService');
  const secret = 'ngogo-webhook-test-secret';
  const originalSecret = process.env.INSTAGRAM_APP_SECRET;
  process.env.INSTAGRAM_APP_SECRET = secret;
  t.after(() => {
    if (originalSecret === undefined) delete process.env.INSTAGRAM_APP_SECRET;
    else process.env.INSTAGRAM_APP_SECRET = originalSecret;
  });

  const app = express();
  app.use(express.json({ verify: (req, _res, raw) => {
    (req as typeof req & { metaWebhookRawBody?: Buffer }).metaWebhookRawBody = Buffer.from(raw);
  } }));
  app.use(router);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const endpoint = `http://127.0.0.1:${address.port}/meta/webhook`;

  for (const id of [NGOGO_REPLY_INSTAGRAM_ID, NGOGO_REPLY_INSTAGRAM_PROFESSIONAL_ID]) {
    const body = JSON.stringify({ object: 'instagram', entry: [{ id }] });
    const unsigned = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    assert.equal(unsigned.status, 403);
    await unsigned.body?.cancel();
    const signature = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    const signed = await fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': signature }, body,
    });
    assert.equal(signed.status, 200);
    await signed.body?.cancel();
  }
});
