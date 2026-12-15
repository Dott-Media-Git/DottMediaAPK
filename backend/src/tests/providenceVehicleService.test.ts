import assert from 'node:assert/strict';
import test from 'node:test';
import { isProvidenceImportCaption } from '../services/carmarketVehicleSelection';
import { isProvidenceVehicleImage, parseProvidenceVehicle, providenceVehicleLinks } from '../services/providenceVehicleService';

const base = 'https://www.providenceauto.co.uk';
const enquiry = 'https://cmp.dott-media.org';
const slug = 'mercedes-amg-g63-urban-pt5654';
const detail = `${base}/b2c/gallery/${slug}`;
const photos = Array.from({ length: 12 }, (_, index) => `/cars/${slug}/${index + 1}.webp`);

function detailPage(steering = 'Right-hand drive (RHD)') {
  const gallery = [photos[0], photos[0], 'https://unrelated.example/car.webp', ...photos.slice(1)];
  const flight = JSON.stringify([1, `5:${JSON.stringify({ images: gallery })}`]);
  return `<section><h1>Mercedes-AMG G 63 2026</h1></section>
    <dl><dt>Variant / Trim</dt><dd>Urban</dd><dt>Fuel System</dt><dd>Petrol</dd>
    <dt>Origin</dt><dd>Austria</dd><dt>Steering</dt><dd>${steering}</dd></dl>
    <img alt="Mercedes-AMG G 63 — view 1" src="${photos[0]}" />
    <img alt="Thumbnail 2" src="${photos[1]}" />
    <script>self.__next_f.push(${flight})</script>`;
}

test('the Providence source selects unseen premium links and excludes previews and other sites', () => {
  const html = `<a href="/b2c/gallery/${slug}">Mercedes-AMG</a>
    <a href="/b2c/gallery/lexus-lx500d-limited-crimson-red-2022">Lexus LX</a>
    <a href="/b2c/gallery/bentley-torcal-first-edition"><span>Coming Soon</span><div>Bentley</div></a>
    <a href="/b2c/gallery/audi-q9-2027">Audi Q9</a>
    <a href="/b2c/gallery/range-rover-electric-2026">Range Rover Electric</a>
    <a href="/b2c/gallery/nissan-gravite-2026">Nissan Gravite</a>
    <a href="https://unrelated.example/b2c/gallery/mercedes-benz-g450d">Mercedes-Benz G450d</a>`;
  const seen = new Set([`providence-${slug.toUpperCase()}`]);
  assert.deepEqual(providenceVehicleLinks(html, seen), [`${base}/b2c/gallery/lexus-lx500d-limited-crimson-red-2022`]);
});

test('Providence posts keep ten ordered photos and a Uganda enquiry without inventing a price', () => {
  const car = parseProvidenceVehicle(detailPage(), detail, enquiry);
  assert.ok(car);
  assert.equal(car.title, '2026 Mercedes-AMG G 63 Urban');
  assert.equal(car.source, 'Providence Auto');
  assert.equal(car.stockNo, `PROVIDENCE-${slug}`);
  assert.equal(car.priceUgx, undefined);
  assert.equal(car.priceUsd, undefined);
  assert.deepEqual(car.images, photos.slice(0, 10).map(path => `${base}${path}`));
  assert.ok(isProvidenceImportCaption(car.description));
  assert.match(car.description ?? '', /Right-hand drive · Petrol · Origin Austria/);
  assert.match(car.description ?? '', /confirm availability and get a Uganda landed-price quote/);
  assert.ok(car.description?.endsWith(enquiry));
  assert.equal(isProvidenceImportCaption('For sale through Car Market Place'), false);
});

test('unverified steering or unrelated images are ineligible', () => {
  assert.equal(parseProvidenceVehicle(detailPage('Left-hand drive (LHD)'), detail, enquiry), null);
  assert.equal(parseProvidenceVehicle(detailPage(''), detail, enquiry), null);
  assert.equal(isProvidenceVehicleImage(`${base}/og/car/banner.jpg`), false);
  assert.equal(isProvidenceVehicleImage('https://unrelated.example/car.webp'), false);
});
