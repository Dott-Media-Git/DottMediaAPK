import assert from 'node:assert/strict';
import test from 'node:test';
import axios from 'axios';

test('Facebook gallery publishing requires all five unpublished photos in a single feed post', async t => {
  const photoIds = ['photo-1', 'photo-2', 'photo-3', 'photo-4', 'photo-5'];
  const requests: { endpoint: string; body: Record<string, unknown> }[] = [];
  let missingPhoto = false;
  let rejectAlbum = false;
  t.mock.method(axios, 'create', () => ({
    post: async (url: string, body: Record<string, unknown>) => {
      const endpoint = url.split('/').pop()!;
      requests.push({ endpoint, body });
      if (endpoint === 'feed') {
        if (rejectAlbum) throw { response: { data: { error: { message: 'Reduce the amount of data' } } } };
        return { data: { id: 'page_post', post_id: 'page_post' } };
      }
      const photoIndex = requests.filter(request => request.endpoint === 'photos').length - 1;
      return { data: { id: missingPhoto && photoIndex === 2 ? undefined : photoIds[photoIndex] } };
    },
  }));
  const { publishToFacebook } = await import('../packages/services/socialPlatforms/facebookPublisher');
  const input = {
    caption: 'Ngogo nature photos', imageUrls: photoIds.map(id => `https://example.com/${id}.jpg`),
    credentials: { facebook: { pageId: 'ngogo-page', accessToken: 'test-token' } },
    maxImages: 5, requireAllImages: true,
  };
  assert.equal((await publishToFacebook(input)).remoteId, 'page_post');
  assert.deepEqual(requests.map(request => request.endpoint), ['photos', 'photos', 'photos', 'photos', 'photos', 'feed']);
  assert.ok(requests.slice(0, 5).every(request => request.body.published === false));
  assert.deepEqual(requests[5].body.attached_media, photoIds.map(media_fbid => ({ media_fbid })));

  requests.length = 0;
  missingPhoto = true;
  await assert.rejects(() => publishToFacebook(input));
  assert.equal(requests.length, 5);
  assert.ok(requests.every(request => request.endpoint === 'photos' && request.body.published === false));

  requests.length = 0;
  missingPhoto = false;
  rejectAlbum = true;
  await assert.rejects(() => publishToFacebook(input), /Reduce the amount of data/);
  assert.equal(requests.length, 6);
  assert.equal(requests[5].endpoint, 'feed');
});
