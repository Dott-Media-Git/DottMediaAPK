import { z } from 'zod';

export const videoLoopPlatforms = ['instagram_reels', 'facebook', 'linkedin'] as const;
export const videoLoopSettings = z.object({
  brief: z.string().trim().min(12).max(2400),
  intervalHours: z.union([z.literal(24), z.literal(48), z.literal(168)]),
  monthlyLimit: z.number().int().min(1).max(12),
  mode: z.enum(['review', 'automatic']),
  platforms: z.array(z.enum(videoLoopPlatforms)).max(3).refine(items => new Set(items).size === items.length),
  enabled: z.boolean(),
}).refine(value => value.mode !== 'automatic' || value.platforms.length > 0, {
  message: 'Select at least one channel for automatic publishing.',
});

export const videoEpisodeScript = z.object({
  title: z.string().trim().min(6).max(85),
  script: z.string().trim().min(35).max(155),
  scene: z.string().trim().min(25).max(650),
  caption: z.string().trim().min(12).max(450),
});

export type VideoLoopSettings = z.infer<typeof videoLoopSettings>;
export type VideoLoopPlatform = typeof videoLoopPlatforms[number];
export type VideoEpisode = Partial<z.infer<typeof videoEpisodeScript>> & {
  id: string;
  status: 'queued' | 'preparing' | 'rendering' | 'ready' | 'publishing' | 'scheduled' | 'failed';
  startedAt: string;
  changedAt: string;
  mode: VideoLoopSettings['mode'];
  providerId?: string;
  platforms?: VideoLoopPlatform[];
  postIds?: string[];
  error?: string;
};

export type VideoLoopState = {
  settings: VideoLoopSettings;
  destinationIds?: Partial<Record<VideoLoopPlatform, string>>;
  nextRun: string | null;
  period: string;
  used: number;
  recent: Array<{ title: string; script: string }>;
  episode?: VideoEpisode;
};

export type VideoLoopRow = { user_id: string; version: number; state: VideoLoopState };

export const isWorking = (episode?: VideoEpisode) =>
  episode && ['queued', 'preparing', 'rendering', 'publishing'].includes(episode.status);

export const canStartEpisode = (state: VideoLoopState, now: Date) => {
  if (isWorking(state.episode) || state.episode?.status === 'ready') return false;
  const month = now.toISOString().slice(0, 7);
  return state.period !== month || state.used < state.settings.monthlyLimit;
};

export const beginEpisode = (state: VideoLoopState, id: string, now: Date): VideoLoopState => {
  if (!canStartEpisode(state, now)) throw new Error('Review the current video or wait for the monthly limit to reset.');
  const startedAt = now.toISOString();
  const period = startedAt.slice(0, 7);
  return {
    ...state,
    period,
    used: (state.period === period ? state.used : 0) + 1,
    nextRun: state.settings.enabled
      ? new Date(now.getTime() + state.settings.intervalHours * 3_600_000).toISOString()
      : null,
    episode: { id, startedAt, changedAt: startedAt, status: 'queued', mode: state.settings.mode },
  };
};

const scriptKey = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export const isRepeatedScript = (
  recent: VideoLoopState['recent'],
  draft: Pick<z.infer<typeof videoEpisodeScript>, 'title' | 'script'>,
) => recent.some(({ title, script }) => scriptKey(title) === scriptKey(draft.title) || scriptKey(script) === scriptKey(draft.script));

export const shouldAutoQueue = (state: VideoLoopState) =>
  state.settings.enabled && state.settings.mode === 'automatic' && state.episode?.mode === 'automatic'
  && state.episode.status === 'ready';
