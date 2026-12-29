import React, { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  useWindowDimensions,
} from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { Ionicons } from '@expo/vector-icons';
import { VictoryAxis, VictoryBar, VictoryChart, VictoryLabel, VictoryTheme } from 'victory-native';
import { DMCard } from '@components/DMCard';
import { colors } from '@constants/colors';
import { useAuth } from '@context/AuthContext';
import { useI18n } from '@context/I18nContext';
import { buildDashboardCacheKey, peekDashboardCache, readDashboardCache, writeDashboardCache } from '@services/dashboardCache';
import {
  ActivityHeatmapDaily,
  fetchAnalytics,
  DashboardAnalytics,
  fetchOrgDashboardAnalytics,
  fetchActivityHeatmap,
  fetchOutboundStats,
  fetchLiveSocialStats,
  LiveSocialStats,
  OutboundStats,
  subscribeLiveActivityHeatmap,
  subscribeOrgDashboardAnalytics,
  subscribeOutboundStats,
  subscribeAnalytics,
  resolveAnalyticsScopeId
} from '@services/analytics';
import { fetchAdPerformance, type AdPerformance } from '@services/metaAds';
import { isMainDottMediaAccount } from '@services/accountAccess';

type ChartMetric = 'views' | 'interactions' | 'outbound' | 'conversions';
type ReviewRangeKey = '7d' | '14d' | '30d' | '365d';
type HeatmapGrouping = 'day' | 'month' | 'year';
const LIVE_SOCIAL_ROLLING_DAYS = 30;
const LIVE_SOCIAL_ROLLING_HOURS = LIVE_SOCIAL_ROLLING_DAYS * 24;

const REVIEW_RANGE_OPTIONS: Array<{ key: ReviewRangeKey; label: string; shortLabel: string; days: number }> = [
  { key: '7d', label: 'Last 7 days', shortLabel: '7 days', days: 7 },
  { key: '14d', label: '2 weeks', shortLabel: '2 weeks', days: 14 },
  { key: '30d', label: '1 month', shortLabel: '1 month', days: 30 },
  { key: '365d', label: '1 year', shortLabel: '1 year', days: 365 },
];

const createEmptyAnalytics = (seed?: Partial<DashboardAnalytics>): DashboardAnalytics => ({
  leads: seed?.leads ?? 0,
  engagement: seed?.engagement ?? 0,
  conversions: seed?.conversions ?? 0,
  feedbackScore: seed?.feedbackScore ?? 0,
  jobBreakdown: seed?.jobBreakdown ?? {
    active: 0,
    queued: 0,
    failed: 0
  },
  recentJobs: seed?.recentJobs ?? [],
  history: seed?.history ?? []
});

const emptyOutboundStats: OutboundStats = {
  prospectsContacted: 0,
  responders: 0,
  replies: 0,
  positiveReplies: 0,
  conversions: 0,
  demoBookings: 0,
  conversionRate: 0
};

const emptyLiveSocialStats: LiveSocialStats = {
  generatedAt: new Date(0).toISOString(),
  lookbackHours: LIVE_SOCIAL_ROLLING_HOURS,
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
    facebook: { connected: false, views: 0, interactions: 0, engagementRate: 0, conversions: 0, postsAnalyzed: 0 },
    instagram: { connected: false, views: 0, interactions: 0, engagementRate: 0, conversions: 0, postsAnalyzed: 0 },
    threads: { connected: false, views: 0, interactions: 0, engagementRate: 0, conversions: 0, postsAnalyzed: 0 },
    linkedin: { connected: false, views: 0, interactions: 0, engagementRate: 0, conversions: 0, postsAnalyzed: 0 },
    x: { connected: false, views: 0, interactions: 0, engagementRate: 0, conversions: 0, postsAnalyzed: 0 },
    web: { connected: false, views: 0, interactions: 0, engagementRate: 0, conversions: 0, postsAnalyzed: 0 },
  },
};

const emptyAdPerformance: AdPerformance = {
  generatedAt: new Date(0).toISOString(),
  lookbackDays: 30,
  currency: 'USD',
  summary: {
    spend: 0,
    impressions: 0,
    reach: 0,
    clicks: 0,
    inlineLinkClicks: 0,
    messages: 0,
    leads: 0,
    active: 0,
    paused: 0,
    failed: 0,
    other: 0,
    ctr: 0,
  },
  rows: [],
};

const parseChartDate = (date: string) => {
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return new Date(`${date}T12:00:00`);
  }
  return new Date(date);
};

const toDateKey = (date: Date) => {
  const year = date.getFullYear();
  const month = `${date.getMonth() + 1}`.padStart(2, '0');
  const day = `${date.getDate()}`.padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const toKampalaDateKey = (date: Date) =>
  new Date(date.getTime() + 3 * 3_600_000).toISOString().slice(0, 10);

const buildDateWindow = (count: number) => {
  const days: string[] = [];
  const today = new Date();
  today.setHours(12, 0, 0, 0);

  for (let index = count - 1; index >= 0; index -= 1) {
    const current = new Date(today);
    current.setDate(today.getDate() - index);
    days.push(toDateKey(current));
  }

  return days;
};

const getHoursSinceMidnight = (kampala = false) => {
  const now = new Date();
  if (kampala) return Math.max(1, (now.getTime() - Date.parse(`${toKampalaDateKey(now)}T00:00:00+03:00`)) / 3_600_000);
  return Math.max(1, now.getHours() + now.getMinutes() / 60 + now.getSeconds() / 3600);
};

const formatDateLabel = (date: string) => {
  const parsed = parseChartDate(date);
  if (!Number.isNaN(parsed.getTime())) {
    return `${parsed.getMonth() + 1}/${parsed.getDate()}`;
  }
  return date.slice(5);
};

const formatDayOfWeek = (date: string, locale?: string) => {
  const parsed = parseChartDate(date);
  if (Number.isNaN(parsed.getTime())) return 'Day';
  return parsed.toLocaleDateString(locale ?? undefined, { weekday: 'short' });
};

const formatMonthLabel = (date: string, locale?: string) => {
  const parsed = parseChartDate(date);
  if (Number.isNaN(parsed.getTime())) return '';
  return parsed.toLocaleDateString(locale ?? undefined, { month: 'short' });
};

const getHeatmapGrouping = (days: number): HeatmapGrouping => {
  if (days >= 365) return 'year';
  if (days >= 30) return 'month';
  return 'day';
};

const buildChartScale = (values: number[]) => {
  const maxValue = values.reduce((max, value) => Math.max(max, value), 0);
  if (maxValue <= 0) {
    return { top: 100, ticks: [0, 100] };
  }

  const step = 100;
  const top = Math.max(step, Math.ceil(maxValue / step) * step);
  const ticks = Array.from({ length: Math.ceil(top / step) + 1 }, (_, index) => index * step);
  return { top, ticks };
};

const normalizeLower = (value: unknown) => String(value ?? '').toLowerCase();

const hasLiveDashboardSignal = (
  analytics: DashboardAnalytics,
  outboundStats: OutboundStats,
  liveSocialStats: LiveSocialStats,
  todayLiveSocialStats: LiveSocialStats,
  activityHeatmapRows: ActivityHeatmapDaily[],
  activityHeatmapRestRows: ActivityHeatmapDaily[],
) => {
  if ((analytics.history?.length ?? 0) > 0) return true;
  if (Number(analytics.leads ?? 0) > 0) return true;
  if (Number(analytics.engagement ?? 0) > 0) return true;
  if (Number(analytics.conversions ?? 0) > 0) return true;
  if (Number(outboundStats.prospectsContacted ?? 0) > 0) return true;
  if (Number(outboundStats.conversions ?? 0) > 0) return true;
  if (Number(liveSocialStats.summary.views ?? 0) > 0) return true;
  if (Number(liveSocialStats.summary.interactions ?? 0) > 0) return true;
  if (Number(liveSocialStats.web.redirectClicks ?? 0) > 0) return true;
  if (Number(todayLiveSocialStats.summary.views ?? 0) > 0) return true;
  if (Number(todayLiveSocialStats.summary.interactions ?? 0) > 0) return true;
  if (Number(todayLiveSocialStats.web.redirectClicks ?? 0) > 0) return true;
  if (activityHeatmapRows.some(row => Number(row.views ?? 0) > 0 || Number(row.interactions ?? 0) > 0)) return true;
  if (activityHeatmapRestRows.some(row => Number(row.views ?? 0) > 0 || Number(row.interactions ?? 0) > 0)) return true;
  return false;
};

export const DashboardScreen: React.FC = () => {
  const { state } = useAuth();
  const isCarMarketDashboard = state.user?.email?.toLowerCase() === 'carmarketplace999@gmail.com';
  const { t, locale } = useI18n();
  const { width: viewportWidth } = useWindowDimensions();
  const [dashboardWidth, setDashboardWidth] = useState(viewportWidth);
  const orgId = (state.user as any)?.orgId ?? state.crmData?.orgId;
  const isBwinbetAccount = useMemo(() => {
    const primary = normalizeLower(state.user?.email);
    const crmEmail = normalizeLower(state.crmData?.email);
    return primary.includes('bwinbet') || crmEmail.includes('bwinbet');
  }, [state.crmData?.email, state.user?.email]);
  const canUseOutboundPipeline = useMemo(() => isMainDottMediaAccount(state.user), [state.user]);
  const analyticsScopeId = useMemo(
    () => resolveAnalyticsScopeId(state.user?.uid, orgId),
    [state.user?.uid, orgId]
  );
  const dashboardCacheKey = useMemo(
    () => buildDashboardCacheKey(state.user?.uid, analyticsScopeId),
    [state.user?.uid, analyticsScopeId],
  );
  const initialDashboardSnapshot = useMemo(() => peekDashboardCache(dashboardCacheKey), [dashboardCacheKey]);
  const initialHasCachedSnapshot = Boolean(
    initialDashboardSnapshot &&
      hasLiveDashboardSignal(
        createEmptyAnalytics(initialDashboardSnapshot.analytics),
        initialDashboardSnapshot.outboundStats,
        initialDashboardSnapshot.liveSocialStats,
        initialDashboardSnapshot.todayLiveSocialStats,
        initialDashboardSnapshot.activityHeatmapRows,
        initialDashboardSnapshot.activityHeatmapRestRows,
      ),
  );
  const [analytics, setAnalytics] = useState<DashboardAnalytics>(() =>
    initialHasCachedSnapshot ? createEmptyAnalytics(initialDashboardSnapshot?.analytics) : createEmptyAnalytics(state.crmData?.analytics)
  );
  const [loading, setLoading] = useState(false);
  const [chartMetric, setChartMetric] = useState<ChartMetric>('views');
  const [outboundStats, setOutboundStats] = useState<OutboundStats>(() =>
    initialHasCachedSnapshot ? initialDashboardSnapshot?.outboundStats ?? emptyOutboundStats : emptyOutboundStats
  );
  const [liveSocialStats, setLiveSocialStats] = useState<LiveSocialStats>(() =>
    initialHasCachedSnapshot ? initialDashboardSnapshot?.liveSocialStats ?? emptyLiveSocialStats : emptyLiveSocialStats
  );
  const [todayLiveSocialStats, setTodayLiveSocialStats] = useState<LiveSocialStats>(() =>
    initialHasCachedSnapshot ? initialDashboardSnapshot?.todayLiveSocialStats ?? emptyLiveSocialStats : emptyLiveSocialStats
  );
  const [activityHeatmapRows, setActivityHeatmapRows] = useState<ActivityHeatmapDaily[]>(
    () => (initialHasCachedSnapshot ? initialDashboardSnapshot?.activityHeatmapRows ?? [] : [])
  );
  const [activityHeatmapRestRows, setActivityHeatmapRestRows] = useState<ActivityHeatmapDaily[]>(
    () => (initialHasCachedSnapshot ? initialDashboardSnapshot?.activityHeatmapRestRows ?? [] : [])
  );
  const [rollingPerformanceRows, setRollingPerformanceRows] = useState<ActivityHeatmapDaily[]>(
    () =>
      initialHasCachedSnapshot
        ? initialDashboardSnapshot?.rollingPerformanceRows ?? initialDashboardSnapshot?.activityHeatmapRestRows ?? []
        : []
  );
  const [adReport, setAdReport] = useState<{ userId: string; data: AdPerformance } | null>(null);
  const [adPerformanceRefreshError, setAdPerformanceRefreshError] = useState(false);
  const [dashboardAdAccountId, setDashboardAdAccountId] = useState<string | undefined>();
  const adPerformance = adReport && adReport.userId === state.user?.uid ? adReport.data : emptyAdPerformance;
  const [adPerformanceLoading, setAdPerformanceLoading] = useState(false);
  const [liveSocialLoading, setLiveSocialLoading] = useState(false);
  const [liveSocialRefreshError, setLiveSocialRefreshError] = useState(false);
  const [selectedRangeKey, setSelectedRangeKey] = useState<ReviewRangeKey>('7d');
  const [rangeMenuOpen, setRangeMenuOpen] = useState(false);
  const [cacheReady, setCacheReady] = useState(initialHasCachedSnapshot);
  const [hasCachedSnapshot, setHasCachedSnapshot] = useState(initialHasCachedSnapshot);
  const selectedRange = useMemo(
    () => REVIEW_RANGE_OPTIONS.find(option => option.key === selectedRangeKey) ?? REVIEW_RANGE_OPTIONS[0],
    [selectedRangeKey],
  );

  useEffect(() => {
    let active = true;
    const syncSnapshot = peekDashboardCache(dashboardCacheKey);
    if (syncSnapshot) {
      const cachedAnalytics = createEmptyAnalytics(syncSnapshot.analytics);
      if (
        hasLiveDashboardSignal(
          cachedAnalytics,
          syncSnapshot.outboundStats,
          syncSnapshot.liveSocialStats,
          syncSnapshot.todayLiveSocialStats,
          syncSnapshot.activityHeatmapRows,
          syncSnapshot.activityHeatmapRestRows,
        )
      ) {
        setAnalytics(cachedAnalytics);
        setOutboundStats(syncSnapshot.outboundStats);
        setLiveSocialStats(syncSnapshot.liveSocialStats);
        setTodayLiveSocialStats(syncSnapshot.todayLiveSocialStats);
        setActivityHeatmapRows(syncSnapshot.activityHeatmapRows);
        setActivityHeatmapRestRows(syncSnapshot.activityHeatmapRestRows);
        setRollingPerformanceRows(syncSnapshot.rollingPerformanceRows ?? syncSnapshot.activityHeatmapRestRows);
        setHasCachedSnapshot(true);
        setCacheReady(true);
      }
    } else {
      setAnalytics(createEmptyAnalytics(state.crmData?.analytics));
      setOutboundStats(emptyOutboundStats);
      setLiveSocialStats(emptyLiveSocialStats);
      setTodayLiveSocialStats(emptyLiveSocialStats);
      setActivityHeatmapRows([]);
      setActivityHeatmapRestRows([]);
      setRollingPerformanceRows([]);
      setAdReport(null);
      setCacheReady(false);
      setHasCachedSnapshot(false);
    }
    void readDashboardCache(dashboardCacheKey)
      .then(snapshot => {
        if (!active) return;
        if (snapshot) {
          const cachedAnalytics = createEmptyAnalytics(snapshot.analytics);
          const cachedOutboundStats = snapshot.outboundStats;
          const cachedLiveSocialStats = snapshot.liveSocialStats;
          const cachedTodayLiveSocialStats = snapshot.todayLiveSocialStats;
          const cachedHeatmapRows = snapshot.activityHeatmapRows;
          const cachedHeatmapRestRows = snapshot.activityHeatmapRestRows;
          const cachedRollingPerformanceRows = snapshot.rollingPerformanceRows ?? cachedHeatmapRestRows;
          if (
            hasLiveDashboardSignal(
              cachedAnalytics,
              cachedOutboundStats,
              cachedLiveSocialStats,
              cachedTodayLiveSocialStats,
              cachedHeatmapRows,
              cachedHeatmapRestRows,
            )
          ) {
            setAnalytics(cachedAnalytics);
            setOutboundStats(cachedOutboundStats);
            setLiveSocialStats(cachedLiveSocialStats);
            setTodayLiveSocialStats(cachedTodayLiveSocialStats);
            setActivityHeatmapRows(cachedHeatmapRows);
            setActivityHeatmapRestRows(cachedHeatmapRestRows);
            setRollingPerformanceRows(cachedRollingPerformanceRows);
            setHasCachedSnapshot(true);
          }
        }
      })
      .finally(() => {
        if (active) {
          setCacheReady(true);
        }
      });
    return () => {
      active = false;
    };
  }, [dashboardCacheKey]);

  useEffect(() => {
    if (!cacheReady || !state.user?.uid) return;
    void writeDashboardCache(dashboardCacheKey, {
      analytics,
      outboundStats,
      liveSocialStats,
      todayLiveSocialStats,
      activityHeatmapRows,
      activityHeatmapRestRows,
      rollingPerformanceRows,
    });
  }, [
    activityHeatmapRestRows,
    activityHeatmapRows,
    analytics,
    cacheReady,
    dashboardCacheKey,
    liveSocialStats,
    outboundStats,
    rollingPerformanceRows,
    state.user?.uid,
    todayLiveSocialStats,
  ]);

  useEffect(() => {
    let isMounted = true;
    let unsubscribe: (() => void) | null = null;
    const refreshRestAnalytics = async () => {
      if (!state.user?.uid) return false;
      try {
        const response = orgId
          ? await fetchOrgDashboardAnalytics(analyticsScopeId, state.user?.uid)
          : await fetchAnalytics(state.user.uid);
        if (response && isMounted) {
          setAnalytics(createEmptyAnalytics(response));
          return true;
        }
      } catch (error) {
        console.warn('Failed to refresh analytics', error);
      } finally {
        if (isMounted) setLoading(false);
      }
      return false;
    };

    const loadAnalytics = async () => {
      if (!state.user) return;
      if (!hasCachedSnapshot) {
        setLoading(true);
      }
      if (orgId) {
        unsubscribe =
          subscribeOrgDashboardAnalytics(
            analyticsScopeId,
            payload => {
              if (!isMounted) return;
              setAnalytics(createEmptyAnalytics(payload));
              setLoading(false);
            },
            error => {
              console.warn('Realtime org analytics failed', error);
              void refreshRestAnalytics();
            },
            state.user?.uid
          ) ?? null;

        await refreshRestAnalytics();
        return;
      }

      unsubscribe =
        subscribeAnalytics(
          state.user.uid,
          payload => {
            if (!isMounted) return;
            setAnalytics(createEmptyAnalytics(payload));
            setLoading(false);
          },
          error => {
            console.warn('Realtime analytics subscription failed', error);
            void refreshRestAnalytics();
          },
          analyticsScopeId
        ) ?? null;

      const loaded = await refreshRestAnalytics();
      if (!loaded && !unsubscribe && isMounted && state.crmData) {
        setAnalytics(createEmptyAnalytics(state.crmData.analytics));
      }
    };
    loadAnalytics();
    return () => {
      isMounted = false;
      if (unsubscribe) unsubscribe();
    };
  }, [analyticsScopeId, hasCachedSnapshot, orgId, state.user?.uid, state.crmData]);

  useEffect(() => {
    if (!state.user?.uid) {
      setOutboundStats(emptyOutboundStats);
      return;
    }
    let mounted = true;
    let outboundUnsub: (() => void) | null = null;
    const refreshRestOutbound = async () => {
      if (!canUseOutboundPipeline) {
        if (mounted) setOutboundStats(emptyOutboundStats);
        return;
      }
      const stats = await fetchOutboundStats(state.user?.uid, analyticsScopeId);
      if (stats && mounted) setOutboundStats(stats);
    };

    outboundUnsub = canUseOutboundPipeline
      ? subscribeOutboundStats(
          analyticsScopeId,
          stats => mounted && setOutboundStats(stats),
          error => {
            console.warn('Realtime outbound stats failed', error);
            void refreshRestOutbound();
          },
          state.user?.uid
        ) ?? null
      : null;

    void refreshRestOutbound();

    return () => {
      mounted = false;
      outboundUnsub?.();
    };
  }, [analyticsScopeId, canUseOutboundPipeline, state.user?.uid]);

  useEffect(() => {
    if (!state.user?.uid) {
      setActivityHeatmapRows([]);
      setActivityHeatmapRestRows([]);
      return;
    }
    let active = true;
    let timer: ReturnType<typeof setInterval> | null = null;
    const refreshRestActivityHeatmap = async () => {
      const rows = await fetchActivityHeatmap(state.user?.uid, analyticsScopeId, selectedRange.days);
      if (!active) return;
      setActivityHeatmapRestRows(rows);
    };
    const unsubscribe =
      subscribeLiveActivityHeatmap(
        analyticsScopeId,
        rows => {
          if (!active) return;
          setActivityHeatmapRows(rows);
          if (!rows.length) {
            void refreshRestActivityHeatmap();
          }
        },
        error => {
          console.warn('Realtime activity heatmap subscription failed', error);
          if (active) {
            setActivityHeatmapRows([]);
            void refreshRestActivityHeatmap();
          }
        },
        state.user?.uid,
        selectedRange.days,
      ) ?? null;
    void refreshRestActivityHeatmap();
    timer = setInterval(() => {
      void refreshRestActivityHeatmap();
    }, 120000);
    return () => {
      active = false;
      if (timer) clearInterval(timer);
      unsubscribe?.();
    };
  }, [analyticsScopeId, selectedRange.days, state.user?.uid]);

  useEffect(() => {
    if (!state.user?.uid) {
      setRollingPerformanceRows([]);
      return;
    }
    let active = true;
    let timer: ReturnType<typeof setInterval> | null = null;

    const refreshRollingPerformance = async () => {
      const rows = await fetchActivityHeatmap(state.user?.uid, analyticsScopeId, LIVE_SOCIAL_ROLLING_DAYS);
      if (!active) return;
      setRollingPerformanceRows(rows);
    };

    void refreshRollingPerformance();
    timer = setInterval(() => {
      void refreshRollingPerformance();
    }, 120000);

    return () => {
      active = false;
      if (timer) clearInterval(timer);
    };
  }, [analyticsScopeId, state.user?.uid]);

  useEffect(() => {
    let mounted = true;
    let timer: ReturnType<typeof setInterval> | null = null;

    const refreshLiveSocial = async () => {
      if (!state.user?.uid) return;
      if (!hasCachedSnapshot) {
        setLiveSocialLoading(true);
      }
      try {
        const [rollingStats, todayStats] = await Promise.all([
          fetchLiveSocialStats(state.user.uid, analyticsScopeId, LIVE_SOCIAL_ROLLING_HOURS),
          fetchLiveSocialStats(state.user.uid, analyticsScopeId, getHoursSinceMidnight(isCarMarketDashboard)),
        ]);
        if (mounted && rollingStats && rollingStats.dataStatus !== 'degraded') {
          setLiveSocialStats(rollingStats);
        }
        if (mounted) setLiveSocialRefreshError(!rollingStats || rollingStats.dataStatus === 'degraded');
        if (mounted && todayStats && todayStats.dataStatus !== 'degraded') {
          setTodayLiveSocialStats(todayStats);
        }
      } finally {
        if (mounted) setLiveSocialLoading(false);
      }
    };

    if (state.user?.uid) {
      void refreshLiveSocial();
      timer = setInterval(() => {
        void refreshLiveSocial();
      }, 120000);
    }

    return () => {
      mounted = false;
      if (timer) clearInterval(timer);
    };
  }, [analyticsScopeId, hasCachedSnapshot, isCarMarketDashboard, state.user?.uid]);

  useEffect(() => {
    const userId = state.user?.uid;
    setAdPerformanceRefreshError(false);
    if (!userId) {
      setAdReport(null);
      setAdPerformanceLoading(false);
      return;
    }
    let mounted = true;
    let timer: ReturnType<typeof setInterval> | null = null;

    const refreshAdPerformance = async () => {
      setAdPerformanceLoading(true);
      try {
        const response = await fetchAdPerformance(50, dashboardAdAccountId);
        if (mounted) {
          setAdReport({ userId, data: response.performance ?? emptyAdPerformance });
          setAdPerformanceRefreshError(false);
        }
      } catch (error) {
        if (mounted) setAdPerformanceRefreshError(true);
        console.warn('Failed to refresh ad performance', error);
      } finally {
        if (mounted) setAdPerformanceLoading(false);
      }
    };

    void refreshAdPerformance();
    timer = setInterval(() => {
      void refreshAdPerformance();
    }, 120000);

    return () => {
      mounted = false;
      if (timer) clearInterval(timer);
    };
  }, [dashboardAdAccountId, state.user?.uid]);

  const historySeries = useMemo(
    () => analytics.history ?? [],
    [analytics]
  );

  const formatCount = (value: number) => {
    const rounded = Number.isFinite(value) ? Math.round(value) : 0;
    return rounded.toLocaleString();
  };

  const formatAxisCount = (value: number) => {
    if (value >= 1000000) return `${(value / 1000000).toFixed(value % 1000000 === 0 ? 0 : 1)}M`;
    if (value >= 1000) return `${(value / 1000).toFixed(value % 1000 === 0 ? 0 : 1)}K`;
    return formatCount(value);
  };

  const todayDateKey = isCarMarketDashboard ? toKampalaDateKey(new Date()) : toDateKey(new Date());

  const rollingPerformanceSummary = useMemo(() => {
    const byDate = new Map<
      string,
      { date: string; views: number; interactions: number; outbound: number; conversions: number; redirectClicks: number }
    >();

    const mergeRow = (row?: Partial<ActivityHeatmapDaily> & { date?: string }) => {
      const date = `${row?.date ?? ''}`.trim();
      if (!date) return;
      const existing =
        byDate.get(date) ??
        { date, views: 0, interactions: 0, outbound: 0, conversions: 0, redirectClicks: 0 };
      existing.views = Math.max(existing.views, Number(row?.views ?? 0));
      existing.interactions = Math.max(existing.interactions, Number(row?.interactions ?? 0));
      existing.outbound = Math.max(existing.outbound, Number(row?.outbound ?? 0));
      existing.conversions = Math.max(existing.conversions, Number(row?.conversions ?? 0));
      existing.redirectClicks = Math.max(existing.redirectClicks, Number(row?.redirectClicks ?? 0));
      byDate.set(date, existing);
    };

    rollingPerformanceRows.forEach(mergeRow);
    mergeRow({
      date: todayDateKey,
      views: Number(todayLiveSocialStats.summary.views ?? 0),
      interactions: Number(todayLiveSocialStats.summary.interactions ?? 0),
      conversions: Number(todayLiveSocialStats.summary.conversions ?? 0),
      redirectClicks: Number(todayLiveSocialStats.web.redirectClicks ?? 0),
    });

    const rows = Array.from(byDate.values()).filter(
      row =>
        row.views > 0 ||
        row.interactions > 0 ||
        row.outbound > 0 ||
        row.conversions > 0 ||
        row.redirectClicks > 0,
    );

    const totals = rows.reduce(
      (acc, row) => {
        acc.views += Number(row.views ?? 0);
        acc.interactions += Number(row.interactions ?? 0);
        acc.outbound += Number(row.outbound ?? 0);
        acc.conversions += Number(row.conversions ?? 0);
        acc.redirectClicks += Number(row.redirectClicks ?? 0);
        return acc;
      },
      { views: 0, interactions: 0, outbound: 0, conversions: 0, redirectClicks: 0 },
    );

    const liveSummaryViews = Number(liveSocialStats.summary.views ?? 0);
    const liveSummaryInteractions = Number(liveSocialStats.summary.interactions ?? 0);
    const liveSummaryRedirectClicks = Number(liveSocialStats.web.redirectClicks ?? 0);
    const summaryViews = liveSummaryViews > 0 ? liveSummaryViews : totals.views;
    const summaryInteractions = liveSummaryInteractions > 0 ? liveSummaryInteractions : totals.interactions;
    const summaryRedirectClicks = liveSummaryRedirectClicks > 0 ? liveSummaryRedirectClicks : totals.redirectClicks;
    const summaryConversions =
      summaryRedirectClicks > 0
        ? summaryRedirectClicks
        : totals.conversions > 0
          ? totals.conversions
          : Number(liveSocialStats.summary.conversions ?? 0);

    return {
      availableDays: rows.length,
      views: summaryViews,
      interactions: summaryInteractions,
      outbound: totals.outbound,
      conversions: summaryConversions,
      redirectClicks: summaryRedirectClicks,
      engagementRate:
        summaryViews > 0 ? Number(((summaryInteractions / summaryViews) * 100).toFixed(2)) : 0,
    };
  }, [liveSocialStats.summary.conversions, liveSocialStats.summary.interactions, liveSocialStats.summary.views, liveSocialStats.web.redirectClicks, rollingPerformanceRows, todayDateKey, todayLiveSocialStats]);

  const liveSocialSubtitle = useMemo(() => {
    const connectedMetricsUnavailable = Object.values(liveSocialStats.platforms).some(
      platform => platform.connected && platform.metricStatus === 'unavailable',
    );
    if (liveSocialLoading && rollingPerformanceSummary.availableDays === 0) {
      return t('Pulling latest social metrics...');
    }
    if (liveSocialRefreshError) {
      return hasCachedSnapshot
        ? t('Live metrics could not refresh. Showing the most recent saved dashboard data.')
        : t('Live metrics could not be loaded. Please refresh to try again.');
    }
    if (connectedMetricsUnavailable) {
      return t('Some connected channels could not report metrics. Their values are shown as unavailable, not zero.');
    }
    if (rollingPerformanceSummary.availableDays > 0 && rollingPerformanceSummary.availableDays < LIVE_SOCIAL_ROLLING_DAYS) {
      return t('All available live data so far since the account started');
    }
    return t('Rolling live total across the last {{days}} days', { days: LIVE_SOCIAL_ROLLING_DAYS });
  }, [hasCachedSnapshot, liveSocialLoading, liveSocialRefreshError, liveSocialStats.platforms, rollingPerformanceSummary.availableDays, t]);

  const adSummary = adPerformance.summary;
  const dashboardAdAccounts = adPerformance.availableAccounts ?? [];
  const formatCurrency = (value: number, currency = adPerformance.currency || 'USD') =>
    `${currency} ${Number(value ?? 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const isCarMarketAds = adPerformance.accountName === 'Car Market Place' || isCarMarketDashboard;
  const adsReported = isCarMarketAds
    ? adPerformance.reportingStatus === 'reported'
    : adPerformance.reportingStatus === undefined || adPerformance.reportingStatus === 'reported';
  const adLinkCtr = adSummary.impressions > 0 ? 100 * adSummary.inlineLinkClicks / adSummary.impressions : 0;
  const adCount = (value: number, available = adsReported) => available ? formatCount(value) : '—';
  const adSpend = (value: number, available = adsReported) => available ? formatCurrency(value) : '—';
  const adStatusLabel = adPerformanceRefreshError && adsReported
    ? t('Last saved results · Refresh unavailable')
    : adPerformanceRefreshError || adPerformance.reportingStatus === 'unavailable'
      ? t('Meta ad metrics are temporarily unavailable')
      : adPerformance.reportingStatus === 'pending'
        ? t('Waiting for Meta to report delivery')
        : adsReported ? t('Last {{days}} days', { days: adPerformance.lookbackDays }) : t('Loading Meta ad data…');

  const logItems =
    analytics.recentJobs && analytics.recentJobs.length > 0
      ? analytics.recentJobs.map(job => {
          const label = job.scenarioId
            ? t('Scenario {{id}}', { id: job.scenarioId })
            : t('Job {{id}}', { id: job.jobId });
          return t('{{label}} marked {{status}}', { label, status: job.status });
        })
      : [t('No recent activity yet')];

  const dailyReviewStats = useMemo(() => {
    const snapshotTime = Date.parse(todayLiveSocialStats.generatedAt);
    const social = isCarMarketDashboard && (!Number.isFinite(snapshotTime) ||
      toKampalaDateKey(new Date(snapshotTime)) !== todayDateKey) ? emptyLiveSocialStats : todayLiveSocialStats;
    const summary = {
      views: Number(social.summary.views ?? 0),
      interactions: Number(social.summary.interactions ?? 0),
      outbound: 0,
      conversions: Number(social.summary.conversions ?? 0),
      redirectClicks: Number(social.web.redirectClicks ?? 0),
    };

    const applyHeatmapRow = (row?: Partial<ActivityHeatmapDaily>) => {
      if (!row) return;
      summary.outbound = Math.max(summary.outbound, Number(row.outbound ?? 0));
      summary.conversions = Math.max(summary.conversions, Number(row.conversions ?? 0));
      summary.redirectClicks = Math.max(summary.redirectClicks, Number(row.redirectClicks ?? 0));
    };

    applyHeatmapRow(activityHeatmapRows.find(row => row.date === todayDateKey));
    applyHeatmapRow(activityHeatmapRestRows.find(row => row.date === todayDateKey));

    const todayHistory = historySeries.find(row => row.date === todayDateKey);
    if (todayHistory) {
      summary.outbound = Math.max(summary.outbound, Number(todayHistory.conversions ?? 0));
      summary.conversions = Math.max(summary.conversions, Number(todayHistory.conversions ?? 0));
    }

    return summary;
  }, [activityHeatmapRestRows, activityHeatmapRows, historySeries, isCarMarketDashboard, todayDateKey, todayLiveSocialStats]);

  const paidOverview = isCarMarketAds && adPerformance.overview?.until === todayDateKey ? adPerformance.overview : undefined;
  const overview = {
    views: rollingPerformanceSummary.views + (paidOverview?.views ?? 0),
    interactions: rollingPerformanceSummary.interactions + (paidOverview?.interactions ?? 0),
    conversions: (isBwinbetAccount ? rollingPerformanceSummary.redirectClicks : rollingPerformanceSummary.conversions) +
      (paidOverview?.conversions ?? 0),
    outbound: outboundStats.prospectsContacted,
  };
  const heroStats = [
    { label: t('Interactions'), value: formatCount(overview.interactions) },
    { label: t('Outbound'), value: formatCount(overview.outbound) },
    { label: t('Views'), value: formatCount(overview.views) },
    { label: isBwinbetAccount ? t('Bet button clicks') : t('Conversions'), value: formatCount(overview.conversions) },
  ];

  const handleDrilldown = (metric: ChartMetric) => {
    const dailyConversionValue = isBwinbetAccount ? dailyReviewStats.redirectClicks : dailyReviewStats.conversions;
    const metricMap: Record<ChartMetric, string> = {
      views: t('Today so far, visibility is {{value}} views across connected channels.', {
        value: formatCount(dailyReviewStats.views),
      }),
      interactions: t('Today so far, interaction volume is {{value}}. Keep content cadence consistent to sustain engagement.', {
        value: formatCount(dailyReviewStats.interactions),
      }),
      outbound: t('Today so far, outbound activity is {{value}}. Keep reply handling fast for best conversion.', {
        value: formatCount(dailyReviewStats.outbound),
      }),
      conversions: isBwinbetAccount
        ? t('Today so far, bet button clicks are at {{value}}. Keep pairing stronger CTAs with current match moments.', {
            value: formatCount(dailyConversionValue),
          })
        : t(
            'Today so far, conversions are at {{value}}. Tighten your follow-up cadence or revise offers for better results.',
            { value: formatCount(dailyConversionValue) }
          )
    };
    Alert.alert(t('Metric details'), metricMap[metric]);
  };

  const metricButtons = useMemo(
    () =>
      [
        {
          key: 'views' as const,
          label: t('Views'),
          value: formatCount(dailyReviewStats.views),
          hint: t('Today across connected channels'),
        },
        {
          key: 'interactions' as const,
          label: t('Interactions'),
          value: formatCount(dailyReviewStats.interactions),
          hint: t('Today across connected channels'),
        },
        {
          key: 'outbound' as const,
          label: t('Outbound'),
          value: formatCount(dailyReviewStats.outbound),
          hint: t('Today so far'),
        },
        {
          key: 'conversions' as const,
          label: isBwinbetAccount ? t('Bet button clicks') : t('Conversions'),
          value: formatCount(isBwinbetAccount ? dailyReviewStats.redirectClicks : dailyReviewStats.conversions),
          hint: t('Today so far'),
        },
      ],
    [dailyReviewStats, isBwinbetAccount, t]
  );

  const outboundMetrics = useMemo(
    () => [
      {
        label: t('Prospects contacted'),
        value: outboundStats.prospectsContacted.toString()
      },
      {
        label: t('People responding'),
        value: outboundStats.responders.toString(),
        hint: t('unique responders')
      },
      {
        label: t('Replies'),
        value: outboundStats.replies.toString(),
        hint: t('{{count}} positive', { count: outboundStats.positiveReplies })
      },
      {
        label: t('Conversions'),
        value: outboundStats.conversions.toString()
      },
      {
        label: t('Demo bookings'),
        value: outboundStats.demoBookings.toString()
      },
      {
        label: t('Conversion rate'),
        value: `${Math.round(outboundStats.conversionRate * 100)}%`,
        hint: t('of contacted prospects')
      }
    ],
    [outboundStats, t]
  );

  const livePlatformRows = useMemo(
    () =>
      [
        { key: 'facebook', label: 'Facebook', ...liveSocialStats.platforms.facebook },
        { key: 'instagram', label: 'Instagram', ...liveSocialStats.platforms.instagram },
        { key: 'threads', label: 'Threads', ...liveSocialStats.platforms.threads },
        { key: 'linkedin', label: 'LinkedIn', ...liveSocialStats.platforms.linkedin },
        { key: 'x', label: 'X', ...liveSocialStats.platforms.x },
        { key: 'web', label: 'Web', ...liveSocialStats.platforms.web },
      ].filter(
        row =>
          row.connected ||
          row.postsAnalyzed > 0 ||
          row.views > 0 ||
          row.interactions > 0 ||
          row.conversions > 0,
      ),
    [liveSocialStats],
  );

  const channelPerformanceRows = useMemo(
    () =>
      livePlatformRows.map(row => ({
        key: row.key,
        label: row.label,
        interactions: row.interactions,
        engagementRate: row.engagementRate,
        conversions: row.conversions ?? 0,
      })),
    [livePlatformRows],
  );

  const liveUpdatedLabel = useMemo(() => {
    const parsed = new Date(liveSocialStats.generatedAt);
    if (Number.isNaN(parsed.getTime())) return t('Live data');
    return `${t('Updated')}: ${parsed.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  }, [liveSocialStats.generatedAt, t]);

  const heatmapGrouping = useMemo<HeatmapGrouping>(
    () => getHeatmapGrouping(selectedRange.days),
    [selectedRange.days],
  );

  const heatmapSeries = useMemo(
    () => {
      const liveByDate = new Map(
        activityHeatmapRows.map(day => [
          day.date,
          {
            views: Number(day.views ?? 0),
            interactions: Number(day.interactions ?? 0),
            outbound: Number(day.outbound ?? 0),
            conversions: Number(day.conversions ?? 0),
          },
        ]),
      );

      const restByDate = new Map(
        activityHeatmapRestRows.map(day => [
          day.date,
          {
            views: Number(day.views ?? 0),
            interactions: Number(day.interactions ?? 0),
            outbound: Number(day.outbound ?? 0),
            conversions: Number(day.conversions ?? 0),
          },
        ]),
      );

      const historyByDate = new Map(
        historySeries.map(day => [
          day.date,
          {
            views: Number(day.leads ?? 0),
            interactions: Number(day.engagement ?? 0),
            outbound: Number(day.conversions ?? 0),
            conversions: Number(day.conversions ?? 0),
          },
        ]),
      );

      const dailySeries = buildDateWindow(selectedRange.days).map((date, index, arr) => {
        const live = liveByDate.get(date);
        const rest = restByDate.get(date);
        const fallback = historyByDate.get(date);
        const isToday = index === arr.length - 1;
        const todayLive = isToday
          ? {
              views: Number(todayLiveSocialStats.summary.views ?? 0),
              interactions: Number(todayLiveSocialStats.summary.interactions ?? 0),
              conversions: Number(todayLiveSocialStats.summary.conversions ?? 0),
            }
          : null;
        // REST heatmap rows contain the corrected, persisted daily social
        // snapshots. Prefer them for completed days instead of taking a max
        // with stale realtime/cache rows that may contain rolling totals.
        const completedDayViews = rest
          ? Number(rest.views ?? 0)
          : Math.max(Number(live?.views ?? 0), Number(fallback?.views ?? 0));
        const completedDayInteractions = rest
          ? Number(rest.interactions ?? 0)
          : Math.max(Number(live?.interactions ?? 0), Number(fallback?.interactions ?? 0));
        const merged = {
          views: isToday
            ? Math.max(completedDayViews, Number(todayLive?.views ?? 0))
            : completedDayViews,
          interactions: isToday
            ? Math.max(completedDayInteractions, Number(todayLive?.interactions ?? 0))
            : completedDayInteractions,
          outbound: Math.max(
            Number(live?.outbound ?? 0),
            Number(rest?.outbound ?? 0),
            Number(fallback?.outbound ?? 0),
          ),
          conversions: Math.max(
            Number(live?.conversions ?? 0),
            Number(rest?.conversions ?? 0),
            Number(fallback?.conversions ?? 0),
            Number(todayLive?.conversions ?? 0),
          ),
        };

        return {
          date,
          label: isToday ? t('Today') : formatDayOfWeek(date, locale),
          isToday,
          bucketKey: date,
          value:
            chartMetric === 'views'
              ? merged.views
              : chartMetric === 'interactions'
                ? merged.interactions
                : chartMetric === 'outbound'
                  ? merged.outbound
                  : merged.conversions,
        };
      });

      if (heatmapGrouping === 'day') {
        return dailySeries;
      }

      const grouped = new Map<
        string,
        {
          date: string;
          label: string;
          isToday: boolean;
          bucketKey: string;
          value: number;
        }
      >();

      dailySeries.forEach(item => {
        const parsed = parseChartDate(item.date);
        if (Number.isNaN(parsed.getTime())) return;
        const bucketKey =
          heatmapGrouping === 'year'
            ? `${parsed.getFullYear()}`
            : `${parsed.getFullYear()}-${`${parsed.getMonth() + 1}`.padStart(2, '0')}`;
        const label =
          heatmapGrouping === 'year'
            ? `${parsed.getFullYear()}`
            : parsed.toLocaleDateString(locale ?? undefined, { month: 'short', year: 'numeric' });
        const existing = grouped.get(bucketKey);
        if (existing) {
          existing.value += item.value;
          existing.isToday = existing.isToday || item.isToday;
          existing.date = item.date;
          return;
        }
        grouped.set(bucketKey, {
          date: item.date,
          label,
          isToday: item.isToday,
          bucketKey,
          value: item.value,
        });
      });

      return Array.from(grouped.values()).sort((a, b) => `${a.date}`.localeCompare(`${b.date}`));
    },
    [
      activityHeatmapRestRows,
      activityHeatmapRows,
      chartMetric,
      heatmapGrouping,
      historySeries,
      locale,
      selectedRange.days,
      t,
      todayLiveSocialStats,
    ]
  );

  const heatmapChartData = useMemo(
    () => heatmapSeries.map((item, index) => ({ ...item, index })),
    [heatmapSeries],
  );

  const heatmapTickValues = useMemo(() => {
    if (heatmapGrouping !== 'day') {
      return heatmapChartData.map(item => item.index);
    }
    return heatmapChartData.map(item => item.index);
  }, [heatmapChartData, heatmapGrouping]);

  const chartWidth = useMemo(() => {
    const base = Math.max(dashboardWidth - 80, 320);
    if (heatmapGrouping === 'day') {
      if (selectedRange.days <= 7) return base;
      return Math.max(base, heatmapChartData.length * 54);
    }
    if (heatmapGrouping === 'month') {
      return Math.max(base, heatmapChartData.length * 140);
    }
    return Math.max(base, heatmapChartData.length * 180);
  }, [dashboardWidth, heatmapChartData.length, heatmapGrouping, selectedRange.days]);

  const barWidth =
    heatmapGrouping === 'year' ? 56 : heatmapGrouping === 'month' ? 44 : selectedRange.days <= 7 ? 30 : 24;
  const showHeatmapValueLabels = heatmapGrouping !== 'day' || selectedRange.days <= 14;

  const heatmapScale = useMemo(
    () => buildChartScale(heatmapSeries.map(item => item.value)),
    [heatmapSeries]
  );

  const formatHeatmapTick = (index: number) => {
    const item = heatmapChartData[index];
    if (!item) return '';
    if (heatmapGrouping === 'year') return item.label;
    if (heatmapGrouping === 'month') return item.label;
    if (item.isToday) return t('Today');
    return formatDayOfWeek(item.date, locale);
  };

  const heatmapSubtitle = useMemo(() => {
    const metricLabel = t(chartMetric.charAt(0).toUpperCase() + chartMetric.slice(1));
    if (heatmapGrouping === 'year') {
      return t('Live {{metric}} grouped by year', { metric: metricLabel });
    }
    if (heatmapGrouping === 'month') {
      return t('Live {{metric}} grouped by month', { metric: metricLabel });
    }
    return t('Last {{count}} days of {{metric}}', {
      count: Math.min(heatmapSeries.length, selectedRange.days),
      metric: metricLabel,
    });
  }, [chartMetric, heatmapGrouping, heatmapSeries.length, selectedRange.days, t]);

  return (
    <>
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      onLayout={event => {
        const nextWidth = Math.round(event.nativeEvent.layout.width);
        if (nextWidth > 0 && nextWidth !== dashboardWidth) setDashboardWidth(nextWidth);
      }}
    >
      {loading || liveSocialLoading || adPerformanceLoading ? (
        <View style={styles.loadingBanner}>
          <ActivityIndicator size="small" color={colors.accent} />
          <Text style={styles.loadingBannerText}>{t('Loading live dashboard data...')}</Text>
        </View>
      ) : null}
      <LinearGradient colors={[colors.accent, colors.accentSecondary]} style={styles.hero}>
        <Text style={styles.heroEyebrow}>{t('Live cockpit')}</Text>
        <Text style={styles.heroTitle}>{t('Analytics overview')}</Text>
        <Text style={styles.heroSubtitle}>
          {isCarMarketAds ? t('Last 30 days across organic social and ads') : t('Realtime CRM signals across your connected channels.')}
        </Text>
        <View style={styles.heroStatRow}>
          {heroStats.map(stat => (
            <View key={stat.label} style={styles.heroStat}>
              <Text style={styles.heroStatLabel}>{stat.label}</Text>
              <Text style={styles.heroStatValue}>{stat.value}</Text>
            </View>
          ))}
        </View>
      </LinearGradient>
      {canUseOutboundPipeline ? (
        <DMCard title={t('Outbound Pipeline')} subtitle={t('Prospecting + booking overview')}>
          <View style={styles.outboundGrid}>
            {outboundMetrics.map((metric, index) => (
              <View
                key={metric.label}
                style={[styles.outboundMetric, (index + 1) % 2 === 0 && styles.outboundMetricLast]}
              >
                <Text style={styles.outboundLabel}>{metric.label}</Text>
                <Text style={styles.outboundValue}>{metric.value}</Text>
                {metric.hint ? <Text style={styles.outboundHint}>{metric.hint}</Text> : null}
              </View>
            ))}
          </View>
        </DMCard>
      ) : null}
      <DMCard
        title={t('Live Social Performance')}
        subtitle={liveSocialSubtitle}
      >
        <View style={styles.liveSummaryRow}>
          <View style={styles.liveSummaryItem}>
            <Text style={styles.liveSummaryLabel}>{t('Views')}</Text>
            <Text style={styles.liveSummaryValue}>{formatCount(rollingPerformanceSummary.views)}</Text>
          </View>
          <View style={[styles.liveSummaryItem, styles.liveSummaryItemLast]}>
            <Text style={styles.liveSummaryLabel}>{t('Interactions')}</Text>
            <Text style={styles.liveSummaryValue}>{formatCount(rollingPerformanceSummary.interactions)}</Text>
          </View>
        </View>
        <View style={styles.liveSummaryRow}>
          <View style={styles.liveSummaryItem}>
            <Text style={styles.liveSummaryLabel}>{t('Engagement')}</Text>
            <Text style={styles.liveSummaryValue}>{rollingPerformanceSummary.engagementRate.toFixed(2)}%</Text>
          </View>
          <View style={[styles.liveSummaryItem, styles.liveSummaryItemLast]}>
            <Text style={styles.liveSummaryLabel}>{t('Conversions')}</Text>
            <Text style={styles.liveSummaryValue}>{formatCount(rollingPerformanceSummary.conversions)}</Text>
          </View>
        </View>
        <Text style={styles.liveSnapshotHint}>
          {liveSocialRefreshError && hasCachedSnapshot
            ? t('Channel rows below reflect the last saved snapshot.')
            : t('Channel rows below reflect the latest connected-channel snapshot.')}
        </Text>
        {isBwinbetAccount ? (
          <View style={styles.liveSummaryRow}>
            <View style={styles.liveSummaryItem}>
              <Text style={styles.liveSummaryLabel}>{t('Web visitors')}</Text>
              <Text style={styles.liveSummaryValue}>{formatCount(liveSocialStats.web.visitors)}</Text>
            </View>
            <View style={[styles.liveSummaryItem, styles.liveSummaryItemLast]}>
              <Text style={styles.liveSummaryLabel}>{t('Bet button clicks')}</Text>
              <Text style={styles.liveSummaryValue}>{formatCount(liveSocialStats.web.redirectClicks)}</Text>
            </View>
          </View>
        ) : null}
        {livePlatformRows.length ? (
          <View style={styles.livePlatformList}>
            {livePlatformRows.map(row => (
              <View key={row.key} style={styles.livePlatformRow}>
                <View style={styles.livePlatformHeader}>
                  <Text style={styles.livePlatformName}>{row.label}</Text>
                  <Text style={styles.livePlatformPosts}>
                    {row.key === 'web'
                      ? t('{{count}} visits', { count: row.views })
                      : row.key === 'threads'
                        ? t('Account stats')
                      : t('{{count}} posts', { count: row.postsAnalyzed })}
                  </Text>
                </View>
                <Text style={styles.livePlatformMetrics}>
                  {row.key === 'linkedin' ? t('Impressions') : t('Views')}: {row.metricStatus === 'reported' ? formatCount(row.views) : '—'} | {t('Interactions')}: {row.metricStatus === 'reported' ? formatCount(row.interactions) : '—'} | {t('Engagement')}:{' '}
                  {row.engagementRate.toFixed(2)}% | {t('Conversions')}: {formatCount(row.conversions)}
                  {row.key === 'threads' && Number(row.followers ?? 0) > 0
                    ? ` | ${t('Followers')}: ${formatCount(Number(row.followers ?? 0))}`
                    : ''}
                </Text>
              </View>
            ))}
          </View>
        ) : (
          <Text style={styles.emptyState}>{t('No connected social channels with live metrics yet.')}</Text>
        )}
        {isBwinbetAccount ? (
          <View style={styles.channelMatrix}>
            <Text style={styles.channelMatrixTitle}>{t('Channel Performance (Interactions, Engagement, Conversions)')}</Text>
            {channelPerformanceRows.map(row => (
              <View key={`matrix-${row.key}`} style={styles.channelMatrixRow}>
                <Text style={styles.channelMatrixName}>{row.label}</Text>
                <Text style={styles.channelMatrixValue}>
                  {t('Interactions')}: {formatCount(row.interactions)} | {t('Engagement')}: {row.engagementRate.toFixed(2)}% | {t('Conversions')}:{' '}
                  {formatCount(row.conversions)}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
        <Text style={styles.liveUpdatedAt}>{liveUpdatedLabel}</Text>
      </DMCard>
      <DMCard
        title={t('Ads Performance')}
        subtitle={
          adPerformanceLoading
            ? t('Refreshing live Meta ads data...')
            : isCarMarketAds ? `${t('Car Market Place')} · ${adStatusLabel}`
              : t('Live Meta ads performance for this account')
        }
      >
        {dashboardAdAccounts.length > 1 ? (
          <View style={styles.adAccountPicker}>
            <Text style={styles.liveSnapshotHint}>{t('Choose the ad account to report:')}</Text>
            <View style={styles.adAccountOptions}>
              {dashboardAdAccounts.map(account => {
                const selected = adPerformance.accountId === account.id;
                return (
                  <TouchableOpacity
                    key={account.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    style={[styles.adAccountOption, selected && styles.adAccountOptionSelected]}
                    onPress={() => setDashboardAdAccountId(account.id)}
                  >
                    <Text style={[styles.adAccountOptionText, selected && styles.adAccountOptionTextSelected]}>
                      {account.name || account.id}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>
        ) : null}
        <View style={styles.liveSummaryRow}>
          <View style={styles.liveSummaryItem}>
            <Text style={styles.liveSummaryLabel}>{t('Spend')}</Text>
            <Text style={styles.liveSummaryValue}>{adSpend(adSummary.spend)}</Text>
          </View>
          <View style={[styles.liveSummaryItem, styles.liveSummaryItemLast]}>
            <Text style={styles.liveSummaryLabel}>{t('Reach')}</Text>
            <Text style={styles.liveSummaryValue}>{adCount(adSummary.reach)}</Text>
          </View>
        </View>
        <View style={styles.liveSummaryRow}>
          <View style={styles.liveSummaryItem}>
            <Text style={styles.liveSummaryLabel}>{t('Impressions')}</Text>
            <Text style={styles.liveSummaryValue}>{adCount(adSummary.impressions)}</Text>
          </View>
          <View style={[styles.liveSummaryItem, styles.liveSummaryItemLast]}>
            <Text style={styles.liveSummaryLabel}>{t('Messages')}</Text>
            <Text style={styles.liveSummaryValue}>{adCount(adSummary.messages)}</Text>
          </View>
        </View>
        <View style={styles.liveSummaryRow}>
          <View style={styles.liveSummaryItem}>
            <Text style={styles.liveSummaryLabel}>{isCarMarketAds ? t('Ad link clicks') : t('Clicks')}</Text>
            <Text style={styles.liveSummaryValue}>{adCount(isCarMarketAds ? adSummary.inlineLinkClicks : adSummary.clicks || adSummary.inlineLinkClicks)}</Text>
          </View>
          <View style={[styles.liveSummaryItem, styles.liveSummaryItemLast]}>
            <Text style={styles.liveSummaryLabel}>{isCarMarketAds ? t('Link CTR') : t('CTR')}</Text>
            <Text style={styles.liveSummaryValue}>{adsReported
              ? `${(isCarMarketAds ? adLinkCtr : Number(adSummary.ctr ?? 0)).toFixed(2)}%` : '—'}</Text>
          </View>
        </View>
        <View style={styles.adStatusRow}>
          <Text style={styles.adStatusText}>
            {isCarMarketAds && adPerformance.adStatusesAvailable !== true
              ? t('Some Meta ad statuses are unavailable')
              : `${t('Active')}: ${formatCount(adSummary.active)} | ${t('Paused')}: ${formatCount(adSummary.paused)} | ${t('Failed')}: ${formatCount(adSummary.failed)}${isCarMarketAds
                ? ` | ${t('Pending')}: ${formatCount(adSummary.other)}` : ''}`}
          </Text>
        </View>
        {adPerformance.rows.length ? (
          <View style={styles.livePlatformList}>
            {adPerformance.rows.slice(0, 4).map(row => (
              <View key={row.id || row.adId || row.sourcePostId || `${row.platform}-${row.createdAt}`} style={styles.livePlatformRow}>
                <View style={styles.livePlatformHeader}>
                  <Text style={styles.livePlatformName}>{row.platform === 'facebook' ? t('Facebook')
                    : row.platform === 'instagram' ? t('Instagram') : row.platform || t('Meta ad')}</Text>
                  <Text style={styles.livePlatformPosts}>{t((row.effectiveStatus || row.status || 'Live').replace(/_/g, ' '))}</Text>
                </View>
                <Text style={styles.livePlatformMetrics}>
                  {t('Reach')}: {adCount(row.reach, row.reportingStatus ? row.reportingStatus === 'reported' : true)} |{' '}
                  {isCarMarketAds
                    ? `${t('Ad link clicks')}: ${adCount(row.inlineLinkClicks, row.reportingStatus === 'reported')}`
                    : `${t('Messages')}: ${formatCount(row.messages)}`} | {t('Spend')}:{' '}
                  {adSpend(row.spend, row.reportingStatus ? row.reportingStatus === 'reported' : true)}
                </Text>
              </View>
            ))}
          </View>
        ) : (
          <Text style={styles.emptyState}>{t('No ad performance rows returned yet.')}</Text>
        )}
      </DMCard>
      <DMCard title={t('Daily Reviews')} subtitle={loading ? t('Refreshing data...') : t('Live statistics for today so far')}>
        <View style={styles.kpiRow}>
          <View style={styles.kpiItem}>
            <Text style={styles.kpiLabel}>{t('Views')}</Text>
            <Text style={styles.kpiValue}>{formatCount(dailyReviewStats.views)}</Text>
          </View>
          <View style={styles.kpiItem}>
            <Text style={styles.kpiLabel}>{t('Interactions')}</Text>
            <Text style={styles.kpiValue}>{formatCount(dailyReviewStats.interactions)}</Text>
          </View>
        </View>
        <View style={styles.kpiRow}>
          <View style={styles.kpiItem}>
            <Text style={styles.kpiLabel}>{t('Outbound')}</Text>
            <Text style={styles.kpiValue}>{formatCount(dailyReviewStats.outbound)}</Text>
          </View>
          <View style={styles.kpiItem}>
            <Text style={styles.kpiLabel}>{isBwinbetAccount ? t('Bet button clicks') : t('Conversions')}</Text>
            <Text style={styles.kpiValue}>
              {isBwinbetAccount
                ? formatCount(dailyReviewStats.redirectClicks)
                : formatCount(dailyReviewStats.conversions)}
            </Text>
          </View>
        </View>
        <View style={styles.metricSummaryRow}>
          {metricButtons.map(button => (
            <TouchableOpacity
              key={button.key}
              style={styles.metricSummaryChip}
              onPress={() => handleDrilldown(button.key)}
            >
              <Text style={styles.metricsubtitle}>{button.label}</Text>
              <Text style={styles.metricSummaryValue}>{button.value}</Text>
              <Text style={styles.metricSummaryHint}>{button.hint ?? t('Tap for insights')}</Text>
            </TouchableOpacity>
          ))}
        </View>
      </DMCard>
      <DMCard
        title={t('Activity Heatmap')}
        headerRight={
          <TouchableOpacity style={styles.rangeButton} onPress={() => setRangeMenuOpen(true)}>
            <Text style={styles.rangeButtonText}>{t(selectedRange.shortLabel)}</Text>
            <Ionicons name="chevron-down" size={16} color={colors.text} />
          </TouchableOpacity>
        }
        subtitle={heatmapSubtitle}
      >
        <View style={styles.chartMetricRow}>
          {(['views', 'interactions', 'outbound', 'conversions'] as const).map(metric => (
            <TouchableOpacity
              key={metric}
              style={[
                styles.metricChip,
                chartMetric === metric && styles.metricChipActive
              ]}
              onPress={() => setChartMetric(metric)}
            >
              <Text
                style={[
                  styles.metricChipText,
                  chartMetric === metric && styles.metricChipTextActive
                ]}
              >
                {t(metric.charAt(0).toUpperCase() + metric.slice(1))}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chartScroller}>
          <View style={[styles.chartFrame, { width: chartWidth }]}>
            <VictoryChart
              width={chartWidth}
              animate={{ duration: 500 }}
              theme={VictoryTheme.material}
              height={300}
              domain={{ y: [0, heatmapScale.top * 1.12] }}
              domainPadding={{ x: heatmapGrouping === 'day' ? 18 : 28, y: 18 }}
              padding={{ top: 42, bottom: 52, left: 54, right: 22 }}
            >
              <VictoryAxis
                tickValues={heatmapTickValues}
                tickFormat={tick => formatHeatmapTick(Number(tick))}
                style={{
                  axis: { stroke: colors.border },
                  tickLabels: { fill: colors.subtext, fontSize: selectedRange.days > 30 ? 10 : 11, padding: 10 },
                  grid: { stroke: 'transparent' }
                }}
              />
              <VictoryAxis
                dependentAxis
                tickValues={heatmapScale.ticks}
                tickFormat={tick => formatAxisCount(Number(tick))}
                style={{
                  axis: { stroke: colors.border },
                  tickLabels: { fill: colors.subtext, fontSize: 11, padding: 6 },
                  grid: { stroke: 'rgba(155, 169, 202, 0.16)', strokeDasharray: '4,6' }
                }}
              />
              <VictoryBar
                cornerRadius={{ top: 10, bottom: 4 }}
                style={{
                  data: {
                    fill: ({ datum }) =>
                      datum.isToday ? colors.accentSecondary : colors.accent,
                  },
                  labels: {
                    fill: colors.text,
                    fontSize: selectedRange.days > 30 ? 8 : 10,
                    fontWeight: '700',
                  },
                }}
                data={heatmapChartData}
                x="index"
                y="value"
                labels={({ datum }) =>
                  datum.value > 0 && (showHeatmapValueLabels || datum.isToday) ? formatCount(datum.value) : ''
                }
                labelComponent={<VictoryLabel dy={-10} />}
                barWidth={barWidth}
              />
            </VictoryChart>
          </View>
        </ScrollView>
      </DMCard>
      <DMCard title={t('Automation Log')} subtitle={t('Recent events across your CRM scenarios')}>
        {logItems.map(item => (
          <Text key={item} style={styles.logItem}>
            {item}
          </Text>
        ))}
      </DMCard>
    </ScrollView>
    <Modal visible={rangeMenuOpen} transparent animationType="fade">
      <Pressable style={styles.modalBackdrop} onPress={() => setRangeMenuOpen(false)}>
        <Pressable style={styles.modalCard} onPress={() => undefined}>
          <View style={styles.modalHeader}>
            <Text style={styles.modalTitle}>{t('Activity range')}</Text>
            <TouchableOpacity onPress={() => setRangeMenuOpen(false)} style={styles.modalClose}>
              <Ionicons name="close" size={18} color={colors.text} />
            </TouchableOpacity>
          </View>
          {REVIEW_RANGE_OPTIONS.map(option => {
            const active = option.key === selectedRangeKey;
            return (
              <TouchableOpacity
                key={option.key}
                style={[styles.modalOption, active && styles.modalOptionActive]}
                onPress={() => {
                  setSelectedRangeKey(option.key);
                  setRangeMenuOpen(false);
                }}
              >
                <Text style={[styles.modalOptionText, active && styles.modalOptionTextActive]}>
                  {t(option.label)}
                </Text>
                {active ? <Ionicons name="checkmark" size={18} color={colors.accent} /> : null}
              </TouchableOpacity>
            );
          })}
        </Pressable>
      </Pressable>
    </Modal>
    </>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background
  },
  loadingBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    paddingVertical: 10,
    marginBottom: 10,
  },
  loadingBannerText: {
    color: colors.subtext,
    fontSize: 13,
    fontWeight: '600',
  },
  content: {
    padding: 20,
    paddingBottom: 40
  },
  hero: {
    borderRadius: 32,
    padding: 24,
    marginBottom: 20
  },
  heroEyebrow: {
    color: colors.text,
    textTransform: 'uppercase',
    letterSpacing: 1.6,
    fontSize: 12
  },
  heroTitle: {
    color: colors.text,
    fontSize: 28,
    fontWeight: '800',
    marginTop: 6,
    marginBottom: 4
  },
  heroSubtitle: {
    color: colors.background,
    opacity: 0.9,
    lineHeight: 20
  },
  heroStatRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginTop: 18,
    justifyContent: 'space-between'
  },
  heroStat: {
    width: '48%',
    backgroundColor: 'rgba(255,255,255,0.14)',
    borderRadius: 18,
    padding: 12,
    marginBottom: 12
  },
  heroStatLabel: {
    color: 'rgba(255,255,255,0.85)',
    fontSize: 12,
    textTransform: 'uppercase',
    letterSpacing: 0.5
  },
  heroStatValue: {
    color: colors.text,
    fontSize: 22,
    fontWeight: '700',
    marginTop: 4
  },
  kpiRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 16
  },
  kpiItem: {
    flex: 1,
    backgroundColor: colors.cardOverlay,
    borderRadius: 20,
    padding: 16,
    marginRight: 12,
    borderWidth: 1,
    borderColor: colors.border
  },
  kpiItemLast: {
    marginRight: 0
  },
  kpiLabel: {
    color: colors.text,
    fontSize: 12,
    textTransform: 'uppercase',
    letterSpacing: 0.6
  },
  kpiValue: {
    color: colors.text,
    fontWeight: '700',
    fontSize: 22,
    marginTop: 6
  },
  chartMetricRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginBottom: 12
  },
  rangeSummaryRow: {
    marginBottom: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  rangeSummaryLabel: {
    color: colors.subtext,
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.5,
    textTransform: 'uppercase',
  },
  rangeButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderWidth: 1,
    borderColor: colors.border,
  },
  rangeButtonInline: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
    backgroundColor: colors.backgroundAlt,
    borderWidth: 1,
    borderColor: colors.border,
  },
  rangeButtonText: {
    color: colors.text,
    fontSize: 12,
    fontWeight: '700',
  },
  metricChip: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
    backgroundColor: colors.backgroundAlt,
    borderWidth: 1,
    borderColor: colors.border,
    marginRight: 8,
    marginBottom: 8
  },
  metricChipActive: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
    shadowColor: colors.accent,
    shadowOpacity: 0.4,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 4 }
  },
  metricChipText: {
    color: colors.subtext,
    fontSize: 12,
    textTransform: 'capitalize'
  },
  metricChipTextActive: {
    color: colors.background
  },
  adAccountPicker: {
    marginBottom: 12,
  },
  adAccountOptions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginTop: 8,
  },
  adAccountOption: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
    backgroundColor: colors.backgroundAlt,
    borderWidth: 1,
    borderColor: colors.border,
    marginRight: 8,
    marginBottom: 8,
  },
  adAccountOptionSelected: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  adAccountOptionText: {
    color: colors.subtext,
    fontSize: 12,
    fontWeight: '600',
  },
  adAccountOptionTextSelected: {
    color: colors.background,
  },
  chartFrame: {
    backgroundColor: colors.cardOverlay,
    borderRadius: 22,
    borderWidth: 1,
    borderColor: colors.border,
    paddingTop: 8,
    overflow: 'hidden'
  },
  chartScroller: {
    paddingBottom: 4,
  },
  metricSummaryRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginTop: 12
  },
  metricSummaryChip: {
    flex: 1,
    minWidth: '46%',
    backgroundColor: colors.backgroundAlt,
    borderRadius: 18,
    padding: 14,
    marginRight: 12,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: colors.border
  },
  metricsubtitle: {
    color: colors.subtext,
    fontSize: 12,
    marginBottom: 4
  },
  metricSummaryValue: {
    color: colors.text,
    fontSize: 20,
    fontWeight: '600'
  },
  metricSummaryHint: {
    color: colors.subtext,
    fontSize: 12,
    marginTop: 4
  },
  outboundGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginTop: 8
  },
  outboundMetric: {
    width: '48%',
    backgroundColor: colors.backgroundAlt,
    borderRadius: 18,
    padding: 14,
    marginBottom: 12,
    marginRight: 12,
    borderWidth: 1,
    borderColor: colors.border
  },
  outboundMetricLast: {
    marginRight: 0
  },
  outboundLabel: {
    color: colors.subtext,
    fontSize: 12,
    textTransform: 'uppercase',
    letterSpacing: 0.5
  },
  outboundValue: {
    color: colors.text,
    fontSize: 22,
    fontWeight: '700',
    marginTop: 6
  },
  outboundHint: {
    color: colors.subtext,
    fontSize: 12,
    marginTop: 4
  },
  liveSummaryRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  liveSummaryItem: {
    flex: 1,
    backgroundColor: colors.backgroundAlt,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 12,
    marginRight: 10,
  },
  liveSummaryItemLast: {
    marginRight: 0,
  },
  liveSummaryLabel: {
    color: colors.subtext,
    fontSize: 11,
    textTransform: 'uppercase',
    letterSpacing: 0.6,
  },
  liveSummaryValue: {
    color: colors.text,
    fontSize: 20,
    fontWeight: '700',
    marginTop: 6,
  },
  adStatusRow: {
    backgroundColor: colors.backgroundAlt,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 12,
    marginBottom: 10,
  },
  adStatusText: {
    color: colors.subtext,
    fontSize: 12,
    lineHeight: 18,
  },
  livePlatformList: {
    marginTop: 4,
  },
  livePlatformRow: {
    backgroundColor: colors.backgroundAlt,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 12,
    marginBottom: 10,
  },
  livePlatformHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 4,
  },
  livePlatformName: {
    color: colors.text,
    fontSize: 14,
    fontWeight: '700',
  },
  livePlatformPosts: {
    color: colors.subtext,
    fontSize: 11,
  },
  livePlatformMetrics: {
    color: colors.subtext,
    fontSize: 12,
    lineHeight: 18,
  },
  liveUpdatedAt: {
    color: colors.subtext,
    fontSize: 11,
    marginTop: 6,
  },
  liveSnapshotHint: {
    color: colors.subtext,
    fontSize: 11,
    marginBottom: 10,
    lineHeight: 17,
  },
  channelMatrix: {
    marginTop: 10,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    paddingTop: 10,
  },
  channelMatrixTitle: {
    color: colors.text,
    fontSize: 12,
    fontWeight: '700',
    marginBottom: 8,
  },
  channelMatrixRow: {
    backgroundColor: colors.backgroundAlt,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 12,
    paddingVertical: 10,
    paddingHorizontal: 12,
    marginBottom: 8,
  },
  channelMatrixName: {
    color: colors.text,
    fontSize: 13,
    fontWeight: '700',
    marginBottom: 2,
  },
  channelMatrixValue: {
    color: colors.subtext,
    fontSize: 12,
    lineHeight: 18,
  },
  emptyState: {
    color: colors.subtext,
    marginTop: 8,
    lineHeight: 18
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(8, 10, 16, 0.72)',
    justifyContent: 'center',
    padding: 24,
  },
  modalCard: {
    borderRadius: 24,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 20,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  modalTitle: {
    color: colors.text,
    fontSize: 18,
    fontWeight: '800',
  },
  modalClose: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.05)',
  },
  modalOption: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: 'rgba(255,255,255,0.03)',
    paddingHorizontal: 14,
    paddingVertical: 14,
    marginTop: 10,
  },
  modalOptionActive: {
    borderColor: colors.accent,
    backgroundColor: 'rgba(0, 214, 255, 0.08)',
  },
  modalOptionText: {
    color: colors.text,
    fontSize: 14,
    fontWeight: '600',
  },
  modalOptionTextActive: {
    color: colors.accent,
  },
  logItem: {
    color: colors.subtext,
    marginBottom: 8
  }
});
