import { autoPostService } from './autoPostService';
import { GalleryAutoPostService, type GalleryJob, type GalleryStore } from './galleryAutoPostService';
import { supabaseFallbackService } from './supabaseFallbackService';
import { NGOGO_REPLY_OWNER_ID, NGOGO_REPLY_PAGE_ID, NGOGO_REPLY_USERNAME } from './ngogoReplyService';

const USER_ID = NGOGO_REPLY_OWNER_ID;
export const NGOGO_NATURE_PHOTOS_PER_POST = 5;
const captions = [
  'Every adventure begins with a little wonder. 🌿✨ Discover Uganda and make Ngogo Safari Lodge part of your next getaway. 📩 Message us to plan your stay.\n\n#NgogoSafariLodge #ExploreUganda #UgandaSafari #VisitUganda #TravelUganda',
  'Make room for moments you will remember. 🌅🌿 Experience the beauty of Uganda with Ngogo Safari Lodge. 📩 Get in touch to plan your visit.\n\n#NgogoSafariLodge #ExploreUganda #UgandaTravel #SafariMoments #VisitUganda',
  'A getaway worth dreaming about. ✨🌿 Let Ngogo Safari Lodge be part of your next Uganda adventure. 📩 Send us a message to find out more.\n\n#NgogoSafariLodge #ExploreUganda #UgandaSafari #TravelInspiration #VisitUganda',
  'Find your next memorable escape in Uganda. 🌿📸 Discover more with Ngogo Safari Lodge. 📩 Message us to start planning.\n\n#NgogoSafariLodge #ExploreUganda #UgandaTravel #SafariInspiration #VisitUganda',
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
