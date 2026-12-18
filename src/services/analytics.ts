import { env } from '@services/env';
import { getIdToken, isFirebaseEnabled, realtimeDb } from '@services/firebase';
import {
  collection,
  doc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  type Unsubscribe,
} from 'firebase/firestore';
import type { CRMAnalytics } from '@models/crm';

export type DashboardAnalytics = CRMAnalytics & {
  jobBreakdown: {
    active: number;
    queued: number;
    failed: number;
  };
  recentJobs: Array<{
    jobId: string;
    scenarioId?: string | null;
    status: string;
    updatedAt?: string;
  }>;
  history: Array<{
    date: string;
    leads: number;
    engagement: number;
    conversions: number;
    feedbackScore: number;
  }>;  
};

export type OutboundStats = {
  prospectsContacted: number;
  responders: number;
  replies: number;
  positiveReplies: number;
  conversions: number;
  demoBookings: number;
  conversionRate: number;
};

export type LiveSocialPlatformStats = {
  connected: boolean;
  views: number;
  interactions: number;
  engagementRate: number;
  conversions: number;
  postsAnalyzed: number;
  followers?: number;
};

export type LiveSocialStats = {
  generatedAt: string;
  lookbackHours: number;
  summary: {
    views: number;
    interactions: number;
    engagementRate: number;
    conversions: number;
  };
  web: {
    visitors: number;
    interactions: number;
    redirectClicks: number;
    engagementRate: number;
  };
  platforms: {
    facebook: LiveSocialPlatformStats;
    instagram: LiveSocialPlatformStats;
    threads: LiveSocialPlatformStats;
    linkedin: LiveSocialPlatformStats;
    x: LiveSocialPlatformStats;
    web: LiveSocialPlatformStats;
  };
};

export type ActivityHeatmapDaily = {
  date: string;
  views: number;
  interactions: number;
  outbound: number;
  conversions: number;
  redirectClicks?: number;
};

const emptyLiveSocialPlatformStats: LiveSocialPlatformStats = {
  connected: false,
  views: 0,
  interactions: 0,
  engagementRate: 0,
  conversions: 0,
  postsAnalyzed: 0,
  followers: 0,
};

const emptyLiveSocialStats: LiveSocialStats = {
  generatedAt: new Date(0).toISOString(),
  lookbackHours: 72,
  summary: {
    views: 0,
    interactions: 0,
    engagementRate: 0,
    conversions: 0,
  },
  web: {
    visitors: 0,
    interactions: 0,
    redirectClicks: 0,
    engagementRate: 0,
  },
  platforms: {
    facebook: { ...emptyLiveSocialPlatformStats },
    instagram: { ...emptyLiveSocialPlatformStats },
    threads: { ...emptyLiveSocialPlatformStats },
    linkedin: { ...emptyLiveSocialPlatformStats },
    x: { ...emptyLiveSocialPlatformStats },
    web: { ...emptyLiveSocialPlatformStats },
  },
};

const toFiniteNumber = (value: unknown, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const normalizePlatform = (value: any): LiveSocialPlatformStats => ({
  connected: Boolean(value?.connected),
  views: toFiniteNumber(value?.views),
  interactions: toFiniteNumber(value?.interactions),
  engagementRate: toFiniteNumber(value?.engagementRate),
  conversions: toFiniteNumber(value?.conversions),
  postsAnalyzed: toFiniteNumber(value?.postsAnalyzed),
  followers: toFiniteNumber(value?.followers),
});

const normalizeLiveSocialStats = (value: any, requestedLookbackHours?: number): LiveSocialStats => ({
  generatedAt:
    typeof value?.generatedAt === 'string' && value.generatedAt
      ? value.generatedAt
      : new Date().toISOString(),
  lookbackHours: Math.max(
    toFiniteNumber(value?.lookbackHours, requestedLookbackHours ?? 72),
    1,
  ),
  summary: {
    views: toFiniteNumber(value?.summary?.views),
    interactions: toFiniteNumber(value?.summary?.interactions),
    engagementRate: toFiniteNumber(value?.summary?.engagementRate),
    conversions: toFiniteNumber(value?.summary?.conversions),
  },
  web: {
    visitors: toFiniteNumber(value?.web?.visitors),
    interactions: toFiniteNumber(value?.web?.interactions),
    redirectClicks: toFiniteNumber(value?.web?.redirectClicks),
    engagementRate: toFiniteNumber(value?.web?.engagementRate),
  },
  platforms: {
    facebook: normalizePlatform(value?.platforms?.facebook),
    instagram: normalizePlatform(value?.platforms?.instagram),
    threads: normalizePlatform(value?.platforms?.threads),
    linkedin: normalizePlatform(value?.platforms?.linkedin),
    x: normalizePlatform(value?.platforms?.x),
    web: normalizePlatform(value?.platforms?.web),
  },
});

const buildApiUrl = (path: string) => {
  const base = env.apiUrl?.replace(/\/$/, '') ?? '';
  if (!base) return '';
  return `${base}${path.startsWith('/') ? '' : '/'}${path}`;
};

const sanitizeScopeId = (value?: string) => {
  if (!value) return '';
  return value.trim().replace(/[\\/]/g, '_');
};

export const resolveAnalyticsScopeId = (userId?: string, orgId?: string) => {
  const candidate = sanitizeScopeId(orgId ?? userId);
  const envOrg = sanitizeScopeId(env.analyticsOrgId);
  const envUser = sanitizeScopeId(env.analyticsUserId);
  return candidate || envOrg || envUser || undefined;
};

const resolveScopeKey = (scopeId?: string) => sanitizeScopeId(scopeId) || 'global';

const appendScope = (path: string, scopeId?: string) => {
  const scoped = sanitizeScopeId(scopeId);
  if (!scoped) return path;
  const separator = path.includes('?') ? '&' : '?';
  return `${path}${separator}scopeId=${encodeURIComponent(scoped)}`;
};

const buildAuthHeader = async (userId: string) => {
  const headers: Record<string, string> = {};
  const token = await getIdToken();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  } else if (userId && env.offline) {
    headers.Authorization = `Bearer mock-${userId}`;
  }
  return headers;
};

export const fetchAnalytics = async (userId: string, scopeId?: string): Promise<DashboardAnalytics | null> => {
  const endpoint = buildApiUrl(appendScope('/api/analytics', scopeId));
  if (!endpoint) {
    return null;
  }

  const headers = await buildAuthHeader(userId);
  if (!headers.Authorization) {
    console.warn('Missing auth token for analytics request');
    return null;
  }

  try {
    const response = await fetch(endpoint, {
      headers: { ...headers, 'Cache-Control': 'no-cache' },
    });

    if (!response.ok) {
      console.warn('Failed to fetch analytics', response.status);
      return null;
    }

    const payload = await response.json();
    if (!payload.analytics) return null;
    return {
      ...payload.analytics,
      recentJobs: (payload.analytics.recentJobs ?? []).map((job: DashboardAnalytics['recentJobs'][number]) => ({
        ...job,
        updatedAt: job.updatedAt ?? undefined
      })),
      history: payload.analytics.history ?? []
    };
  } catch (error) {
    console.warn('Analytics request could not reach the server', error);
    return null;
  }
};

export const subscribeAnalytics = (
  userId: string,
  onData: (payload: DashboardAnalytics) => void,
  onError?: (err: unknown) => void,
  scopeId?: string
): Unsubscribe | null => {
  if (!userId) return null;
  let active = true;
  let inFlight = false;
  const refresh = async () => {
    if (!active || inFlight) return;
    inFlight = true;
    try {
      const payload = await fetchAnalytics(userId, scopeId);
      if (active && payload) onData(payload);
    } catch (error) {
      if (active) onError?.(error);
    } finally {
      inFlight = false;
    }
  };
  const timer = setInterval(() => void refresh(), 30000);
  return () => {
    active = false;
    clearInterval(timer);
  };
};

type InboundDailyDoc = {
  date?: string;
  leads?: number;
  messages?: number;
  sentimentTotal?: number;
  sentimentSamples?: number;
};

type OutboundDailyDoc = {
  date?: string;
  messagesSent?: number;
  replies?: number;
  conversions?: number;
};

type WebLeadDailyDoc = {
  date?: string;
  leads?: number;
  messages?: number;
};

type WebTrafficDailyDoc = {
  date?: string;
  visitors?: number;
  interactions?: number;
  redirectClicks?: number;
};

type EngagementDailyDoc = {
  date?: string;
  comments?: number;
  replies?: number;
  conversions?: number;
};

const toScore = (avgSentiment: number) => {
  const clamped = Math.max(-1, Math.min(1, avgSentiment));
  return Number(((clamped + 1) * 2.5).toFixed(1));
};

const buildOrgDashboard = (
  inbound: InboundDailyDoc[],
  outbound: OutboundDailyDoc[],
  webLeads: WebLeadDailyDoc[]
): DashboardAnalytics => {
  const byDate = new Map<string, { inbound?: InboundDailyDoc; outbound?: OutboundDailyDoc; web?: WebLeadDailyDoc }>();
  const push = (entry: { date?: string }, key: 'inbound' | 'outbound' | 'web') => {
    const date = entry.date ?? '';
    if (!date) return;
    const existing = byDate.get(date) ?? {};
    byDate.set(date, { ...existing, [key]: entry });
  };
  inbound.forEach(entry => push(entry, 'inbound'));
  outbound.forEach(entry => push(entry, 'outbound'));
  webLeads.forEach(entry => push(entry, 'web'));

  const dates = Array.from(byDate.keys()).sort();
  const history = dates.slice(-14).map(date => {
    const entry = byDate.get(date) ?? {};
    const inboundLeads = Number(entry.inbound?.leads ?? 0);
    const inboundMessages = Number(entry.inbound?.messages ?? 0);
    const webLeadsCount = Number(entry.web?.leads ?? 0);
    const webMessages = Number(entry.web?.messages ?? 0);
    const totalLeads = inboundLeads + webLeadsCount;
    const totalMessages = inboundMessages + webMessages;
    const engagement = totalMessages ? (totalLeads / totalMessages) * 100 : 0;
    const sentimentSamples = Number(entry.inbound?.sentimentSamples ?? 0);
    const sentimentTotal = Number(entry.inbound?.sentimentTotal ?? 0);
    const avgSentiment = sentimentSamples ? sentimentTotal / sentimentSamples : 0;
    return {
      date,
      leads: totalLeads,
      engagement: Number(engagement.toFixed(1)),
      conversions: Number(entry.outbound?.conversions ?? 0),
      feedbackScore: toScore(avgSentiment),
    };
  });

  const latest = history[history.length - 1];
  return {
    leads: latest?.leads ?? 0,
    engagement: latest?.engagement ?? 0,
    conversions: latest?.conversions ?? 0,
    feedbackScore: latest?.feedbackScore ?? 0,
    jobBreakdown: { active: 0, queued: 0, failed: 0 },
    recentJobs: [],
    history,
  };
};

const dashboardActivityScore = (payload: DashboardAnalytics) =>
  payload.history.reduce(
    (acc, row) => acc + Number(row.leads ?? 0) + Number(row.engagement ?? 0) + Number(row.conversions ?? 0),
    0,
  );

const loadOrgDashboardScope = async (scopeKey: string) => {
  const inboundRef = query(
    collection(realtimeDb!, 'analytics', scopeKey, 'inboundDaily'),
    orderBy('date', 'desc'),
    limit(14)
  );
  const outboundRef = query(
    collection(realtimeDb!, 'analytics', scopeKey, 'outboundDaily'),
    orderBy('date', 'desc'),
    limit(14)
  );
  const webRef = query(
    collection(realtimeDb!, 'analytics', scopeKey, 'webLeadsDaily'),
    orderBy('date', 'desc'),
    limit(14)
  );
  const [inboundSnap, outboundSnap, webSnap] = await Promise.all([
    getDocs(inboundRef),
    getDocs(outboundRef),
    getDocs(webRef),
  ]);

  const inbound = inboundSnap.docs.map(doc => ({ date: doc.id, ...(doc.data() as InboundDailyDoc) }));
  const outbound = outboundSnap.docs.map(doc => ({ date: doc.id, ...(doc.data() as OutboundDailyDoc) }));
  const webLeads = webSnap.docs.map(doc => ({ date: doc.id, ...(doc.data() as WebLeadDailyDoc) }));
  return buildOrgDashboard(inbound, outbound, webLeads);
};

export const fetchOrgDashboardAnalytics = async (
  scopeId: string | undefined,
  fallbackScopeId?: string
): Promise<DashboardAnalytics | null> => {
  const userId = fallbackScopeId || scopeId;
  if (!userId) return null;
  // The backend resolves the caller's organization scope from the saved
  // profile and reads Supabase first. Avoid direct Firestore dashboard reads.
  return fetchAnalytics(userId);
};

export const subscribeOrgDashboardAnalytics = (
  scopeId: string | undefined,
  onData: (payload: DashboardAnalytics) => void,
  onError?: (err: unknown) => void,
  fallbackScopeId?: string
): Unsubscribe | null => {
  const userId = fallbackScopeId || scopeId;
  if (!userId) return null;
  let active = true;
  let inFlight = false;
  const refresh = async () => {
    if (!active || inFlight) return;
    inFlight = true;
    try {
      const payload = await fetchOrgDashboardAnalytics(scopeId, userId);
      if (active && payload) onData(payload);
    } catch (error) {
      if (active) onError?.(error);
    } finally {
      inFlight = false;
    }
  };
  const timer = setInterval(() => void refresh(), 30000);
  return () => {
    active = false;
    clearInterval(timer);
  };
};

export const fetchOutboundStats = async (userId?: string, scopeId?: string): Promise<OutboundStats | null> => {
  const endpoint = buildApiUrl(appendScope('/api/stats/outbound', scopeId));
  if (!endpoint) return null;
  try {
    const headers = await buildAuthHeader(userId ?? '');
    const response = await fetch(endpoint, {
      headers: {
        ...headers,
        'Cache-Control': 'no-cache',
      },
    });
    if (!response.ok) {
      console.warn('Failed to fetch outbound stats', response.status);
      return null;
    }
    const payload = await response.json();
    return payload.stats ?? null;
  } catch (error) {
    console.warn('Outbound stats request failed', error);
    return null;
  }
};

const parseOutboundSummary = (data: any): OutboundStats => {
  const prospectsContacted = Number(
    data?.prospectsContacted ?? data?.messagesSent ?? data?.prospectsFound ?? 0
  );
  const responders = Number(data?.responders ?? data?.replies ?? 0);
  const replies = Number(data?.replies ?? 0);
  const conversions = Number(data?.conversions ?? 0);
  const positiveReplies = Number(data?.positiveReplies ?? replies);
  const demoBookings = Number(data?.demosBooked ?? data?.demoBookings ?? 0);
  const conversionRate = prospectsContacted ? conversions / prospectsContacted : 0;
  return {
    prospectsContacted,
    responders,
    replies,
    positiveReplies,
    conversions,
    demoBookings,
    conversionRate: Number(conversionRate.toFixed(2)),
  };
};

const outboundStatsScore = (stats: OutboundStats) =>
  stats.prospectsContacted +
  stats.responders +
  stats.replies +
  stats.positiveReplies +
  stats.conversions +
  stats.demoBookings;

export const subscribeOutboundStats = (
  scopeId: string | undefined,
  onData: (stats: OutboundStats) => void,
  onError?: (err: unknown) => void,
  fallbackScopeId?: string
): Unsubscribe | null => {
  const userId = fallbackScopeId || scopeId;
  if (!userId) return null;
  let active = true;
  let inFlight = false;
  const refresh = async () => {
    if (!active || inFlight) return;
    inFlight = true;
    try {
      const stats = await fetchOutboundStats(userId, scopeId);
      if (active && stats) onData(stats);
    } catch (error) {
      if (active) onError?.(error);
    } finally {
      inFlight = false;
    }
  };
  const timer = setInterval(() => void refresh(), 30000);
  return () => {
    active = false;
    clearInterval(timer);
  };
};

export type InboundStats = {
  messages: number;
  leads: number;
  avgSentiment: number;
  conversionRate: number;
};

export type EngagementStats = {
  comments: number;
  replies: number;
  conversions: number;
  conversionRate: number;
};

export type FollowupStats = {
  sent: number;
  replies: number;
  conversions: number;
  replyRate: number;
  conversionRate: number;
};

export type WebLeadStats = {
  leads: number;
  messages: number;
  conversionRate: number;
};

const simpleFetch = async <T>(path: string, userId?: string, scopeId?: string): Promise<T | null> => {
  const endpoint = buildApiUrl(appendScope(path, scopeId));
  if (!endpoint) return null;
  try {
    const headers = await buildAuthHeader(userId ?? '');
    const response = await fetch(endpoint, {
      headers: {
        ...headers,
        'Cache-Control': 'no-cache',
      },
    });
    if (!response.ok) {
      console.warn(`Failed to fetch ${path}`, response.status);
      return null;
    }
    const payload = await response.json();
    return payload.stats ?? null;
  } catch (error) {
    console.warn(`Analytics fetch error for ${path}`, error);
    return null;
  }
};

export const fetchInboundStats = (userId?: string, scopeId?: string) =>
  simpleFetch<InboundStats>('/api/stats/inbound', userId, scopeId);
export const fetchEngagementStats = (userId?: string, scopeId?: string) =>
  simpleFetch<EngagementStats>('/api/stats/engagement', userId, scopeId);
export const fetchFollowupStats = (userId?: string, scopeId?: string) =>
  simpleFetch<FollowupStats>('/api/stats/followups', userId, scopeId);
export const fetchWebLeadStats = (userId?: string, scopeId?: string) =>
  simpleFetch<WebLeadStats>('/api/stats/webLeads', userId, scopeId);

export const fetchLiveSocialStats = (
  userId?: string,
  scopeId?: string,
  lookbackHours?: number
) => {
  const query = Number.isFinite(lookbackHours)
    ? `/api/stats/socialLive?lookbackHours=${encodeURIComponent(String(lookbackHours))}`
    : '/api/stats/socialLive';
  return simpleFetch<LiveSocialStats>(query, userId, scopeId).then(stats =>
    stats
      ? normalizeLiveSocialStats(stats, lookbackHours)
      : {
          ...emptyLiveSocialStats,
          lookbackHours: Math.max(toFiniteNumber(lookbackHours, emptyLiveSocialStats.lookbackHours), 1),
        },
  );
};

export const fetchActivityHeatmap = (userId?: string, scopeId?: string, days = 14) =>
  simpleFetch<ActivityHeatmapDaily[]>(
    `/api/stats/activityHeatmap?days=${encodeURIComponent(String(days))}`,
    userId,
    scopeId,
  ).then(async stats => {
    const normalizedApiRows = Array.isArray(stats)
      ? stats.map((row: any) => ({
          date: String(row?.date ?? ''),
          views: toFiniteNumber(row?.views),
          interactions: toFiniteNumber(row?.interactions),
          outbound: toFiniteNumber(row?.outbound),
          conversions: toFiniteNumber(row?.conversions),
          redirectClicks: toFiniteNumber(row?.redirectClicks),
        }))
      : [];

    return normalizedApiRows;
  });

export const subscribeWebLeadStats = (
  scopeId: string | undefined,
  onData: (stats: WebLeadStats) => void,
  onError?: (err: unknown) => void
): Unsubscribe | null => {
  if (!scopeId) return null;
  let active = true;
  let inFlight = false;
  const refresh = async () => {
    if (!active || inFlight) return;
    inFlight = true;
    try {
      const stats = await fetchWebLeadStats(scopeId, scopeId);
      if (active && stats) onData(stats);
    } catch (error) {
      if (active) onError?.(error);
    } finally {
      inFlight = false;
    }
  };
  const timer = setInterval(() => void refresh(), 30000);
  return () => {
    active = false;
    clearInterval(timer);
  };
};

const buildActivityHeatmap = (
  webTraffic: WebTrafficDailyDoc[],
  outbound: OutboundDailyDoc[],
  engagement: EngagementDailyDoc[],
  dayLimit = 14,
): ActivityHeatmapDaily[] => {
  const byDate = new Map<
    string,
    {
      views: number;
      interactions: number;
      outbound: number;
      conversions: number;
      redirectClicks: number;
    }
  >();

  const ensureDate = (date?: string) => {
    if (!date) return null;
    const existing =
      byDate.get(date) ?? { views: 0, interactions: 0, outbound: 0, conversions: 0, redirectClicks: 0 };
    byDate.set(date, existing);
    return existing;
  };

  webTraffic.forEach(entry => {
    const row = ensureDate(entry.date);
    if (!row) return;
    row.views += Number(entry.visitors ?? 0);
    row.interactions += Number(entry.interactions ?? 0);
    row.redirectClicks += Number(entry.redirectClicks ?? 0);
  });

  outbound.forEach(entry => {
    const row = ensureDate(entry.date);
    if (!row) return;
    row.outbound += Number(entry.messagesSent ?? entry.replies ?? 0);
    row.conversions += Number(entry.conversions ?? 0);
  });

  engagement.forEach(entry => {
    const row = ensureDate(entry.date);
    if (!row) return;
    row.interactions += Number(entry.comments ?? 0) + Number(entry.replies ?? 0);
    row.conversions += Number(entry.conversions ?? 0);
  });

  return Array.from(byDate.entries())
    .sort((a, b) => `${a[0]}`.localeCompare(`${b[0]}`))
    .slice(-Math.max(dayLimit, 7))
    .map(([date, values]) => ({
      date,
      views: values.views,
      interactions: values.interactions,
      outbound: values.outbound,
      conversions: values.conversions,
      redirectClicks: values.redirectClicks,
    }));
};

const mergeActivityHeatmapRow = (
  target: Map<string, ActivityHeatmapDaily>,
  date: string,
  incoming: Partial<ActivityHeatmapDaily>,
) => {
  if (!date) return;
  const existing =
    target.get(date) ??
    ({
      date,
      views: 0,
      interactions: 0,
      outbound: 0,
      conversions: 0,
      redirectClicks: 0,
    } as ActivityHeatmapDaily);
  existing.views = Math.max(existing.views, Number(incoming.views ?? 0));
  existing.interactions = Math.max(existing.interactions, Number(incoming.interactions ?? 0));
  existing.outbound = Math.max(existing.outbound, Number(incoming.outbound ?? 0));
  existing.conversions = Math.max(existing.conversions, Number(incoming.conversions ?? 0));
  existing.redirectClicks = Math.max(Number(existing.redirectClicks ?? 0), Number(incoming.redirectClicks ?? 0));
  target.set(date, existing);
};

const loadActivityHeatmapScope = async (scopeKey: string, dayLimit: number) => {
  const [webTrafficSnap, outboundSnap, engagementSnap, dailySnap] = await Promise.all([
    getDocs(
      query(collection(realtimeDb!, 'analytics', scopeKey, 'webTrafficDaily'), orderBy('date', 'desc'), limit(dayLimit)),
    ),
    getDocs(
      query(collection(realtimeDb!, 'analytics', scopeKey, 'outboundDaily'), orderBy('date', 'desc'), limit(dayLimit)),
    ),
    getDocs(
      query(collection(realtimeDb!, 'analytics', scopeKey, 'engagementDaily'), orderBy('date', 'desc'), limit(dayLimit)),
    ),
    getDocs(
      query(collection(realtimeDb!, 'analytics', scopeKey, 'daily'), orderBy('date', 'desc'), limit(dayLimit)),
    ),
  ]);

  const byDate = new Map<string, ActivityHeatmapDaily>();

  webTrafficSnap.docs.forEach(docSnap => {
    const data = docSnap.data() as WebTrafficDailyDoc;
    mergeActivityHeatmapRow(byDate, String(data.date ?? docSnap.id ?? ''), {
      views: Number(data.visitors ?? 0),
      interactions: Number(data.interactions ?? 0),
      redirectClicks: Number(data.redirectClicks ?? 0),
    });
  });

  outboundSnap.docs.forEach(docSnap => {
    const data = docSnap.data() as OutboundDailyDoc;
    mergeActivityHeatmapRow(byDate, String(data.date ?? docSnap.id ?? ''), {
      outbound: Number(data.messagesSent ?? data.replies ?? 0),
      conversions: Number(data.conversions ?? 0),
    });
  });

  engagementSnap.docs.forEach(docSnap => {
    const data = docSnap.data() as EngagementDailyDoc;
    mergeActivityHeatmapRow(byDate, String(data.date ?? docSnap.id ?? ''), {
      interactions: Number(data.comments ?? 0) + Number(data.replies ?? 0),
      conversions: Number(data.conversions ?? 0),
    });
  });

  dailySnap.docs.forEach(docSnap => {
    const data = docSnap.data() as any;
    const samples = Math.max(Number(data.samples ?? 1) || 1, 1);
    mergeActivityHeatmapRow(byDate, String(data.date ?? docSnap.id ?? ''), {
      views: Math.round(Number(data.leads ?? 0) / samples),
      interactions: Math.round(Number(data.engagement ?? 0) / samples),
      outbound: Math.round(Number(data.conversions ?? 0) / samples),
      conversions: Math.round(Number(data.conversions ?? 0) / samples),
    });
  });

  return Array.from(byDate.values())
    .sort((a, b) => `${a.date}`.localeCompare(`${b.date}`))
    .slice(-dayLimit);
};

const activityHeatmapScore = (rows: ActivityHeatmapDaily[]) =>
  rows.reduce(
    (acc, row) =>
      acc +
      Number(row.views ?? 0) +
      Number(row.interactions ?? 0) +
      Number(row.outbound ?? 0) +
      Number(row.conversions ?? 0) +
      Number(row.redirectClicks ?? 0),
    0,
  );

export const subscribeLiveActivityHeatmap = (
  scopeId: string | undefined,
  onData: (rows: ActivityHeatmapDaily[]) => void,
  onError?: (err: unknown) => void,
  fallbackScopeId?: string,
  days = 14,
): Unsubscribe | null => {
  const userId = fallbackScopeId || scopeId;
  if (!userId) return null;
  let active = true;
  let inFlight = false;
  const refresh = async () => {
    if (!active || inFlight) return;
    inFlight = true;
    try {
      const rows = await fetchActivityHeatmap(userId, scopeId, days);
      if (active) onData(rows);
    } catch (error) {
      if (active) onError?.(error);
    } finally {
      inFlight = false;
    }
  };
  const timer = setInterval(() => void refresh(), 30000);
  return () => {
    active = false;
    clearInterval(timer);
  };
};
