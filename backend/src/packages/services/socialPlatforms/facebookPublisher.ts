import axios from 'axios';
import { SocialAccounts } from '../socialPostingService';
import { appendCommentToDmCaptionCta } from '../../../services/commentToDmService';

const http = axios.create({
  timeout: Math.max(Number(process.env.SOCIAL_PUBLISH_HTTP_TIMEOUT_MS ?? 20_000), 5_000),
});

type PublishInput = {
  caption: string;
  imageUrls: string[];
  videoUrl?: string;
  credentials?: SocialAccounts;
  maxImages?: number;
  preserveCaption?: boolean;
  requireAllImages?: boolean;
};

// v18 falls back to the deprecated publish_actions behavior for Page media.
// Keep Facebook publishing aligned with the current Page publishing API while
// still allowing an explicit META_GRAPH_VERSION override in production.
const GRAPH_VERSION = process.env.META_GRAPH_VERSION ?? 'v23.0';
const FACEBOOK_ALBUM_MAX_IMAGES = Math.min(
  Math.max(Number(process.env.FACEBOOK_ALBUM_MAX_IMAGES ?? 1), 1),
  10,
);

const isPayloadSizeError = (error: any) => {
  const message = String(error?.response?.data?.error?.message || error?.message || '').toLowerCase();
  return (
    message.includes('reduce the amount of data') ||
    message.includes('too much data') ||
    message.includes('request entity') ||
    message.includes('attached_media')
  );
};

const resolveFacebookAnalyticsId = async (objectId: string, accessToken: string) => {
  try {
    const response = await http.get(`https://graph.facebook.com/${GRAPH_VERSION}/${objectId}`, {
      params: {
        fields: 'page_story_id,post_id',
        access_token: accessToken,
      },
      timeout: 20000,
    });
    return response.data?.page_story_id || response.data?.post_id || objectId;
  } catch {
    return objectId;
  }
};

export async function publishToFacebook(input: PublishInput): Promise<{ remoteId?: string }> {
  const { credentials } = input;
  if (!credentials?.facebook) {
    throw new Error('Missing Facebook credentials');
  }

  const { accessToken, pageId } = credentials.facebook;
  const caption = input.preserveCaption ? input.caption : appendCommentToDmCaptionCta(input.caption, { pageId });
  const maxImages = input.maxImages ? Math.min(Math.max(input.maxImages, 1), 10) : FACEBOOK_ALBUM_MAX_IMAGES;
  const baseUrl = `https://graph.facebook.com/${GRAPH_VERSION}/${pageId}`;
  const publishSinglePhoto = () =>
    http.post(`${baseUrl}/photos`, {
      url: input.imageUrls[0],
      message: caption,
      access_token: accessToken,
    });

  try {
    if (input.requireAllImages && input.imageUrls.length > maxImages) {
      throw new Error('The Facebook post exceeds its configured photo count.');
    }
    let response;
    if (input.videoUrl) {
      response = await http.post(`${baseUrl}/videos`, {
        file_url: input.videoUrl,
        description: caption,
        access_token: accessToken,
      });
    } else if (input.imageUrls && input.imageUrls.length > 1 && maxImages > 1) {
      try {
        const photoUploads = await Promise.all(
          input.imageUrls.slice(0, maxImages).map(url =>
            http.post(`${baseUrl}/photos`, {
              url,
              published: false,
              access_token: accessToken,
            }),
          ),
        );
        const attached_media = photoUploads
          .map(upload => upload.data?.id)
          .filter(Boolean)
          .map(id => ({ media_fbid: id }));
        if (!attached_media.length) {
          throw new Error('No Facebook photo IDs returned for multi-photo post');
        }
        if (input.requireAllImages && new Set(attached_media.map(media => media.media_fbid)).size !== input.imageUrls.length) {
          throw new Error('Facebook did not prepare all photos for the post.');
        }
        response = await http.post(`${baseUrl}/feed`, {
          message: caption,
          attached_media,
          access_token: accessToken,
        });
      } catch (error) {
        if (input.requireAllImages || input.preserveCaption || !isPayloadSizeError(error)) throw error;
        console.warn('Facebook multi-photo publish too large; retrying with single cover image');
        response = await publishSinglePhoto();
      }
    } else if (input.imageUrls && input.imageUrls.length > 0) {
      // Post photo
      response = await publishSinglePhoto();
    } else {
      // Post text only
      response = await http.post(`${baseUrl}/feed`, {
        message: caption,
        access_token: accessToken,
      });
    }

    if (response.data && response.data.id) {
      const analyticsId =
        response.data.post_id ||
        response.data.page_story_id ||
        (await resolveFacebookAnalyticsId(response.data.id, accessToken));
      return { remoteId: analyticsId || response.data.id };
    }
    throw new Error('No ID returned from Facebook');
  } catch (error: any) {
    console.error('Facebook publish error:', error.response?.data || error.message);
    throw new Error(error.response?.data?.error?.message || 'Facebook publish failed');
  }
}

export async function publishToFacebookStory(input: PublishInput): Promise<{ remoteId?: string }> {
  const { credentials } = input;
  if (!credentials?.facebook) {
    throw new Error('Missing Facebook credentials');
  }

  const { accessToken, pageId } = credentials.facebook;
  const baseUrl = `https://graph.facebook.com/${GRAPH_VERSION}/${pageId}`;
  const mediaUrl = input.videoUrl || input.imageUrls?.[0];

  if (!mediaUrl) {
    throw new Error('Facebook Story requires an image or video URL');
  }

  try {
    if (!input.videoUrl) {
      const photoResponse = await http.post(`${baseUrl}/photos`, {
        url: mediaUrl,
        published: false,
        access_token: accessToken,
      });
      const photoId = photoResponse.data?.id;
      if (!photoId) {
        throw new Error('No photo ID returned from Facebook Story upload');
      }
      const storyResponse = await http.post(`${baseUrl}/photo_stories`, {
        photo_id: photoId,
        access_token: accessToken,
      });
      if (storyResponse.data?.success || storyResponse.data?.post_id) {
        return { remoteId: storyResponse.data?.post_id ?? photoId };
      }
      throw new Error('No ID returned from Facebook Story publish');
    }

    const payload = {
      access_token: accessToken,
      file_url: mediaUrl,
    };
    const response = await http.post(`${baseUrl}/stories`, payload);
    if (response.data && response.data.id) {
      return { remoteId: response.data.id };
    }
    throw new Error('No ID returned from Facebook Story');
  } catch (error: any) {
    console.error('Facebook Story publish error:', error.response?.data || error.message);
    throw new Error(error.response?.data?.error?.message || 'Facebook Story publish failed');
  }
}
