import { autoPostService } from './autoPostService';
import { GalleryAutoPostService, type GalleryJob, type GalleryStore } from './galleryAutoPostService';
import { supabaseFallbackService } from './supabaseFallbackService';
import { NGOGO_REPLY_OWNER_ID, NGOGO_REPLY_PAGE_ID, NGOGO_REPLY_USERNAME } from './ngogoReplyService';

const USER_ID = NGOGO_REPLY_OWNER_ID;
export const NGOGO_NATURE_PHOTOS_PER_POST = 5;
const captions = [
  'Make Ngogo Safari Lodge your base for an unforgettable Uganda getaway. Wake to the sounds of nature, explore the wild, and return to a warm, peaceful place to unwind. Message us to plan your stay.\n\n#NgogoSafariLodge #UgandaSafari #ExploreUganda #VisitUganda #SafariStay',
  'Slow down, settle in, and enjoy the quiet beauty of Ngogo. Our cottages make a welcoming retreat after a day exploring Uganda\u2019s landscapes and wildlife. Get in touch to plan your cottage stay.\n\n#NgogoCottages #NgogoSafariLodge #UgandaTravel #ExploreUganda #NatureEscape',
  'A day in the wild, a peaceful evening at the lodge. Discover a stay that brings Uganda\u2019s natural beauty close while giving you room to relax. Contact Ngogo Safari Lodge to arrange your visit.\n\n#NgogoSafariLodge #UgandaSafari #WildlifeTravel #VisitUganda #SafariExperience',
  'Your next Uganda escape can be simple: a comfortable cottage, beautiful surroundings, and time to explore. Ask Ngogo Safari Lodge about availability and plan your visit.\n\n#NgogoCottages #NgogoSafariLodge #UgandaGetaway #ExploreUganda #NatureStay',
];
const store: GalleryStore = {
  async get(userId) { return userId === USER_ID ? await supabaseFallbackService.getNatureRotation(userId) as GalleryJob | null : null; },
  async update(userId, change) {
    if (userId !== USER_ID) return null;
    return await supabaseFallbackService.updateNatureRotation(userId, change) as GalleryJob | null;
  },
  async due(now) {
    const job = await this.get(USER_ID);
    return job?.active && job.nextRunAt != null && job.nextRunAt <= now ? [USER_ID] : [];
  },
};
export const ngogoNatureService = new GalleryAutoPostService({
  store,
  continueOnFailure: true,
  connected: userId => autoPostService.galleryConnectedPlatforms(userId),
  carousel: {
    size: NGOGO_NATURE_PHOTOS_PER_POST,
    publish: (userId, platform, assets) => {
      const index = Number.parseInt(assets[0].id.replace(/\D/g, ''), 10) || 0;
      const expectedAccount = platform === 'facebook' ? { pageId: NGOGO_REPLY_PAGE_ID } : { username: NGOGO_REPLY_USERNAME };
      return autoPostService.publishGalleryAssets(userId, platform, assets, captions[index % captions.length], expectedAccount);
    },
  },
});
