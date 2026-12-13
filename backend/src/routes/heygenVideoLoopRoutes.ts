import { Router, type Request, type Response } from 'express';
import createError from 'http-errors';
import { z } from 'zod';
import { requireFirebaseStrict, type AuthedRequest } from '../middleware/firebaseAuth.js';
import { supabaseFallbackService } from '../services/supabaseFallbackService.js';
import { videoLoopSettings } from '../services/heygenVideoLoopState.js';
import {
  getVideoEpisodePreview, heyGenVideoConfigured, isHeyGenVideoOwner, queueVideoEpisode,
  reviewVideoEpisode, saveVideoLoopSettings, videoLoopTargets,
} from '../services/heygenVideoLoopService.js';

const router = Router();
const reviewSchema = z.object({ id: z.uuid(), action: z.enum(['publish', 'discard']) });
const userId = (request: Request) => (request as AuthedRequest).authUser?.uid ?? '';

function assertEnabled(request: Request) {
  const uid = userId(request);
  if (!isHeyGenVideoOwner(uid)) throw createError(404, 'Video loop is unavailable.');
  if (!heyGenVideoConfigured()) throw createError(503, 'HeyGen is waiting for its server configuration.');
  return uid;
}

function sendError(response: Response, error: unknown) {
  if (error instanceof z.ZodError) {
    response.status(400).json({ message: error.issues[0]?.message ?? 'Check the video loop settings.' });
    return;
  }
  if (createError.isHttpError(error) && error.expose) {
    response.status(error.status).json({ message: error.message });
    return;
  }
  response.status(503).json({ message: 'Dotti couldn’t complete the video loop request. Please try again.' });
}

router.use('/content/video-loop', requireFirebaseStrict, (_request, response, next) => {
  response.setHeader('Cache-Control', 'no-store');
  next();
});

router.get('/content/video-loop', async (request, response) => {
  try {
    const uid = userId(request);
    if (!isHeyGenVideoOwner(uid)) return response.json({ available: false });
    if (!heyGenVideoConfigured()) return response.json({ available: true, configured: false });
    const [row, targets] = await Promise.all([
      supabaseFallbackService.getHeyGenVideoLoop(uid), videoLoopTargets(uid),
    ]);
    const platforms = Object.keys(targets);
    const channelLabels = Object.fromEntries(Object.entries(targets).map(([channel, target]) => [channel, target.label]));
    return response.json({ available: true, configured: true, state: row?.state ?? null, platforms, channelLabels });
  } catch (error) { sendError(response, error); }
});

router.put('/content/video-loop', async (request, response) => {
  try {
    const uid = assertEnabled(request);
    const state = await saveVideoLoopSettings(uid, videoLoopSettings.parse(request.body));
    response.json({ state });
  } catch (error) { sendError(response, error); }
});

router.post('/content/video-loop/generate', async (request, response) => {
  try {
    const state = await queueVideoEpisode(assertEnabled(request));
    response.status(202).json({ state });
  } catch (error) { sendError(response, error); }
});

router.post('/content/video-loop/review', async (request, response) => {
  try {
    const uid = assertEnabled(request);
    const { id, action } = reviewSchema.parse(request.body);
    const state = await reviewVideoEpisode(uid, id, action);
    response.json({ state });
  } catch (error) { sendError(response, error); }
});

router.get('/content/video-loop/preview/:episodeId', async (request, response) => {
  try {
    const uid = assertEnabled(request);
    const url = await getVideoEpisodePreview(uid, z.uuid().parse(request.params.episodeId));
    response.json({ url });
  } catch (error) { sendError(response, error); }
});

export default router;
