import axios from 'axios';
import { TwitterApi, type EUploadMimeType } from 'twitter-api-v2';
import { twitterUserToken, type TwitterAccount } from '../../../services/twitterOAuthService';

type PublishInput = {
  caption: string;
  imageUrls: string[];
  videoUrl?: string;
  quoteTweetId?: string;
  credentials?: {
    twitter?: TwitterAccount;
  };
};

const inferVideoMimeType = (url: string, contentType?: string) => {
  const normalized = (contentType || '').toLowerCase();
  if (normalized.startsWith('video/')) return normalized;
  const lower = url.toLowerCase();
  if (lower.endsWith('.mov')) return 'video/quicktime';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.m4v')) return 'video/mp4';
  return 'video/mp4';
};

const parseDataImageUrl = (value: string): { buffer: Buffer; mimeType: string } | null => {
  const trimmed = value.trim();
  const match = trimmed.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return null;
  try {
    return {
      mimeType: match[1],
      buffer: Buffer.from(match[2], 'base64'),
    };
  } catch {
    return null;
  }
};

function legacyTwitterClient(account?: TwitterAccount) {
  const accessToken = account?.accessToken;
  const accessSecret = account?.accessSecret;
  const appKey =
    account?.appKey ??
    account?.consumerKey ??
    process.env.TWITTER_API_KEY ??
    process.env.TWITTER_CONSUMER_KEY;
  const appSecret =
    account?.appSecret ??
    account?.consumerSecret ??
    process.env.TWITTER_API_SECRET ??
    process.env.TWITTER_CONSUMER_SECRET;

  if (!appKey || !appSecret) {
    throw new Error('Missing Twitter app credentials (TWITTER_API_KEY / TWITTER_API_SECRET)');
  }
  if (!accessToken || !accessSecret) {
    throw new Error('Missing user Twitter credentials (accessToken / accessSecret)');
  }

  return new TwitterApi({
    appKey,
    appSecret,
    accessToken,
    accessSecret,
  });

}

export async function publishToTwitter(input: PublishInput): Promise<{ remoteId?: string }> {
  const { caption, imageUrls = [], videoUrl, quoteTweetId, credentials } = input;
  const account = credentials?.twitter;
  const oauth2 = account?.oauthVersion === '2.0';
  const client = oauth2 ? new TwitterApi(await twitterUserToken(account)) : legacyTwitterClient(account);
  const rw = client.readWrite;
  const uploadMedia = (buffer: Buffer, mimeType: string, isVideo: boolean) => oauth2
    ? rw.v2.uploadMedia(buffer, { media_type: mimeType as EUploadMimeType,
        media_category: isVideo ? 'tweet_video' : mimeType === 'image/gif' ? 'tweet_gif' : 'tweet_image' })
    : rw.v1.uploadMedia(buffer, { mimeType, target: 'tweet' });

  try {
    const mediaIds: string[] = [];
    let mediaUploadBlocked = false;
    if (videoUrl) {
      try {
        const res = await axios.get(videoUrl, { responseType: 'arraybuffer', timeout: 120000 });
        const buffer = Buffer.from(res.data);
        const contentType = inferVideoMimeType(videoUrl, res.headers['content-type']);
        const mediaId = await uploadMedia(buffer, contentType, true);
        mediaIds.push(String(mediaId));
      } catch (err) {
        if (oauth2) throw err;
        console.warn('[twitter] video upload failed for', videoUrl, err instanceof Error ? err.message : err);
        mediaUploadBlocked = true;
      }
    } else {
      for (const url of imageUrls) {
        try {
          const dataImage = parseDataImageUrl(url);
          let buffer: Buffer;
          let contentType: string | undefined;
          if (dataImage) {
            buffer = dataImage.buffer;
            contentType = dataImage.mimeType;
          } else {
            const res = await axios.get(url, { responseType: 'arraybuffer' });
            buffer = Buffer.from(res.data);
            contentType = res.headers['content-type'] ?? undefined;
          }
          const imageType = contentType || 'image/png';
          const mediaId = await uploadMedia(buffer, imageType, false);
          mediaIds.push(String(mediaId));
        } catch (err) {
          if (oauth2) throw err;
          console.warn('[twitter] media upload failed for', url, err instanceof Error ? err.message : err);
          mediaUploadBlocked = true;
          break;
        }
      }
    }

    // X's newer access tiers may block v1.1 tweet creation; use v2 for posting.
    const payload: any = { text: caption };
    if (mediaIds.length && !mediaUploadBlocked) payload.media = { media_ids: mediaIds };
    if (quoteTweetId) payload.quote_tweet_id = quoteTweetId;

    try {
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-ignore
      const tweet = await rw.v2.tweet(payload);
      const rawId = tweet?.data?.id;
      const remoteId = rawId !== undefined && rawId !== null ? String(rawId) : undefined;
      return { remoteId };
    } catch (publishError) {
      const errAny = publishError as any;
      const mediaAttached = Boolean(payload.media?.media_ids?.length);
      const forbidden = Number(errAny?.code ?? errAny?.status) === 403;
      if (!oauth2 && mediaAttached && forbidden) {
        console.warn('[twitter] media tweet forbidden; retrying text-only');
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-ignore
        const retryTweet = await rw.v2.tweet({ text: caption });
        const rawRetryId = retryTweet?.data?.id;
        const remoteRetryId = rawRetryId !== undefined && rawRetryId !== null ? String(rawRetryId) : undefined;
        return { remoteId: remoteRetryId };
      }
      throw publishError;
    }
  } catch (error) {
    if (oauth2) {
      const providerError = error as { code?: number; response?: { status?: number } };
      const status = providerError?.response?.status ?? providerError?.code;
      console.warn('[twitter] OAuth 2.0 publishing failed', { status });
      throw new Error(typeof status === 'number' ? `X rejected the publish request (HTTP ${status}).` : 'Dotti could not publish to X.');
    }
    const errAny = error as any;
    console.error('[twitter] publish error', {
      message: error instanceof Error ? error.message : String(error),
      code: errAny?.code,
      status: errAny?.code ?? errAny?.status,
      data: errAny?.data ?? errAny?.response?.data,
      errors: errAny?.errors,
      rateLimit: errAny?.rateLimitError,
    });
    throw error;
  }
}
