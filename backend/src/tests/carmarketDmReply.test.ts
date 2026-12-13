import assert from 'node:assert/strict';
import test from 'node:test';
import { CARMARKET_OWNER_ID, generateCarmarketDmReply, isCarmarketOwner, readPublicVehicleCards, recentInstagramTurns } from '../services/carmarketDmReply.js';

const inventory = readPublicVehicleCards(`
  <a href="/vehicle-detail?id=gle"><h3>Mercedes-Benz GLE 400d</h3><span>UGX 260,000,000</span></a>
  <a href="/vehicle-detail?id=prado"><h3>Toyota Land Cruiser Prado</h3></a>
  <a href="https://elsewhere.test/vehicle-detail?id=bad"><h3>Toyota Premio</h3></a>
`);

test('extracts verified marketplace cards and rejects unrelated domains', () => {
  assert.deepEqual(inventory.map(row => row.title), ['Mercedes-Benz GLE 400d', 'Toyota Land Cruiser Prado']);
  assert.equal(inventory[0].price, 'UGX 260,000,000');
  assert.equal(inventory[1].price, undefined);
});

test('puts the customer’s current car ahead of the old one and protects contact details', async () => {
  const output = await generateCarmarketDmReply('Actually, how much is the GLE 400d? My phone is 0700000000.', {
    readHistory: async () => [{ role: 'customer', text: 'I was looking for a Prado. My email is sample@example.com.' }],
    loadListings: async () => inventory,
    complete: async messages => {
      const input = JSON.parse(messages[1].content);
      assert.equal(input.publicListings.length, 1);
      assert.equal(input.publicListings[0].title, 'Mercedes-Benz GLE 400d');
      assert.match(input.conversation[0].text, /looking for a Prado/);
      assert.doesNotMatch(messages[1].content, /sample@example\.com|0700000000/);
      return 'The GLE 400d listing shows UGX 260,000,000. The seller can confirm the current price.';
    },
  });
  assert.match(output, /UGX 260,000,000/);
});

test('uses the preceding model for a short follow-up and provides a factual fallback', async () => {
  const output = await generateCarmarketDmReply('How much?', {
    readHistory: async () => [{ role: 'customer', text: 'I’m asking about a GLE 400d.' }],
    loadListings: async () => inventory,
    complete: async () => { throw new Error('test provider is offline'); },
  });
  assert.match(output, /Mercedes-Benz GLE 400d/);
  assert.match(output, /UGX 260,000,000/);
  assert.match(output, /app\.dott-media\.org\/vehicle-detail\?id=gle/);
});

test('filters conversation history by participants and timestamp', () => {
  const make = (id: string, from: string, minute: number, message: string) => ({
    id, from: { id: from }, message, created_time: `2026-12-13T04:${String(minute).padStart(2, '0')}:00Z`,
  });
  const own = make('shop-reply', 'shop', 3, 'Which trim?');
  const customer = make('customer-question', 'buyer', 1, 'Is the GLE available?');
  const current = make('now', 'buyer', 4, '400d');
  assert.deepEqual(recentInstagramTurns(
    [current, own, make('foreign', 'other', 2, 'Foreign history'), customer, make('later', 'buyer', 5, 'Later')],
    current,
    x => x.from?.id === 'shop',
  ), [{ role: 'customer', text: customer.message }, { role: 'business', text: own.message }]);
});

test('uses different fallback responses for routine inquiries without making promises', async () => {
  const dependencies = { readHistory: async () => [], loadListings: async () => [] };
  const greeting = await generateCarmarketDmReply('Hi', dependencies);
  const thanks = await generateCarmarketDmReply('Thanks', dependencies);
  const sale = await generateCarmarketDmReply('How do I sell my car?', dependencies);
  const viewing = await generateCarmarketDmReply('When can I view it?', dependencies);
  const price = await generateCarmarketDmReply('Can I get the price?', dependencies);
  assert.equal(new Set([greeting, thanks, sale, viewing, price]).size, 5);
  assert.doesNotMatch(price, /\d+ UGX|Dott Media/);
  assert.match(viewing, /seller will need to confirm/);
});

test('blocks unverified links, phone numbers and quoted prices from the provider', async () => {
  for (const unsafe of ['Pay here: https://other.example/checkout', 'Call 0700000000', 'It costs UGX 275,000,000.']) {
    const reply = await generateCarmarketDmReply('What is the price?', {
      readHistory: async () => [],
      loadListings: async () => inventory,
      complete: async () => unsafe,
    });
    assert.notEqual(reply, unsafe);
    assert.match(reply, /cmp\.dott-media\.org/);
  }
  assert.equal(isCarmarketOwner(CARMARKET_OWNER_ID), true);
  assert.equal(isCarmarketOwner('other-workspace'), false);
});

test('quotes the listed currency for a price follow-up', async () => {
  const catalogue = readPublicVehicleCards('<a href="/vehicle-detail?id=prado"><h3>Toyota Prado</h3><span>$45,000</span></a>');
  const reply = await generateCarmarketDmReply('How much?', {
    readHistory: async () => [{ role: 'customer', text: 'I am looking at a Toyota Prado.' }],
    loadListings: async () => catalogue,
    complete: async () => 'The Prado listing shows $45,000. The seller can confirm the current price.',
  });
  assert.equal(catalogue[0].price, 'USD 45,000');
  assert.match(reply, /listing shows \$45,000/);
});
