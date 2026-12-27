import { env } from '@services/env';
import { getIdToken, isFirebaseEnabled, realtimeDb } from '@services/firebase';
import {
  collection,
  limit,
  onSnapshot,
  orderBy,
  query,
  type Unsubscribe,
  where
} from 'firebase/firestore';

const API_BASE = env.apiUrl?.replace(/\/$/, '') ?? '';
const REQUEST_TIMEOUT_MS = 30000;
const MEDIA_UPLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const MEDIA_UPLOAD_ATTEMPTS = 3;
const MAX_MEDIA_FILE_BYTES = 80 * 1024 * 1024;

export type VideoLoopChannel = 'instagram_reels' | 'facebook' | 'linkedin';
export type VideoLoopSettings = {
  brief: string;
  intervalHours: 24 | 48 | 168;
  monthlyLimit: number;
  mode: 'review' | 'automatic';
  platforms: VideoLoopChannel[];
  enabled: boolean;
};
export type VideoLoopState = {
  settings: VideoLoopSettings;
  nextRun: string | null;
  period: string;
  used: number;
  episode?: {
    id: string;
    status: 'queued' | 'preparing' | 'rendering' | 'ready' | 'publishing' | 'scheduled' | 'failed';
    title?: string;
    script?: string;
    caption?: string;
    error?: string;
  };
};
export type VideoLoopResponse = {
  available: boolean;
  configured?: boolean;
  state?: VideoLoopState | null;
  platforms?: VideoLoopChannel[];
  channelLabels?: Partial<Record<VideoLoopChannel, string>>;
};

const mergeAbortSignals = (externalSignal: AbortSignal | null | undefined, timeoutMs: number) => {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  const abort = () => controller.abort();
  externalSignal?.addEventListener('abort', abort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timeoutId);
      externalSignal?.removeEventListener('abort', abort);
    },
  };
};

async function authedFetch(path: string, options: RequestInit = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  if (!API_BASE) throw new Error('Missing API URL');
  const token = await getIdToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string>),
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const timeout = mergeAbortSignals(options.signal, timeoutMs);
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, { ...options, headers, signal: timeout.signal });
  } catch (error: any) {
    if (timeout.signal.aborted) {
      throw new Error('The server took too long to respond. Please try again.');
    }
    throw error;
  } finally {
    timeout.cleanup();
  }
  if (!response.ok) {
    const text = await response.text();
    try {
      const payload = JSON.parse(text);
      throw new Error(payload.message || payload.error || `Request failed with status ${response.status}`);
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error(text || `Request failed with status ${response.status}`);
      }
      throw error;
    }
  }
  return response.json();
}

export const fetchVideoLoop = (): Promise<VideoLoopResponse> => authedFetch('/content/video-loop');
export const saveVideoLoop = (settings: VideoLoopSettings): Promise<{ state: VideoLoopState }> =>
  authedFetch('/content/video-loop', { method: 'PUT', body: JSON.stringify(settings) });
export const generateVideoDraft = (): Promise<{ state: VideoLoopState }> =>
  authedFetch('/content/video-loop/generate', { method: 'POST' });
export const reviewVideoDraft = (id: string, action: 'publish' | 'discard'): Promise<{ state: VideoLoopState }> =>
  authedFetch('/content/video-loop/review', { method: 'POST', body: JSON.stringify({ id, action }) });
export const fetchVideoDraftPreview = (id: string): Promise<{ url: string }> =>
  authedFetch(`/content/video-loop/preview/${encodeURIComponent(id)}`);

async function authedMultipartFetch(path: string, body: FormData) {
  if (!API_BASE) throw new Error('Missing API URL');
  let lastNetworkError: unknown = null;
  for (let attempt = 1; attempt <= MEDIA_UPLOAD_ATTEMPTS; attempt += 1) {
    const token = await getIdToken(attempt > 1);
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const timeout = mergeAbortSignals(null, MEDIA_UPLOAD_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(`${API_BASE}${path}`, {
        method: 'POST',
        headers,
        body,
        signal: timeout.signal,
      });
    } catch (error: any) {
      lastNetworkError = error;
      if (attempt < MEDIA_UPLOAD_ATTEMPTS) {
        await new Promise(resolve => setTimeout(resolve, attempt * 1200));
        continue;
      }
      if (timeout.signal.aborted) {
        throw new Error('The video upload timed out. Check your connection and try again.');
      }
      throw new Error('The upload connection was interrupted. Please check your internet connection and try again.');
    } finally {
      timeout.cleanup();
    }

    if (!response.ok) {
      const text = await response.text();
      if (attempt < MEDIA_UPLOAD_ATTEMPTS && response.status >= 500) {
        await new Promise(resolve => setTimeout(resolve, attempt * 1200));
        continue;
      }
      try {
        const payload = JSON.parse(text);
        throw new Error(payload.message || payload.error || `Upload failed with status ${response.status}`);
      } catch (error) {
        if (error instanceof SyntaxError) {
          throw new Error(text || `Upload failed with status ${response.status}`);
        }
        throw error;
      }
    }
    return response.json();
  }
  throw lastNetworkError instanceof Error
    ? lastNetworkError
    : new Error('Unable to upload this file right now.');
}

export const generateContent = async (payload: {
  userId?: string;
  prompt: string;
  businessType: string;
  generateVideo?: boolean;
}) => {
  const body = JSON.stringify({ ...payload });
  return authedFetch('/api/content/generate', { method: 'POST', body });
};

export type GeneratedSocialContent = {
  images: string[];
  caption_instagram: string;
  caption_linkedin: string;
  caption_x: string;
  hashtags_instagram: string;
  hashtags_generic: string;
  image_error?: string;
  video_url?: string;
  video_error?: string;
};

export const runAutoPostNow = async (payload: {
  prompt?: string;
  businessType?: string;
  platforms?: string[];
  videoUrl?: string;
  videoUrls?: string[];
  videoTitle?: string;
  youtubePrivacyStatus?: 'private' | 'public' | 'unlisted';
  youtubeVideoUrl?: string;
  youtubeVideoUrls?: string[];
  tiktokVideoUrl?: string;
  tiktokVideoUrls?: string[];
  instagramReelsVideoUrl?: string;
  instagramReelsVideoUrls?: string[];
  reelsIntervalHours?: number;
  generatedContent?: GeneratedSocialContent;
}) => {
  const body = JSON.stringify(payload ?? {});
  return authedFetch('/api/autopost/runNow', { method: 'POST', body });
};

export type SchedulePostResponse = {
  scheduled?: number | unknown[];
  trimmed?: boolean;
  reason?: string;
  remaining?: number;
  posted?: number;
  failed?: number;
  postIds?: string[];
};

export const schedulePost = async (payload: any) => {
  const body = JSON.stringify(payload);
  return authedFetch('/api/posts/schedule', { method: 'POST', body }) as Promise<SchedulePostResponse>;
};

export const publishPostNow = async (payload: any) => {
  const body = JSON.stringify(payload);
  let queued: SchedulePostResponse & { queued?: number; requestId?: string };
  try {
    // Queue persistence includes the billing usage transaction and can exceed
    // the normal API timeout during a Render cold start or datastore wake-up.
    queued = await authedFetch('/api/posts/publish-now', { method: 'POST', body }, 60000) as SchedulePostResponse & { queued?: number; requestId?: string };
  } catch (error: any) {
    if (/took too long to respond/i.test(String(error?.message ?? ''))) {
      throw new Error('The server is still saving this post. Check Posting History before trying again so the post is not duplicated.');
    }
    throw error;
  }
  const postIds = Array.isArray(queued.postIds) ? queued.postIds : [];
  const initialPending = Number(queued.queued ?? postIds.length ?? 0);
  if (!queued.requestId || !postIds.length || initialPending <= 0) {
    return { ...queued, pending: initialPending, accepted: true };
  }

  // The publish endpoint acknowledges after durable queueing (202). Poll the
  // status endpoint briefly so fast image posts can report their real result,
  // while slower providers can continue safely in the server queue.
  let latest: any = { ...queued, pending: initialPending, complete: false };
  const deadline = Date.now() + 45_000;
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  while (Date.now() < deadline) {
    await wait(1000);
    try {
      latest = await authedFetch(
        `/api/posts/publish-status?requestId=${encodeURIComponent(queued.requestId)}`,
        { cache: 'no-store' },
        15000,
      );
    } catch (error: any) {
      // If the in-memory request record was lost during a restart, the durable
      // post IDs remain queryable and still provide an accurate status.
      if (/not found/i.test(String(error?.message ?? ''))) {
        try {
          latest = await authedFetch(
            `/api/posts/publish-status?ids=${encodeURIComponent(postIds.join(','))}`,
            { cache: 'no-store' },
            15000,
          );
        } catch {
          break;
        }
      } else {
        break;
      }
    }
    if (latest.complete || Number(latest.pending ?? 0) <= 0) break;
  }
  return { ...queued, ...latest, pending: Number(latest.pending ?? initialPending), accepted: true };
};

export type UploadedMediaFile = {
  name: string;
  url: string;
  kind: 'image' | 'video';
  mimeType?: string;
  size?: number;
};

export type GalleryAutoPostPlatform = 'facebook' | 'instagram' | 'threads' | 'linkedin' | 'twitter' | 'youtube' | 'tiktok';
export type GalleryAutoPostJob = {
  active: boolean;
  intervalHours: number;
  assets: Array<{ id: string; url: string; kind: 'image' | 'video'; name: string }>;
  platforms: GalleryAutoPostPlatform[];
  caption: string;
  cursor: number;
  cycles: number;
  nextRunAt: number | null;
  runToken: string | null;
  lastRunAt: number | null;
  error: string | null;
  lastResults: Array<{ platform: string; status: 'posted' | 'failed'; error?: string }>;
};
export const fetchGalleryAutoPost = (): Promise<{ job: GalleryAutoPostJob | null; platforms: GalleryAutoPostPlatform[] }> =>
  authedFetch('/api/gallery/autopost', { cache: 'no-store' });
export const startGalleryAutoPost = (input: Pick<GalleryAutoPostJob, 'intervalHours' | 'assets' | 'platforms' | 'caption'>): Promise<{ job: GalleryAutoPostJob }> =>
  authedFetch('/api/gallery/autopost', { method: 'POST', body: JSON.stringify(input) });
export const stopGalleryAutoPost = (): Promise<{ job: GalleryAutoPostJob | null }> =>
  authedFetch('/api/gallery/autopost', { method: 'DELETE' });
export const resumeGalleryAutoPost = (): Promise<{ job: GalleryAutoPostJob }> =>
  authedFetch('/api/gallery/autopost/resume', { method: 'POST' });
export type NatureRotation = { active: boolean; nextRunAt: number | null; count: number; photosPerPost?: number;
  platforms?: GalleryAutoPostPlatform[]; error: string | null };
export const fetchNatureRotation = (): Promise<{ job: NatureRotation | null }> =>
  authedFetch('/api/gallery/autopost/nature', { cache: 'no-store' });
export const stopNatureRotation = (): Promise<{ stopped: boolean }> =>
  authedFetch('/api/gallery/autopost/nature', { method: 'DELETE' });
export const resumeNatureRotation = (): Promise<{ job: NatureRotation }> =>
  authedFetch('/api/gallery/autopost/nature/resume', { method: 'POST' });

export const uploadMediaFiles = async (files: File[]) => {
  const uploaded: UploadedMediaFile[] = [];
  for (const file of files) {
    if (typeof file.size === 'number' && file.size > MAX_MEDIA_FILE_BYTES) {
      throw new Error(`${file.name || 'This video'} is larger than the 80 MB upload limit.`);
    }
    const formData = new FormData();
    formData.append('files', file);
    const result = await authedMultipartFetch('/api/media/upload', formData) as { files: UploadedMediaFile[] };
    uploaded.push(...(result.files ?? []));
  }
  return { files: uploaded };
};

export type SocialPost = {
  id: string;
  platform: string;
  status: string;
  caption?: string;
  scheduledFor?: { seconds: number };
  postedAt?: { seconds: number };
  errorMessage?: string;
  createdAt?: { seconds: number };
  videoUrl?: string;
  imageUrls?: string[];
};

export type SocialTodaySummary = {
  date: string;
  totalPosted: number;
  videoPosts: number;
  perPlatform: Record<string, number>;
};

export type SocialHistory = {
  posts: SocialPost[];
  summary: { perPlatform: Record<string, number>; byStatus: Record<string, number> };
  todayPosts?: SocialPost[];
  todaySummary?: SocialTodaySummary;
  daily: any[];
};

export type SocialConnectionStatus = {
  facebook: boolean;
  instagram: boolean;
  threads: boolean;
  linkedin: boolean;
  twitter: boolean;
  whatsapp: boolean;
  tiktok: boolean;
  youtube: boolean;
};

export const fetchSocialHistory = async (options?: {
  userId?: string;
  noCache?: boolean;
}): Promise<SocialHistory & { userId?: string }> => {
  const params = new URLSearchParams();
  if (options?.userId) params.set('userId', options.userId);
  if (options?.noCache) params.set('ts', Date.now().toString());
  const query = params.toString();
  return authedFetch(`/api/social/history${query ? `?${query}` : ''}`, {
    cache: options?.noCache ? 'no-store' : 'default',
    headers: options?.noCache ? { 'Cache-Control': 'no-cache' } : undefined,
  });
};

export const fetchRecoveredGallery = (): Promise<{ urls: string[] }> =>
  authedFetch('/api/media/recover-gallery', { cache: 'no-store' });

export type SocialAccountLabels = Partial<Record<keyof SocialConnectionStatus, string | null>>;

export const fetchSocialStatus = async (): Promise<{ status: SocialConnectionStatus; accountLabels?: SocialAccountLabels }> => {
  return authedFetch('/api/social/status');
};

export type FacebookPageEvent = { id: string; text: string | null; type: 'comment' | 'dm'; receivedAt: string | null };
export const fetchFacebookPageEvents = (): Promise<{ events: FacebookPageEvent[] }> =>
  authedFetch('/api/social/facebook/page-events', { cache: 'no-store' });

export type MetaVehicleCatalog = { id: string; name: string; businessName: string };
export const fetchMetaVehicleCatalogs = (): Promise<{ catalogs: MetaVehicleCatalog[]; canImportCarMarket: boolean }> =>
  authedFetch('/api/social/facebook/catalogs', { cache: 'no-store' });
export const previewCatalogVehicle = (listingUrl: string): Promise<Record<string, string | string[]>> =>
  authedFetch('/api/social/facebook/catalogs/car-market-preview', { method: 'POST', body: JSON.stringify({ listingUrl }) });
export const submitCatalogVehicle = (catalogId: string, vehicle: Record<string, string | string[]>): Promise<{ handle: string; warning: boolean }> =>
  authedFetch(`/api/social/facebook/catalogs/${encodeURIComponent(catalogId)}/vehicles`, { method: 'POST', body: JSON.stringify(vehicle) });
export const checkCatalogVehicle = (catalogId: string, handle: string): Promise<{ status: 'pending' | 'complete' | 'warnings' | 'failed' }> =>
  authedFetch(`/api/social/facebook/catalogs/${encodeURIComponent(catalogId)}/status`, { method: 'POST', body: JSON.stringify({ handle }) });

export type InstagramInboxMessage = {
  id: string;
  platform: 'instagram' | string;
  type: 'dm' | string;
  senderId: string;
  senderUsername: string | null;
  text: string;
  replyStatus: 'pending' | 'sent' | 'failed' | 'disabled' | 'manual_sent' | string;
  replyText: string | null;
  replyError: string | null;
  createdAt: string | null;
  replyAt: string | null;
  updatedAt: string | null;
};

export type InstagramInboxResponse = {
  messages: InstagramInboxMessage[];
  autoResponseEnabled: boolean;
  autoResponsePreferenceKnown?: boolean;
  connection: { connected: boolean; username: string | null };
};

export const fetchInstagramInbox = async (): Promise<InstagramInboxResponse> =>
  authedFetch('/api/instagram/messages', { cache: 'no-store' });

export const syncInstagramInbox = async (): Promise<{
  synced: number;
  replied: number;
  conversations: number;
}> =>
  authedFetch('/api/instagram/messages/sync', { method: 'POST', cache: 'no-store' });

export const updateInstagramAutoResponse = async (enabled: boolean): Promise<{ enabled: boolean }> =>
  authedFetch('/api/instagram/auto-response', { method: 'PUT', body: JSON.stringify({ enabled }) });

export const replyToInstagramInboxMessage = async (messageId: string, text: string): Promise<{ message: InstagramInboxMessage }> =>
  authedFetch('/api/instagram/messages/reply', { method: 'POST', body: JSON.stringify({ messageId, text }) });

export const fetchMetaConnectUrl = async (platform?: 'facebook' | 'instagram' | 'ads', returnUrl?: string): Promise<{ url?: string }> => {
  const params = new URLSearchParams();
  if (platform) params.set('platform', platform);
  if (returnUrl) params.set('returnUrl', returnUrl);
  const query = params.toString() ? `?${params.toString()}` : '';
  return authedFetch(`/integrations/meta/connect-url${query}`);
};

export const fetchInstagramConnectUrl = async (returnUrl?: string): Promise<{ url?: string }> => {
  const query = returnUrl ? `?returnUrl=${encodeURIComponent(returnUrl)}` : '';
  return authedFetch(`/integrations/instagram/connect-url${query}`);
};

export const fetchThreadsConnectUrl = async (returnUrl?: string): Promise<{ url?: string }> => {
  const query = returnUrl ? `?returnUrl=${encodeURIComponent(returnUrl)}` : '';
  return authedFetch(`/integrations/threads/connect-url${query}`);
};

export type WhatsAppEmbeddedSignupConfig = { appId: string; configId: string; graphVersion: string };
export type WhatsAppEmbeddedSignupResult = {
  connected: boolean;
  whatsapp?: { displayPhoneNumber?: string; verifiedName?: string };
};
export const fetchWhatsAppEmbeddedSignupConfig = async (): Promise<WhatsAppEmbeddedSignupConfig> => authedFetch('/integrations/whatsapp/config');
export const completeWhatsAppEmbeddedSignup = async (payload: { code: string; wabaId: string; phoneNumberId: string; businessId?: string; orgId?: string | null }): Promise<WhatsAppEmbeddedSignupResult> =>
  authedFetch('/integrations/whatsapp/complete', { method: 'POST', body: JSON.stringify(payload) }, 75000);

export const fetchLinkedInConnectUrl = async (returnUrl?: string): Promise<{ url?: string }> => {
  const query = returnUrl ? `?returnUrl=${encodeURIComponent(returnUrl)}` : '';
  return authedFetch(`/integrations/linkedin/connect-url${query}`);
};

export const fetchTwitterConnectUrl = async (returnUrl?: string): Promise<{ url?: string }> => {
  const query = returnUrl ? `?returnUrl=${encodeURIComponent(returnUrl)}` : '';
  return authedFetch(`/integrations/twitter/connect-url${query}`);
};

export const saveSocialCredentials = async (userId: string, credentials: any) => {
  const body = JSON.stringify({ userId, credentials });
  return authedFetch('/api/social/credentials', { method: 'POST', body });
};

export const disconnectSocialPlatform = async (platform: string) => {
  return authedFetch(`/api/social/credentials/${encodeURIComponent(platform)}`, { method: 'DELETE' });
};

const toSeconds = (timestamp: any): number | undefined => {
  if (!timestamp) return undefined;
  if (typeof timestamp.seconds === 'number') return timestamp.seconds;
  if (typeof timestamp._seconds === 'number') return timestamp._seconds;
  if (typeof timestamp.toDate === 'function') return Math.floor(timestamp.toDate().getTime() / 1000);
  return undefined;
};

export const subscribeSocialHistory = (
  userId: string,
  onData: (history: SocialHistory) => void,
  onError?: (err: unknown) => void
): Unsubscribe | null => {
  if (!isFirebaseEnabled || !realtimeDb || !userId) return null;

  const historyQuery = query(
    collection(realtimeDb, 'scheduledPosts'),
    where('userId', '==', userId),
    orderBy('createdAt', 'desc'),
    limit(120)
  );

  return onSnapshot(
    historyQuery,
    snap => {
      const posts: SocialPost[] = snap.docs.map(doc => {
        const data = doc.data() as any;
        const scheduledSeconds = toSeconds(data.scheduledFor);
        const postedSeconds = toSeconds(data.postedAt);
        const createdSeconds = toSeconds(data.createdAt);
        return {
          id: doc.id,
          platform: (data.platform as string) ?? 'unknown',
          status: (data.status as string) ?? 'pending',
          scheduledFor: scheduledSeconds ? { seconds: scheduledSeconds } : undefined,
          postedAt: postedSeconds ? { seconds: postedSeconds } : undefined,
          createdAt: createdSeconds ? { seconds: createdSeconds } : undefined,
          errorMessage: (data.errorMessage as string | undefined) ?? undefined
        };
      });

      const summary = posts.reduce(
        (acc, post) => {
          acc.perPlatform[post.platform] = (acc.perPlatform[post.platform] ?? 0) + 1;
          acc.byStatus[post.status] = (acc.byStatus[post.status] ?? 0) + 1;
          return acc;
        },
        { perPlatform: {} as Record<string, number>, byStatus: {} as Record<string, number> }
      );

      onData({ posts, summary, daily: [] });
    },
    err => onError?.(err)
  );
};
