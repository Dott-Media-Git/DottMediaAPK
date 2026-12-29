import React, { useEffect, useRef, useState } from 'react';
import * as WebBrowser from 'expo-web-browser';
import * as ExpoLinking from 'expo-linking';
import { Alert, AppState, Linking, Modal, Platform, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { doc, getDoc } from 'firebase/firestore';
import TikTokPostComposer from '@components/TikTokPostComposer';
import { FacebookPageActivity } from '@components/FacebookPageActivity';
import MetaVehicleCatalogPanel from '@components/MetaVehicleCatalogPanel';
import { DMButton } from '@components/DMButton';
import { colors } from '@constants/colors';

import { useAuth } from '@context/AuthContext';
import { getIdToken, isFirebaseEnabled, realtimeDb } from '@services/firebase';
import { env } from '@services/env';
import {
  fetchMetaConnectUrl,
  fetchInstagramConnectUrl,
  fetchLinkedInConnectUrl,
  fetchSocialStatus,
  fetchThreadsConnectUrl,
  fetchWhatsAppEmbeddedSignupConfig,
  completeWhatsAppEmbeddedSignup,
  fetchTwitterConnectUrl,
  disconnectSocialPlatform,
  saveSocialCredentials,
  type SocialConnectionStatus,
  type SocialAccountLabels
} from '@services/social';

declare global {
  interface Window {
    FB?: { init(options: Record<string, unknown>): void; login(callback: (response: any) => void, options: Record<string, unknown>): void };
    fbAsyncInit?: () => void;
  }
}
import { useI18n } from '@context/I18nContext';
import {
  fetchYouTubeConfig,
  fetchYouTubeStatus,
  fetchYouTubeConnectUrl,
  pasteYouTubeToken,
  updateYouTubeDefaults,
  revealYouTubeToken,
  disconnectYouTube,
  type YouTubeConfig,
  type YouTubeStatus
} from '@services/youtubeIntegration';
import {
  withTikTokEnvironment,
  fetchTikTokConfig,
  fetchTikTokStatus,
  fetchTikTokConnectUrl,
  pasteTikTokToken,
  revealTikTokToken,
  disconnectTikTok,
  type TikTokConfig,
  type TikTokStatus
} from '@services/tiktokIntegration';

// Completes any pending auth session when the web build is resumed after an
// OAuth provider redirects back to it. Native sessions use the app deep link
// passed to openAuthSessionAsync below.
if (Platform.OS === 'web') WebBrowser.maybeCompleteAuthSession();

type ManualPlatform = 'facebook' | 'linkedin' | 'instagram' | 'threads' | 'twitter' | 'whatsapp';
type PlatformKey = ManualPlatform | 'tiktok' | 'youtube';
type IntegrationNotice = {
  kind: 'success' | 'error';
  title: string;
  message: string;
  expanded: boolean;
};

const PLATFORM_ORDER: PlatformKey[] = ['facebook', 'linkedin', 'instagram', 'threads', 'twitter', 'whatsapp', 'tiktok', 'youtube'];
const PLATFORM_LABELS: Record<PlatformKey, string> = {
  facebook: 'Facebook',
  linkedin: 'LinkedIn',
  instagram: 'Instagram',
  threads: 'Threads',
  twitter: 'X / Twitter',
  whatsapp: 'WhatsApp',
  tiktok: 'TikTok',
  youtube: 'YouTube'
};

const PLATFORM_ICONS: Record<PlatformKey, { name: React.ComponentProps<typeof Ionicons>['name']; color: string }> = {
  facebook: { name: 'logo-facebook', color: '#1877F2' },
  linkedin: { name: 'logo-linkedin', color: '#0A66C2' },
  instagram: { name: 'logo-instagram', color: '#D62976' },
  threads: { name: 'logo-threads', color: '#111827' },
  twitter: { name: 'logo-x', color: '#111827' },
  whatsapp: { name: 'logo-whatsapp', color: '#25D366' },
  tiktok: { name: 'logo-tiktok', color: '#111827' },
  youtube: { name: 'logo-youtube', color: '#FF0000' }
};

const MANUAL_FIELDS: Record<ManualPlatform, Array<{ key: string; label: string; placeholder: string }>> = {
  facebook: [
    { key: 'accessToken', label: 'Access token', placeholder: 'Paste Facebook access token' },
    { key: 'pageId', label: 'Page ID', placeholder: 'Paste Facebook page ID' }
  ],
  linkedin: [
    { key: 'accessToken', label: 'Access token', placeholder: 'Paste LinkedIn access token' },
    { key: 'urn', label: 'Organization URN', placeholder: 'urn:li:organization:123456' }
  ],
  instagram: [
    { key: 'accessToken', label: 'Access token', placeholder: 'Paste Instagram access token' },
    { key: 'accountId', label: 'Account ID', placeholder: 'Paste Instagram account ID' }
  ],
  threads: [
    { key: 'accessToken', label: 'Access token', placeholder: 'Paste Threads access token' },
    { key: 'accountId', label: 'Account ID', placeholder: 'Paste Threads account ID' }
  ],
  twitter: [
    { key: 'accessToken', label: 'Access token', placeholder: 'Paste X access token' },
    { key: 'accessSecret', label: 'Access secret', placeholder: 'Paste X access secret' }
  ],
  whatsapp: [
    { key: 'accessToken', label: 'Cloud API token', placeholder: 'Paste WhatsApp Cloud API token' },
    { key: 'phoneNumberId', label: 'Phone number ID', placeholder: 'Paste WhatsApp phone number ID' },
    { key: 'recipientPhoneNumbers', label: 'Recipient numbers', placeholder: '+256..., +1...' }
  ]
};

const EMPTY_DRAFTS: Record<ManualPlatform, Record<string, string>> = {
  facebook: { accessToken: '', pageId: '' },
  linkedin: { accessToken: '', urn: '' },
  instagram: { accessToken: '', accountId: '' },
  threads: { accessToken: '', accountId: '' },
  twitter: { accessToken: '', accessSecret: '' },
  whatsapp: { accessToken: '', phoneNumberId: '', recipientPhoneNumbers: '' }
};

export const AccountIntegrationsScreen: React.FC = () => {
  const { state, orgId } = useAuth();
  const { t } = useI18n();
  const [socialAccounts, setSocialAccounts] = useState<Record<string, any>>({});
  const [socialStatus, setSocialStatus] = useState<SocialConnectionStatus | null>(null);
  const [accountLabels, setAccountLabels] = useState<SocialAccountLabels>({});
  const [expandedPlatform, setExpandedPlatform] = useState<PlatformKey | null>(null);
  const [savingPlatform, setSavingPlatform] = useState<PlatformKey | null>(null);
  const [drafts, setDrafts] = useState<Record<ManualPlatform, Record<string, string>>>(EMPTY_DRAFTS);
  const [youtubeConfig, setYouTubeConfig] = useState<YouTubeConfig | null>(null);
  const [youtubeStatus, setYouTubeStatus] = useState<YouTubeStatus | null>(null);
  const [youtubeLoading, setYouTubeLoading] = useState(false);
  const [youtubeTokenInput, setYouTubeTokenInput] = useState('');
  const [privacyStatus, setPrivacyStatus] = useState<'private' | 'public' | 'unlisted'>('unlisted');
  const [revealToken, setRevealToken] = useState<string | null>(null);
  const [showRevealModal, setShowRevealModal] = useState(false);
  const [showTikTokComposer,setShowTikTokComposer]=useState(false);
  const [tiktokConfig, setTikTokConfig] = useState<TikTokConfig | null>(null);
  const [tiktokStatus, setTikTokStatus] = useState<TikTokStatus | null>(null);
  const [tiktokLoading, setTikTokLoading] = useState(false);
  const [tiktokTokenInput, setTikTokTokenInput] = useState('');
  const [tiktokRevealToken, setTikTokRevealToken] = useState<string | null>(null);
  const [showTikTokRevealModal, setShowTikTokRevealModal] = useState(false);
  const [pendingOAuthPlatform, setPendingOAuthPlatform] = useState<PlatformKey | null>(null);
  const [integrationNotice, setIntegrationNotice] = useState<IntegrationNotice | null>(null);
  const whatsAppConfigRef = useRef<Awaited<ReturnType<typeof fetchWhatsAppEmbeddedSignupConfig>> | null>(null);
  const whatsAppSdkRef = useRef<NonNullable<Window['FB']> | null>(null);

  const loadYouTube = async () => {
    setYouTubeLoading(true);
    try {
      const [configResponse, statusResponse] = await Promise.all([
        fetchYouTubeConfig(orgId),
        fetchYouTubeStatus(orgId)
      ]);
      setYouTubeConfig(configResponse as YouTubeConfig);
      setYouTubeStatus((statusResponse as { status?: YouTubeStatus }).status ?? null);
      const nextPrivacy = (statusResponse as { status?: YouTubeStatus }).status?.privacyStatus;
      if (nextPrivacy) setPrivacyStatus(nextPrivacy);
    } catch (error: any) {
      Alert.alert(t('Error'), error.message ?? t('Failed to load YouTube status'));
    } finally {
      setYouTubeLoading(false);
    }
  };

  const loadTikTok = async () => {
    setTikTokLoading(true);
    try {
      const [configResponse, statusResponse] = await Promise.all([
        fetchTikTokConfig(orgId),
        fetchTikTokStatus(orgId)
      ]);
      setTikTokConfig(configResponse as TikTokConfig);
      setTikTokStatus((statusResponse as { status?: TikTokStatus }).status ?? null);
    } catch (error: any) {
      Alert.alert(t('Error'), error.message ?? t('Failed to load TikTok status'));
    } finally {
      setTikTokLoading(false);
    }
  };

  const loadSocialAccounts = async () => {
    if (!state.user || !isFirebaseEnabled || !realtimeDb) {
      setSocialAccounts({});
      return;
    }
    try {
      const snapshot = await getDoc(doc(realtimeDb, 'users', state.user.uid));
      const data = snapshot.data() as { socialAccounts?: Record<string, any> } | undefined;
      setSocialAccounts(data?.socialAccounts ?? {});
    } catch (error) {
      console.warn('Failed to load social accounts', error);
      setSocialAccounts({});
    }
  };

  const loadSocialStatus = async () => {
    if (!state.user) {
      setSocialStatus(null);
      setAccountLabels({});
      return;
    }
    try {
      const response = await fetchSocialStatus();
      setSocialStatus(response.status ?? null);
      setAccountLabels(response.accountLabels ?? {});
    } catch (error) {
      console.warn('Failed to load social status', error);
    }
  };

  const refreshSocialConnections = async () => {
    await Promise.all([loadSocialAccounts(), loadSocialStatus()]);
  };

  const markSocialConnected = (platform: PlatformKey) => {
    setSocialStatus(prev => ({
      ...(prev ?? {}),
      [platform]: true,
    } as SocialConnectionStatus));
  };

  const refreshPlatformConnection = async (platform: PlatformKey) => {
    if (platform === 'youtube') {
      await loadYouTube();
      return;
    }
    if (platform === 'tiktok') {
      await loadTikTok();
      return;
    }
    await refreshSocialConnections();
  };

  const refreshAfterOAuth = (platform: PlatformKey) => {
    setPendingOAuthPlatform(platform);
    const delays = [2500, 6000, 12000, 25000, 45000];
    delays.forEach(delay => {
      setTimeout(() => {
        void refreshPlatformConnection(platform);
      }, delay);
    });
  };

  useEffect(() => {
    void loadYouTube();
    void loadTikTok();
  }, [orgId]);

  useEffect(() => {
    void loadSocialAccounts();
    void loadSocialStatus();
  }, [state.user?.uid]);

  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined' || !state.user?.uid) return;
    const url = new URL(window.location.href);
    const connected = url.searchParams.get('connected') as PlatformKey | null;
    // OAuth callbacks for TikTok and YouTube also return to this page with a
    // connected query parameter. Handle them here so the page refreshes their
    // dedicated status stores instead of silently dropping the callback.
    const oauthPlatforms: PlatformKey[] = ['facebook', 'instagram', 'threads', 'linkedin', 'tiktok', 'youtube'];
    if (!connected || !oauthPlatforms.includes(connected)) return;

    setExpandedPlatform(connected);
    setIntegrationNotice({
      kind: 'success',
      title: `${PLATFORM_LABELS[connected]} ${t('connected')}`,
      message: connected === 'instagram'
        ? t('Your Instagram account is connected. Features such as comments, messages and insights require the corresponding Meta permissions.')
        : t('Your account is connected. Available features depend on the permissions granted.'),
      expanded: true,
    });
    markSocialConnected(connected);
    void refreshPlatformConnection(connected);

    url.searchParams.delete('connected');
    window.history.replaceState({}, document.title, `${url.pathname}${url.search}${url.hash}`);
  }, [state.user?.uid]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', nextState => {
      if (nextState === 'active' && pendingOAuthPlatform) {
        void refreshPlatformConnection(pendingOAuthPlatform).finally(() => setPendingOAuthPlatform(null));
      }
    });
    return () => subscription.remove();
  }, [pendingOAuthPlatform, state.user?.uid]);

  const submitWebOAuth = async (
    path: string,
    platform: PlatformKey,
    fields: Record<string, string> = {},
  ) => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return false;
    const idToken = await getIdToken();
    if (!idToken) throw new Error('Your login session expired. Sign in again and retry.');
    const apiBase = env.apiUrl?.replace(/\/$/, '');
    if (!apiBase) throw new Error('Missing API URL');

    refreshAfterOAuth(platform);
    const form = document.createElement('form');
    form.method = 'POST';
    form.action = `${apiBase}${path}`;
    form.style.display = 'none';
    const values = { idToken, ...(orgId ? { orgId } : {}), ...fields };
    Object.entries(values).forEach(([name, value]) => {
      const input = document.createElement('input');
      input.type = 'hidden';
      input.name = name;
      input.value = value;
      form.appendChild(input);
    });
    document.body.appendChild(form);
    form.submit();
    return true;
  };

  const reserveOAuthWindow = () => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return null;
    const popup = window.open('', '_blank');
    if (popup) {
      popup.document.title = 'Connecting...';
      popup.document.body.innerHTML =
        '<main style="font-family:Arial,sans-serif;padding:32px;color:#111827">Preparing secure connection...</main>';
    }
    return popup;
  };

  const closeReservedOAuthWindow = (popup: Window | null) => {
    if (popup && !popup.closed) popup.close();
  };

  const nativeOAuthReturnUrl = (platform: PlatformKey) =>
    ExpoLinking.createURL('integrations', { queryParams: { connected: platform } });

  const openOAuthUrl = async (
    url: string | undefined,
    label: string,
    platform: PlatformKey,
    reservedWindow: Window | null = null,
  ) => {
    if (!url) {
      closeReservedOAuthWindow(reservedWindow);
      Alert.alert(t('Error'), t('Missing connect URL'));
      return;
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      closeReservedOAuthWindow(reservedWindow);
      Alert.alert(t('Error'), t('Unable to open the {{label}} connect URL.', { label }));
      return;
    }

    refreshAfterOAuth(platform);
    if (Platform.OS === 'web') {
      if (typeof window !== 'undefined') {
        if (reservedWindow && !reservedWindow.closed) {
          reservedWindow.opener = null;
          reservedWindow.location.href = parsedUrl.toString();
          reservedWindow.focus();
        } else {
          window.location.href = parsedUrl.toString();
        }
        return;
      }
      await Linking.openURL(parsedUrl.toString());
      return;
    }

    try {
      // Use an auth session on iOS/Android so the provider callback can return
      // to Dotti through its deep link. Opening a plain browser leaves users on
      // the provider callback page and is the source of the iPhone error.
      const redirectUrl = nativeOAuthReturnUrl(platform);
      const result = await WebBrowser.openAuthSessionAsync(parsedUrl.toString(), redirectUrl);
      if (result.type === 'success' || result.type === 'dismiss' || result.type === 'cancel') {
        if (result.type === 'success') markSocialConnected(platform);
        await refreshPlatformConnection(platform);
        setPendingOAuthPlatform(null);
      }
    } catch (error) {
      const canOpen = await Linking.canOpenURL(parsedUrl.toString());
      if (!canOpen) {
        Alert.alert(t('Error'), t('Unable to open the {{label}} connect URL.', { label }));
        return;
      }
      await Linking.openURL(parsedUrl.toString());
    }
  };

  const handleConnect = async () => {
    try {
      if (await submitWebOAuth('/integrations/youtube/start', 'youtube')) return;
      const oauthWindow = reserveOAuthWindow();
      const response = await fetchYouTubeConnectUrl(orgId, nativeOAuthReturnUrl('youtube'));
      await openOAuthUrl(response?.url as string | undefined, 'YouTube', 'youtube', oauthWindow);
    } catch (error: any) {
      Alert.alert(t('Error'), error.message ?? t('Unable to open the YouTube connect URL.'));
    }
  };

  const handlePasteToken = async () => {
    const trimmed = youtubeTokenInput.trim();
    if (!trimmed) {
      Alert.alert(t('Error'), t('Paste a refresh token or JSON payload.'));
      return;
    }
    setYouTubeLoading(true);
    try {
      const payload = trimmed.startsWith('{')
        ? { json: trimmed, privacyStatus }
        : { token: trimmed, privacyStatus };
      await pasteYouTubeToken(payload, orgId);
      setYouTubeTokenInput('');
      await loadYouTube();
      Alert.alert(t('Success'), t('YouTube token saved.'));
    } catch (error: any) {
      Alert.alert(t('Error'), error.message ?? t('Failed to save YouTube token'));
    } finally {
      setYouTubeLoading(false);
    }
  };

  const handleDefaults = async () => {
    setYouTubeLoading(true);
    try {
      await updateYouTubeDefaults({ privacyStatus }, orgId);
      await loadYouTube();
      Alert.alert(t('Success'), t('Defaults updated.'));
    } catch (error: any) {
      Alert.alert(t('Error'), error.message ?? t('Failed to update defaults'));
    } finally {
      setYouTubeLoading(false);
    }
  };

  const handleReveal = async () => {
    setYouTubeLoading(true);
    try {
      const result = await revealYouTubeToken(orgId);
      if (result?.revealed && result?.refreshToken) {
        setRevealToken(result.refreshToken as string);
        setShowRevealModal(true);
        await loadYouTube();
      } else {
        Alert.alert(t('Notice'), t('Refresh token already revealed or unavailable.'));
      }
    } catch (error: any) {
      Alert.alert(t('Error'), error.message ?? t('Failed to reveal token'));
    } finally {
      setYouTubeLoading(false);
    }
  };

  const handleDisconnect = async () => {
    setYouTubeLoading(true);
    try {
      await disconnectYouTube(orgId);
      await loadYouTube();
      Alert.alert(t('Success'), t('YouTube disconnected.'));
    } catch (error: any) {
      Alert.alert(t('Error'), error.message ?? t('Failed to disconnect YouTube'));
    } finally {
      setYouTubeLoading(false);
    }
  };

  const handleTikTokConnect = async () => {
    try {
      if (await submitWebOAuth(withTikTokEnvironment('/integrations/tiktok/start'), 'tiktok')) return;
      const oauthWindow = reserveOAuthWindow();
      const response = await fetchTikTokConnectUrl(orgId, nativeOAuthReturnUrl('tiktok'));
      await openOAuthUrl(response?.url as string | undefined, 'TikTok', 'tiktok', oauthWindow);
    } catch (error: any) {
      Alert.alert(t('Error'), error.message ?? t('Unable to open the TikTok connect URL.'));
    }
  };

  const handleTikTokPaste = async () => {
    const trimmed = tiktokTokenInput.trim();
    if (!trimmed) {
      Alert.alert(t('Error'), t('Paste an access token or JSON payload.'));
      return;
    }
    setTikTokLoading(true);
    try {
      const payload = trimmed.startsWith('{')
        ? { json: trimmed }
        : { accessToken: trimmed };
      await pasteTikTokToken(payload, orgId);
      setTikTokTokenInput('');
      await loadTikTok();
      Alert.alert(t('Success'), t('TikTok token saved.'));
    } catch (error: any) {
      Alert.alert(t('Error'), error.message ?? t('Failed to save TikTok token'));
    } finally {
      setTikTokLoading(false);
    }
  };

  const handleTikTokReveal = async () => {
    setTikTokLoading(true);
    try {
      const result = await revealTikTokToken(orgId);
      if (result?.revealed && result?.refreshToken) {
        setTikTokRevealToken(result.refreshToken as string);
        setShowTikTokRevealModal(true);
        await loadTikTok();
      } else {
        Alert.alert(t('Notice'), t('Refresh token already revealed or unavailable.'));
      }
    } catch (error: any) {
      Alert.alert(t('Error'), error.message ?? t('Failed to reveal token'));
    } finally {
      setTikTokLoading(false);
    }
  };

  const handleTikTokDisconnect = async () => {
    setTikTokLoading(true);
    try {
      await disconnectTikTok(orgId);
      await loadTikTok();
      Alert.alert(t('Success'), t('TikTok disconnected.'));
    } catch (error: any) {
      Alert.alert(t('Error'), error.message ?? t('Failed to disconnect TikTok'));
    } finally {
      setTikTokLoading(false);
    }
  };

  const handleMetaConnect = async (platform: 'facebook' | 'instagram') => {
    setSavingPlatform(platform);
    try {
      if (await submitWebOAuth('/integrations/meta/start', platform, { platform })) return;
      const oauthWindow = reserveOAuthWindow();
      const response = await fetchMetaConnectUrl(platform, nativeOAuthReturnUrl(platform));
      await openOAuthUrl(response?.url, 'Meta', platform, oauthWindow);
    } catch (error: any) {
      Alert.alert(t('Error'), error.message ?? t('Unable to open the Meta connect URL.'));
    } finally {
      setSavingPlatform(null);
    }
  };

  const handleInstagramConnect = async () => {
    setSavingPlatform('instagram');
    try {
      if (await submitWebOAuth('/integrations/instagram/start', 'instagram')) return;
      const oauthWindow = reserveOAuthWindow();
      const response = await fetchInstagramConnectUrl(nativeOAuthReturnUrl('instagram'));
      await openOAuthUrl(response?.url, 'Instagram', 'instagram', oauthWindow);
    } catch (error: any) {
      Alert.alert(t('Error'), error.message ?? t('Unable to open the Instagram connect URL.'));
    } finally {
      setSavingPlatform(null);
    }
  };

  const handleThreadsConnect = async () => {
    setSavingPlatform('threads');
    try {
      if (await submitWebOAuth('/integrations/threads/start', 'threads')) return;
      const oauthWindow = reserveOAuthWindow();
      const response = await fetchThreadsConnectUrl(nativeOAuthReturnUrl('threads'));
      await openOAuthUrl(response?.url, 'Threads', 'threads', oauthWindow);
    } catch (error: any) {
      Alert.alert(t('Error'), error.message ?? t('Unable to open the Threads connect URL.'));
    } finally {
      setSavingPlatform(null);
    }
  };

  const handleLinkedInConnect = async () => {
    setSavingPlatform('linkedin');
    try {
      if (await submitWebOAuth('/integrations/linkedin/start', 'linkedin')) return;
      const oauthWindow = reserveOAuthWindow();
      const response = await fetchLinkedInConnectUrl(nativeOAuthReturnUrl('linkedin'));
      await openOAuthUrl(response?.url, 'LinkedIn', 'linkedin', oauthWindow);
    } catch (error: any) {
      Alert.alert(t('Error'), error.message ?? t('Unable to open the LinkedIn connect URL.'));
    } finally {
      setSavingPlatform(null);
    }
  };

  const handleTwitterConnect = async () => {
    setSavingPlatform('twitter');
    try {
      if (await submitWebOAuth('/integrations/twitter/start', 'twitter')) return;
      const oauthWindow = reserveOAuthWindow();
      const response = await fetchTwitterConnectUrl(nativeOAuthReturnUrl('twitter'));
      await openOAuthUrl(response?.url, 'X', 'twitter', oauthWindow);
    } catch (error: any) {
      Alert.alert(t('Error'), error.message ?? t('Unable to open the X connect URL.'));
    } finally {
      setSavingPlatform(null);
    }
  };

  const isManualConnected = (platform: ManualPlatform) => {
    const current = (socialAccounts?.[platform] ?? {}) as Record<string, string>;
    return MANUAL_FIELDS[platform].every(field => Boolean(current[field.key]));
  };

  const getManualMissing = (platform: ManualPlatform) => {
    const current = (socialAccounts?.[platform] ?? {}) as Record<string, string>;
    const draft = drafts[platform] ?? {};
    const combined = { ...current, ...draft };
    return MANUAL_FIELDS[platform]
      .filter(field => !combined[field.key])
      .map(field => field.label);
  };

  const getConnectedAccountLabel = (platform: PlatformKey) => {
    if (accountLabels[platform]) return accountLabels[platform];
    if (platform === 'youtube') return youtubeStatus?.channelTitle || null;
    const account = (socialAccounts?.[platform] ?? {}) as Record<string, unknown>;
    const fields = platform === 'facebook' ? ['pageName', 'name']
      : platform === 'whatsapp' ? ['displayPhoneNumber', 'verifiedName', 'name']
      : platform === 'linkedin' ? ['organizationName', 'companyName', 'name', 'displayName', 'username']
      : ['username', 'name', 'displayName'];
    for (const field of fields) {
      if (typeof account[field] !== 'string' || !(account[field] as string).trim()) continue;
      const label = (account[field] as string).trim();
      return field === 'username' && ['instagram', 'threads', 'twitter', 'tiktok'].includes(platform) && !label.startsWith('@') ? `@${label}` : label;
    }
    return null;
  };

  const updateDraft = (platform: ManualPlatform, key: string, value: string) => {
    setDrafts(prev => ({
      ...prev,
      [platform]: {
        ...(prev[platform] ?? {}),
        [key]: value
      }
    }));
  };

  const pruneAccounts = (accounts: Record<string, any>) => {
    const next: Record<string, any> = {};
    Object.entries(accounts).forEach(([key, value]) => {
      if (!value || typeof value !== 'object') return;
      const hasValue = Object.values(value as Record<string, unknown>).some(v => Boolean(v));
      if (hasValue) next[key] = value;
    });
    return next;
  };

  const handleManualSave = async (platform: ManualPlatform) => {
    if (!state.user) return;
    const current = (socialAccounts?.[platform] ?? {}) as Record<string, string>;
    const draft = drafts[platform] ?? {};
    const nextPlatform = { ...current, ...draft };
    const missing = MANUAL_FIELDS[platform].filter(field => !nextPlatform[field.key]).map(field => field.label);
    if (missing.length) {
      Alert.alert(t('Error'), t('Please fill in all required fields.'));
      return;
    }
    setSavingPlatform(platform);
    try {
      const nextAccounts = pruneAccounts({ ...socialAccounts, [platform]: nextPlatform });
      await saveSocialCredentials(state.user.uid, platform === 'threads' ? { threads: nextPlatform } : nextAccounts);
      setSocialAccounts(nextAccounts);
      setDrafts(prev => ({ ...prev, [platform]: { ...EMPTY_DRAFTS[platform] } }));
      setExpandedPlatform(null);
      setIntegrationNotice(null);
      await loadSocialStatus();
      Alert.alert(t('Success'), t('Credentials saved.'));
    } catch (error: any) {
      Alert.alert(t('Error'), error.message ?? t('Failed to save credentials.'));
    } finally {
      setSavingPlatform(null);
    }
  };

  const handleManualDisconnect = async (platform: ManualPlatform) => {
    if (!state.user) return;
    setSavingPlatform(platform);
    setIntegrationNotice({
      kind: 'success',
      title: `${t('Disconnecting')} ${PLATFORM_LABELS[platform]}`,
      message: t('Removing the saved account now. This usually takes a few seconds.'),
      expanded: true,
    });
    try {
      const nextAccounts = { ...socialAccounts };
      delete nextAccounts[platform];
      const pruned = pruneAccounts(nextAccounts);
      await disconnectSocialPlatform(platform);
      setSocialAccounts(pruned);
      setSocialStatus(prev => (prev ? { ...prev, [platform]: false } : prev));
      setDrafts(prev => ({ ...prev, [platform]: { ...EMPTY_DRAFTS[platform] } }));
      setExpandedPlatform(null);
      await loadSocialStatus();
      setIntegrationNotice({
        kind: 'success',
        title: `${PLATFORM_LABELS[platform]} ${t('disconnected')}`,
        message: t('The account was removed from Social Integration and will no longer use old saved credentials.'),
        expanded: true,
      });
    } catch (error: any) {
      const message = error.message ?? t('Failed to disconnect.');
      setIntegrationNotice({
        kind: 'error',
        title: t('Disconnect failed'),
        message,
        expanded: true,
      });
      Alert.alert(t('Error'), message);
    } finally {
      setSavingPlatform(null);
    }
  };

  const loadFacebookSdk = async (appId: string, graphVersion: string) => {
    if (Platform.OS !== 'web' || typeof window === 'undefined' || typeof document === 'undefined') throw new Error('WhatsApp self-connect is currently available on the Dotti web app.');
    if (window.FB) return window.FB;

    const waitForExistingSdk = async () => {
      const deadline = Date.now() + 15000;
      while (!window.FB && Date.now() < deadline) {
        await new Promise(resolve => window.setTimeout(resolve, 100));
      }
      if (!window.FB) throw new Error('Meta login did not initialize. Refresh the page and retry.');
      return window.FB;
    };

    await new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(() => reject(new Error('Meta login took too long to load.')), 15000);
      window.fbAsyncInit = () => { window.clearTimeout(timeout); window.FB?.init({ appId, cookie: true, xfbml: false, version: graphVersion }); resolve(); };
      if (document.getElementById('facebook-jssdk')) {
        void waitForExistingSdk()
          .then(sdk => { sdk.init({ appId, cookie: true, xfbml: false, version: graphVersion }); resolve(); })
          .catch(reject);
        return;
      }
      const script = document.createElement('script');
      script.id = 'facebook-jssdk'; script.async = true; script.defer = true; script.crossOrigin = 'anonymous'; script.src = 'https://connect.facebook.net/en_US/sdk.js';
      script.onerror = () => { window.clearTimeout(timeout); reject(new Error('Unable to load Meta login. Check your connection and retry.')); };
      document.head.appendChild(script);
    });
    if (!window.FB) throw new Error('Meta login did not initialize.');
    return window.FB;
  };

  useEffect(() => {
    if (Platform.OS !== 'web' || !state.user) return;
    let cancelled = false;
    void fetchWhatsAppEmbeddedSignupConfig()
      .then(async config => {
        const sdk = await loadFacebookSdk(config.appId, config.graphVersion);
        if (!cancelled) {
          whatsAppConfigRef.current = config;
          whatsAppSdkRef.current = sdk;
        }
      })
      .catch(error => console.warn('Unable to prepare WhatsApp Embedded Signup', error));
    return () => { cancelled = true; };
  }, [state.user?.uid]);

  const handleWhatsAppConnect = async () => {
    setSavingPlatform('whatsapp');
    try {
      const config = whatsAppConfigRef.current ?? await fetchWhatsAppEmbeddedSignupConfig();
      const fb = whatsAppSdkRef.current ?? await loadFacebookSdk(config.appId, config.graphVersion);
      let sessionData: { phone_number_id?: string; waba_id?: string; business_id?: string } | null = null;
      const sessionListener = (event: MessageEvent) => {
        if (!/^https:\/\/([a-z0-9-]+\.)*facebook\.com$/i.test(event.origin)) return;
        try {
          const message = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
          if (message?.type === 'WA_EMBEDDED_SIGNUP' && String(message.event ?? '').startsWith('FINISH')) sessionData = message.data ?? null;
        } catch { /* Ignore unrelated window messages. */ }
      };
      window.addEventListener('message', sessionListener);
      let result: Awaited<ReturnType<typeof completeWhatsAppEmbeddedSignup>>;
      try {
        const response = await new Promise<any>(resolve => fb.login(resolve, {
          config_id: config.configId,
          response_type: 'code',
          override_default_response_type: true,
          extras: { setup: {}, featureType: 'whatsapp_business_app_onboarding', sessionInfoVersion: '3' },
        }));
        const code = response?.authResponse?.code as string | undefined;
        if (!code) throw new Error('WhatsApp connection was cancelled or Meta did not return an authorization code.');
        const deadline = Date.now() + 5000;
        while (!sessionData && Date.now() < deadline) {
          await new Promise(resolve => window.setTimeout(resolve, 100));
        }
        const signupData = sessionData as { phone_number_id?: string; waba_id?: string; business_id?: string } | null;
        if (!signupData?.waba_id || !signupData?.phone_number_id) throw new Error('Meta did not return the WhatsApp account and phone number. Please finish every step and retry.');
        result = await completeWhatsAppEmbeddedSignup({ code, wabaId: signupData.waba_id, phoneNumberId: signupData.phone_number_id, businessId: signupData.business_id, orgId });
      } finally { window.removeEventListener('message', sessionListener); }
      if (!result.connected) throw new Error(t('Dotti could not confirm the WhatsApp connection.'));
      markSocialConnected('whatsapp');
      setAccountLabels(prev => ({
        ...prev,
        whatsapp: result.whatsapp?.displayPhoneNumber ?? result.whatsapp?.verifiedName ?? null,
      }));
      setExpandedPlatform(null);
      setIntegrationNotice({ kind: 'success', title: t('WhatsApp connected'), message: t('Your WhatsApp Business number is ready to use in Dotti.'), expanded: true });
      Alert.alert(t('Success'), t('WhatsApp connected through Meta.'));
    } catch (error: any) {
      const message = error.message ?? t('Unable to connect WhatsApp through Meta.');
      setIntegrationNotice({ kind: 'error', title: t('WhatsApp connection failed'), message, expanded: true });
      Alert.alert(t('Error'), message);
    } finally { setSavingPlatform(null); }
  };

  const confirmDisconnect = (platform: PlatformKey, action: () => void) => {
    Alert.alert(t('Disconnect'), t('Are you sure?'), [
      { text: t('Cancel'), style: 'cancel' },
      { text: t('Disconnect'), style: 'destructive', onPress: action }
    ]);
  };

  const copyToken = async () => {
    if (!revealToken) return;
    const clipboard = (globalThis as any)?.navigator?.clipboard;
    if (clipboard?.writeText) {
      await clipboard.writeText(revealToken);
      Alert.alert(t('Copied'), t('Refresh token copied to clipboard.'));
    } else {
      Alert.alert(t('Copy'), t('Press and hold to copy the token.'));
    }
  };

  const copyTikTokToken = async () => {
    if (!tiktokRevealToken) return;
    const clipboard = (globalThis as any)?.navigator?.clipboard;
    if (clipboard?.writeText) {
      await clipboard.writeText(tiktokRevealToken);
      Alert.alert(t('Copied'), t('Refresh token copied to clipboard.'));
    } else {
      Alert.alert(t('Copy'), t('Press and hold to copy the token.'));
    }
  };

  const togglePlatform = (platform: PlatformKey) => {
    setExpandedPlatform(prev => (prev === platform ? null : platform));
  };

  const youtubeConnected = Boolean(youtubeStatus?.connected);
  const tiktokConnected = Boolean(tiktokStatus?.connected);
  const youtubeMissing = [
    !youtubeConfig?.clientIdConfigured ? 'Client ID' : null,
    !youtubeConfig?.clientSecretConfigured ? 'Client secret' : null,
    !youtubeConfig?.redirectUri ? 'Redirect URI' : null,
    !youtubeConnected ? 'OAuth connection' : null,
  ].filter(Boolean) as string[];
  const tiktokMissing = [
    !tiktokConfig?.clientKeyConfigured ? 'Client key' : null,
    !tiktokConfig?.clientSecretConfigured ? 'Client secret' : null,
    !tiktokConfig?.redirectUri ? 'Redirect URI' : null,
    !tiktokConnected ? 'OAuth connection' : null,
  ].filter(Boolean) as string[];

  const handleDisconnectPress = (platform: PlatformKey) => {
    if (platform === 'youtube') {
      confirmDisconnect(platform, () => void handleDisconnect());
      return;
    }
    if (platform === 'tiktok') {
      confirmDisconnect(platform, () => void handleTikTokDisconnect());
      return;
    }
    void handleManualDisconnect(platform as ManualPlatform);
  };

  const getConnectTitle = (platform: PlatformKey) => {
    if (platform === 'facebook') return t('Connect Facebook');
    if (platform === 'instagram') return t('Connect Instagram');
    if (platform === 'threads') return t('Connect Threads');
    if (platform === 'linkedin') return t('Connect LinkedIn');
    if (platform === 'twitter') return t('Connect X');
    if (platform === 'whatsapp') return t('Connect WhatsApp');
    if (platform === 'youtube') return t('Connect YouTube');
    if (platform === 'tiktok') return t('Connect TikTok');
    return t('Connect');
  };

  const isOAuthFirstPlatform = (platform: PlatformKey) =>
    platform === 'facebook' ||
    platform === 'instagram' ||
    platform === 'threads' ||
    platform === 'linkedin' ||
    platform === 'twitter' ||
    platform === 'whatsapp' ||
    platform === 'youtube' ||
    platform === 'tiktok';

  const handleConnectPress = (platform: PlatformKey) => {
    if (platform === 'facebook') {
      void handleMetaConnect(platform);
      return;
    }
    if (platform === 'instagram') {
      void handleInstagramConnect();
      return;
    }
    if (platform === 'threads') {
      void handleThreadsConnect();
      return;
    }
    if (platform === 'whatsapp') {
      void handleWhatsAppConnect();
      return;
    }
    if (platform === 'linkedin') {
      void handleLinkedInConnect();
      return;
    }
    if (platform === 'twitter') {
      void handleTwitterConnect();
      return;
    }
    if (platform === 'youtube') {
      void handleConnect();
      return;
    }
    if (platform === 'tiktok') {
      void handleTikTokConnect();
      return;
    }
    togglePlatform(platform);
  };

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <View style={styles.card}>
        <Text style={styles.title}>{t('Link Channels')}</Text>
        <Text style={styles.subtext}>{t('Connect a social account to unlock outbound metrics.')}</Text>
      </View>

      {integrationNotice ? (
        <TouchableOpacity
          activeOpacity={0.82}
          style={[
            styles.integrationNotice,
            integrationNotice.kind === 'success' ? styles.integrationNoticeSuccess : styles.integrationNoticeError,
          ]}
          onPress={() =>
            setIntegrationNotice(prev => (prev ? { ...prev, expanded: !prev.expanded } : prev))
          }
        >
          <View style={styles.noticeHeader}>
            <Text style={styles.noticeTitle}>{integrationNotice.title}</Text>
            <Text style={styles.noticeToggle}>{integrationNotice.expanded ? t('Hide') : t('Show')}</Text>
          </View>
          {integrationNotice.expanded ? (
            <Text style={styles.noticeMessage}>{integrationNotice.message}</Text>
          ) : null}
        </TouchableOpacity>
      ) : null}

      <View style={styles.integrationsGrid}>
        {PLATFORM_ORDER.map(platform => {
          const manualPlatform = platform as ManualPlatform;
          const connected =
            platform === 'youtube'
              ? youtubeConnected
              : platform === 'tiktok'
                ? tiktokConnected
                : manualPlatform === 'threads'
                  ? Boolean(socialStatus?.threads ?? isManualConnected(manualPlatform))
                  : Boolean(socialStatus?.[manualPlatform] || isManualConnected(manualPlatform));
          const isExpanded = expandedPlatform === platform;
          const missing =
            platform === 'youtube'
              ? youtubeMissing
              : platform === 'tiktok'
                ? tiktokMissing
                : getManualMissing(manualPlatform);
          const connectedAccountLabel = connected ? getConnectedAccountLabel(platform) : null;
          const isSaving = savingPlatform === platform;
          return (
            <View key={platform} style={styles.integrationCard}>
              <View style={styles.integrationHeader}>
                <View style={styles.integrationInfo}>
                  <View style={styles.platformTitleRow}>
                    <View style={[styles.platformIcon, { backgroundColor: PLATFORM_ICONS[platform].color }]}>
                      <Ionicons name={PLATFORM_ICONS[platform].name} size={19} color="#ffffff" />
                    </View>
                    <Text style={styles.integrationTitle}>{PLATFORM_LABELS[platform]}</Text>
                  </View>
                  <View style={styles.integrationStatusRow}>
                    <Text style={styles.statusLabel}>{t('Status')}</Text>
                    <View
                      style={[
                        styles.connectionPill,
                        connected ? styles.connectionPillOn : styles.connectionPillOff,
                      ]}
                    >
                      <Text style={styles.connectionPillText}>
                        {connected ? t('Connected') : t('Not connected')}
                      </Text>
                    </View>
                  </View>
                  {connected ? (
                    <Text style={styles.connectedAccountLabel}>{connectedAccountLabel ? `Connected to ${connectedAccountLabel}` : 'Account name unavailable'}</Text>
                  ) : null}
                </View>
                {connected ? (
                  <DMButton
                    title={isSaving ? t('Disconnecting...') : t('Disconnect')}
                    onPress={() => handleDisconnectPress(platform)}
                    style={styles.headerButton}
                    size="compact"
                    loading={isSaving}
                    disabled={isSaving || (platform === 'youtube' && youtubeLoading) || (platform === 'tiktok' && tiktokLoading)}
                  />
                ) : (
                  <DMButton
                    title={getConnectTitle(platform)}
                    onPress={() => handleConnectPress(platform)}
                    style={styles.headerButton}
                    size="compact"
                    disabled={isSaving}
                  />
                )}
              </View>

              {platform === 'facebook' && connected ? <><FacebookPageActivity /><MetaVehicleCatalogPanel /></> : null}
              {platform==='tiktok'&&connected&&<View style={styles.integrationBody}><DMButton title={t('Review & post a video')} onPress={()=>setShowTikTokComposer(true)}/></View>}
              {!connected && isExpanded ? (
                <View style={styles.integrationBody}>
                  {missing.length && !isOAuthFirstPlatform(platform) ? (
                    <View style={styles.missingPanel}>
                      <Text style={styles.missingLabel}>{t('Missing')}</Text>
                      <Text style={styles.missingText}>{missing.join(', ')}</Text>
                    </View>
                  ) : null}

                  {platform === 'youtube' ? (
                    <View style={styles.inlineActions}>
                      <DMButton
                        title={t('Connect YouTube')}
                        onPress={handleConnect}
                        disabled={youtubeLoading}
                      />
                    </View>
                  ) : platform === 'tiktok' ? (
                    <View style={styles.inlineActions}>
                      <DMButton
                        title={t('Connect TikTok')}
                        onPress={handleTikTokConnect}
                        disabled={tiktokLoading}
                      />
                    </View>
                  ) : platform === 'linkedin' ? (
                    <>
                      <View style={styles.oauthPanel}>
                        <Text style={styles.oauthTitle}>{t('Connect through LinkedIn')}</Text>
                        <Text style={styles.oauthText}>
                          {t('Sign in with LinkedIn to grant Dott Media posting access to your LinkedIn account.')}
                        </Text>
                        <DMButton
                          title={isSaving ? t('Opening...') : t('Connect LinkedIn')}
                          onPress={handleLinkedInConnect}
                          disabled={isSaving}
                        />
                      </View>
                      <View style={styles.manualPanel}>
                        <Text style={styles.manualTitle}>{t('Manual fallback')}</Text>
                        {MANUAL_FIELDS[manualPlatform].map(field => (
                          <View key={field.key} style={styles.fieldBlock}>
                            <Text style={styles.label}>{field.label}</Text>
                            <TextInput
                              value={drafts[manualPlatform]?.[field.key] ?? ''}
                              onChangeText={value => updateDraft(manualPlatform, field.key, value)}
                              placeholder={field.placeholder}
                              placeholderTextColor={colors.subtext}
                              style={styles.input}
                              autoCapitalize="none"
                              autoCorrect={false}
                            />
                          </View>
                        ))}
                        <DMButton
                          title={isSaving ? t('Saving...') : t('Save manually')}
                          onPress={() => handleManualSave(manualPlatform)}
                          disabled={isSaving}
                        />
                      </View>
                    </>
                  ) : platform === 'twitter' ? (
                    <>
                      <View style={styles.oauthPanel}>
                        <Text style={styles.oauthTitle}>{t('Connect through X')}</Text>
                        <Text style={styles.oauthText}>
                          {t('Sign in with X to grant Dott Media posting access to your X account.')}
                        </Text>
                        <DMButton
                          title={isSaving ? t('Opening...') : t('Connect X')}
                          onPress={handleTwitterConnect}
                          disabled={isSaving}
                        />
                      </View>
                      <View style={styles.manualPanel}>
                        <Text style={styles.manualTitle}>{t('Manual fallback')}</Text>
                        {MANUAL_FIELDS[manualPlatform].map(field => (
                          <View key={field.key} style={styles.fieldBlock}>
                            <Text style={styles.label}>{field.label}</Text>
                            <TextInput
                              value={drafts[manualPlatform]?.[field.key] ?? ''}
                              onChangeText={value => updateDraft(manualPlatform, field.key, value)}
                              placeholder={field.placeholder}
                              placeholderTextColor={colors.subtext}
                              style={styles.input}
                              autoCapitalize="none"
                              autoCorrect={false}
                            />
                          </View>
                        ))}
                        <DMButton
                          title={isSaving ? t('Saving...') : t('Save manually')}
                          onPress={() => handleManualSave(manualPlatform)}
                          disabled={isSaving}
                        />
                      </View>
                    </>
                  ) : platform === 'facebook' || platform === 'instagram' ? (
                    <>
                      <View style={styles.oauthPanel}>
                        <Text style={styles.oauthTitle}>
                          {platform === 'facebook' ? t('Connect through Meta') : t('Connect through Instagram')}
                        </Text>
                        <Text style={styles.oauthText}>
                          {platform === 'facebook'
                            ? t('Sign in with Meta to choose a Facebook Page and grant Dott Media posting access.')
                            : t('Sign in directly with Instagram to grant Dott Media access to your professional Instagram account.')}
                        </Text>
                        <DMButton
                          title={isSaving ? t('Opening...') : getConnectTitle(platform)}
                          onPress={() => void (platform === 'facebook' ? handleMetaConnect(platform) : handleInstagramConnect())}
                          disabled={isSaving}
                        />
                      </View>
                      <View style={styles.manualPanel}>
                        <Text style={styles.manualTitle}>{t('Manual fallback')}</Text>
                        {MANUAL_FIELDS[manualPlatform].map(field => (
                          <View key={field.key} style={styles.fieldBlock}>
                            <Text style={styles.label}>{field.label}</Text>
                            <TextInput
                              value={drafts[manualPlatform]?.[field.key] ?? ''}
                              onChangeText={value => updateDraft(manualPlatform, field.key, value)}
                              placeholder={field.placeholder}
                              placeholderTextColor={colors.subtext}
                              style={styles.input}
                              autoCapitalize="none"
                              autoCorrect={false}
                            />
                          </View>
                        ))}
                        <DMButton
                          title={isSaving ? t('Saving...') : t('Save manually')}
                          onPress={() => handleManualSave(manualPlatform)}
                          disabled={isSaving}
                        />
                      </View>
                    </>
                  ) : platform === 'threads' ? (
                    <>
                      <View style={styles.oauthPanel}>
                        <Text style={styles.oauthTitle}>{t('Connect through Threads')}</Text>
                        <Text style={styles.oauthText}>
                          {t('Sign in with Threads to grant Dott Media access to publish to your Threads profile.')}
                        </Text>
                        <DMButton
                          title={isSaving ? t('Opening...') : t('Connect Threads')}
                          onPress={handleThreadsConnect}
                          disabled={isSaving}
                        />
                      </View>
                      <View style={styles.manualPanel}>
                        <Text style={styles.manualTitle}>{t('Manual fallback')}</Text>
                        {MANUAL_FIELDS[manualPlatform].map(field => (
                          <View key={field.key} style={styles.fieldBlock}>
                            <Text style={styles.label}>{field.label}</Text>
                            <TextInput
                              value={drafts[manualPlatform]?.[field.key] ?? ''}
                              onChangeText={value => updateDraft(manualPlatform, field.key, value)}
                              placeholder={field.placeholder}
                              placeholderTextColor={colors.subtext}
                              style={styles.input}
                              secureTextEntry={field.key === 'accessToken'}
                              autoCapitalize="none"
                              autoCorrect={false}
                            />
                          </View>
                        ))}
                        <DMButton
                          title={isSaving ? t('Saving...') : t('Save manually')}
                          onPress={() => handleManualSave(manualPlatform)}
                          disabled={isSaving}
                        />
                      </View>
                    </>
                  ) : platform === 'whatsapp' ? (
                    <>
                      <View style={styles.oauthPanel}>
                        <Text style={styles.oauthTitle}>{t('Connect through Meta')}</Text>
                        <Text style={styles.oauthText}>{t('Sign in with Meta, choose your WhatsApp Business Account and phone number, and let Dotti finish the secure Cloud API setup.')}</Text>
                        <DMButton title={isSaving ? t('Opening...') : t('Connect WhatsApp')} onPress={handleWhatsAppConnect} disabled={isSaving} />
                      </View>
                      <View style={styles.manualPanel}>
                        <Text style={styles.manualTitle}>{t('Manual fallback')}</Text>
                        {MANUAL_FIELDS[manualPlatform].map(field => (
                          <View key={field.key} style={styles.fieldBlock}>
                            <Text style={styles.label}>{field.label}</Text>
                            <TextInput value={drafts[manualPlatform]?.[field.key] ?? ''} onChangeText={value => updateDraft(manualPlatform, field.key, value)} placeholder={field.placeholder} placeholderTextColor={colors.subtext} style={styles.input} autoCapitalize="none" autoCorrect={false} />
                          </View>
                        ))}
                        <DMButton title={isSaving ? t('Saving...') : t('Save manually')} onPress={() => handleManualSave(manualPlatform)} disabled={isSaving} />
                      </View>
                    </>
                  ) : (
                    <>
                      {MANUAL_FIELDS[manualPlatform].map(field => (
                        <View key={field.key} style={styles.fieldBlock}>
                          <Text style={styles.label}>{field.label}</Text>
                          <TextInput
                            value={drafts[manualPlatform]?.[field.key] ?? ''}
                            onChangeText={value => updateDraft(manualPlatform, field.key, value)}
                            placeholder={field.placeholder}
                            placeholderTextColor={colors.subtext}
                            style={styles.input}
                            autoCapitalize="none"
                            autoCorrect={false}
                          />
                        </View>
                      ))}
                      <DMButton
                        title={isSaving ? t('Saving...') : t('Save')}
                        onPress={() => handleManualSave(manualPlatform)}
                        disabled={isSaving}
                      />
                    </>
                  )}
                </View>
              ) : null}
            </View>
          );
        })}
      </View>

      {expandedPlatform === 'youtube' && !youtubeConnected ? (
        <>
          <View style={styles.card}>
            <Text style={styles.title}>{t('YouTube Integration Wizard')}</Text>
            <Text style={styles.subtext}>
              {t('Connect YouTube with OAuth credentials and a refresh token stored securely on the server.')}
            </Text>
          </View>

          <View style={styles.card}>
            <Text style={styles.sectionTitle}>{t('Step 1: Create Google OAuth Credentials')}</Text>
            <Text style={styles.subtext}>
              {t('Create OAuth credentials in Google Cloud Console. Paste the redirect URI below into Authorized redirect URIs.')}
            </Text>
            <View style={styles.rowBetween}>
              <Text style={styles.label}>{t('YOUTUBE_CLIENT_ID')}</Text>
              <StatusPill ok={Boolean(youtubeConfig?.clientIdConfigured)} />
            </View>
            <View style={styles.rowBetween}>
              <Text style={styles.label}>{t('YOUTUBE_CLIENT_SECRET')}</Text>
              <StatusPill ok={Boolean(youtubeConfig?.clientSecretConfigured)} />
            </View>
            <Text style={styles.label}>{t('YOUTUBE_REDIRECT_URI')}</Text>
            <TextInput
              value={youtubeConfig?.redirectUri ?? ''}
              editable={false}
              selectTextOnFocus
              style={styles.input}
            />
            <DMButton
              title={youtubeLoading ? t('Refreshing...') : t('Refresh Status')}
              onPress={loadYouTube}
              disabled={youtubeLoading}
            />
          </View>

          <View style={styles.card}>
            <Text style={styles.sectionTitle}>{t('Step 2: Connect')}</Text>
            <Text style={styles.subtext}>
              {t('Start the OAuth flow. You will be asked to consent to YouTube upload access.')}
            </Text>
            <DMButton title={t('Connect YouTube')} onPress={handleConnect} disabled={youtubeLoading} />
            <View style={styles.statusRow}>
              <Text style={styles.label}>{t('Status')}</Text>
              <Text style={styles.statusValue}>
                {youtubeStatus?.connected
                  ? `${youtubeStatus.channelTitle ?? t('Connected')} (${youtubeStatus.channelId ?? 'n/a'})`
                  : t('Not connected')}
              </Text>
            </View>
            {youtubeStatus?.refreshTokenRevealPending ? (
              <DMButton title={t('Reveal Refresh Token (one-time)')} onPress={handleReveal} disabled={youtubeLoading} />
            ) : null}
          </View>

          <View style={styles.card}>
            <Text style={styles.sectionTitle}>{t('Step 3: Token Paste (fallback)')}</Text>
            <Text style={styles.subtext}>
              {t('Paste a refresh token string or JSON payload with refreshToken.')}
            </Text>
            <TextInput
              value={youtubeTokenInput}
              onChangeText={setYouTubeTokenInput}
              placeholder={t('Paste refresh token or JSON')}
              placeholderTextColor={colors.subtext}
              style={styles.input}
              multiline
            />
            <DMButton title={youtubeLoading ? t('Saving...') : t('Save Token')} onPress={handlePasteToken} disabled={youtubeLoading} />
          </View>

          <View style={styles.card}>
            <Text style={styles.sectionTitle}>{t('Step 4: Defaults')}</Text>
            <Text style={styles.subtext}>{t('Choose the default privacy status for uploads.')}</Text>
            <View style={styles.pillRow}>
              {(['private', 'unlisted', 'public'] as const).map(option => (
                <TouchableOpacity
                  key={option}
                  style={[styles.pill, privacyStatus === option && styles.pillActive]}
                  onPress={() => setPrivacyStatus(option)}
                >
                  <Text style={[styles.pillText, privacyStatus === option && styles.pillTextActive]}>
                    {t(option)}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
            <DMButton title={t('Save Defaults')} onPress={handleDefaults} disabled={youtubeLoading} />
          </View>
        </>
      ) : null}

      <TikTokPostComposer visible={showTikTokComposer} onClose={()=>setShowTikTokComposer(false)} orgId={orgId}/>
      {expandedPlatform === 'tiktok' && !tiktokConnected ? (
        <>
          <View style={styles.card}>
            <Text style={styles.title}>{t('TikTok Integration Wizard')}</Text>
            <Text style={styles.subtext}>
              {t('Connect TikTok with OAuth credentials and securely store tokens for posting.')}
            </Text>
          </View>

          <View style={styles.card}>
            <Text style={styles.sectionTitle}>{t('Step 1: Create TikTok App')}</Text>
            <Text style={styles.subtext}>
              {t('Create a TikTok developer app and paste the redirect URI below into Authorized redirect URIs.')}
            </Text>
            <View style={styles.rowBetween}>
              <Text style={styles.label}>{t('TIKTOK_CLIENT_KEY')}</Text>
              <StatusPill ok={Boolean(tiktokConfig?.clientKeyConfigured)} />
            </View>
            <View style={styles.rowBetween}>
              <Text style={styles.label}>{t('TIKTOK_CLIENT_SECRET')}</Text>
              <StatusPill ok={Boolean(tiktokConfig?.clientSecretConfigured)} />
            </View>
            <Text style={styles.label}>{t('TIKTOK_REDIRECT_URI')}</Text>
            <TextInput
              value={tiktokConfig?.redirectUri ?? ''}
              editable={false}
              selectTextOnFocus
              style={styles.input}
            />
            <Text style={styles.label}>{t('Scopes')}</Text>
            <TextInput
              value={(tiktokConfig?.scopes ?? []).join(', ')}
              editable={false}
              selectTextOnFocus
              style={styles.input}
            />
            <DMButton
              title={tiktokLoading ? t('Refreshing...') : t('Refresh Status')}
              onPress={loadTikTok}
              disabled={tiktokLoading}
            />
          </View>

          <View style={styles.card}>
            <Text style={styles.sectionTitle}>{t('Step 2: Connect')}</Text>
            <Text style={styles.subtext}>
              {t('Start the TikTok OAuth flow and grant posting permissions.')}
            </Text>
            <DMButton title={t('Connect TikTok')} onPress={handleTikTokConnect} disabled={tiktokLoading} />
            <View style={styles.statusRow}>
              <Text style={styles.label}>{t('Status')}</Text>
              <Text style={styles.statusValue}>
                {tiktokStatus?.connected
                  ? `${t('Connected')} (${tiktokStatus.openId ?? 'n/a'})`
                  : t('Not connected')}
              </Text>
            </View>
            {tiktokStatus?.refreshTokenRevealPending ? (
              <DMButton title={t('Reveal Refresh Token (one-time)')} onPress={handleTikTokReveal} disabled={tiktokLoading} />
            ) : null}
          </View>

          <View style={styles.card}>
            <Text style={styles.sectionTitle}>{t('Step 3: Token Paste (fallback)')}</Text>
            <Text style={styles.subtext}>
              {t('Paste a TikTok access token or JSON payload with access_token/refresh_token.')}
            </Text>
            <TextInput
              value={tiktokTokenInput}
              onChangeText={setTikTokTokenInput}
              placeholder={t('Paste access token or JSON')}
              placeholderTextColor={colors.subtext}
              style={styles.input}
              multiline
            />
            <DMButton
              title={tiktokLoading ? t('Saving...') : t('Save Token')}
              onPress={handleTikTokPaste}
              disabled={tiktokLoading}
            />
          </View>
        </>
      ) : null}

      <Modal
        transparent
        visible={showRevealModal}
        animationType="fade"
        onRequestClose={() => setShowRevealModal(false)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.sectionTitle}>{t('Refresh Token (one-time)')}</Text>
            <Text style={styles.subtext}>
              {t('Store this token securely. It will not be shown again after closing this modal.')}
            </Text>
            <TextInput value={revealToken ?? ''} editable={false} style={styles.input} multiline />
            <DMButton title={t('Copy')} onPress={copyToken} />
            <DMButton title={t('Close')} onPress={() => setShowRevealModal(false)} />
          </View>
        </View>
      </Modal>

      <Modal
        transparent
        visible={showTikTokRevealModal}
        animationType="fade"
        onRequestClose={() => setShowTikTokRevealModal(false)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.sectionTitle}>{t('TikTok Refresh Token (one-time)')}</Text>
            <Text style={styles.subtext}>
              {t('Store this token securely. It will not be shown again after closing this modal.')}
            </Text>
            <TextInput value={tiktokRevealToken ?? ''} editable={false} style={styles.input} multiline />
            <DMButton title={t('Copy')} onPress={copyTikTokToken} />
            <DMButton title={t('Close')} onPress={() => setShowTikTokRevealModal(false)} />
          </View>
        </View>
      </Modal>
    </ScrollView>
  );
};

const StatusPill: React.FC<{ ok: boolean }> = ({ ok }) => (
  <View style={[styles.statusPill, ok ? styles.statusPillOk : styles.statusPillWarn]}>
    <Text style={styles.statusPillText}>{ok ? 'Configured' : 'Missing'}</Text>
  </View>
);

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  content: { padding: 20 },
  card: {
    backgroundColor: colors.backgroundAlt,
    borderRadius: 16,
    padding: 16,
    borderWidth: 1,
    borderColor: colors.border,
  },
  integrationsGrid: {
    gap: 12,
    marginBottom: 16,
  },
  integrationNotice: {
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    marginBottom: 14,
  },
  integrationNoticeSuccess: {
    backgroundColor: '#173524',
    borderColor: '#2f8f58',
  },
  integrationNoticeError: {
    backgroundColor: '#3a2020',
    borderColor: '#a84a4a',
  },
  noticeHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 12,
  },
  noticeTitle: {
    color: colors.text,
    fontSize: 14,
    fontWeight: '700',
    flex: 1,
  },
  noticeToggle: {
    color: colors.accent,
    fontSize: 12,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  noticeMessage: {
    color: colors.text,
    marginTop: 8,
    lineHeight: 19,
  },
  integrationCard: {
    backgroundColor: colors.backgroundAlt,
    borderRadius: 18,
    padding: 16,
    borderWidth: 1,
    borderColor: colors.border,
  },
  integrationHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: 12,
  },
  integrationInfo: {
    flex: 1,
    minWidth: 0,
  },
  platformTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 6,
  },
  platformIcon: {
    width: 34,
    height: 34,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.18,
    shadowRadius: 5,
    shadowOffset: { width: 0, height: 2 },
    elevation: 2,
  },
  integrationTitle: {
    color: colors.text,
    fontSize: 18,
    fontWeight: '700',
  },
  headerButton: {
    alignSelf: 'flex-start',
  },
  integrationStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  statusLabel: {
    color: colors.subtext,
    fontSize: 12,
    textTransform: 'uppercase',
    letterSpacing: 0.6,
  },
  connectionPill: {
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  connectionPillOn: {
    backgroundColor: '#1f3d2b',
  },
  connectionPillOff: {
    backgroundColor: '#3d2a1f',
  },
  connectionPillText: {
    color: colors.text,
    fontSize: 12,
    fontWeight: '600',
  },
  connectedAccountLabel: {
    color: '#8ee6ad',
    fontSize: 12,
    marginTop: 6,
  },
  integrationBody: {
    marginTop: 12,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  missingPanel: {
    backgroundColor: colors.background,
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: colors.border,
    marginBottom: 12,
  },
  missingLabel: {
    color: colors.subtext,
    fontSize: 11,
    letterSpacing: 1,
    textTransform: 'uppercase',
    marginBottom: 6,
  },
  missingText: {
    color: colors.text,
    fontSize: 13,
  },
  fieldBlock: {
    marginBottom: 12,
  },
  inlineActions: {
    gap: 10,
  },
  oauthPanel: {
    backgroundColor: colors.background,
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: colors.border,
    gap: 8,
  },
  oauthTitle: {
    color: colors.text,
    fontSize: 15,
    fontWeight: '700',
  },
  oauthText: {
    color: colors.subtext,
    lineHeight: 20,
  },
  secondaryAction: {
    marginTop: 4,
    opacity: 0.88,
  },
  manualPanel: {
    marginTop: 14,
    paddingTop: 14,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  manualTitle: {
    color: colors.subtext,
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 0.6,
    marginBottom: 10,
    textTransform: 'uppercase',
  },
  title: { color: colors.text, fontSize: 20, fontWeight: '700', marginBottom: 12 },
  sectionTitle: { color: colors.text, fontSize: 16, fontWeight: '700', marginBottom: 8 },
  label: { color: colors.text, marginBottom: 4 },
  subtext: { color: colors.subtext, marginBottom: 12 },
  input: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 12,
    padding: 12,
    color: colors.text,
    backgroundColor: colors.background,
    marginBottom: 12,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 8,
  },
  statusRow: {
    marginTop: 12,
    marginBottom: 12,
  },
  statusValue: {
    color: colors.subtext,
    marginTop: 4,
  },
  pillRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 12,
  },
  pill: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.border,
  },
  pillActive: {
    borderColor: colors.accent,
    backgroundColor: `${colors.accent}22`,
  },
  pillText: {
    color: colors.subtext,
    fontSize: 12,
    fontWeight: '600',
  },
  pillTextActive: {
    color: colors.accent,
  },
  statusPill: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
  },
  statusPillOk: {
    backgroundColor: '#1f3d2b',
  },
  statusPillWarn: {
    backgroundColor: '#3d2a1f',
  },
  statusPillText: {
    color: colors.text,
    fontSize: 12,
    fontWeight: '600',
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  modalCard: {
    backgroundColor: colors.backgroundAlt,
    borderRadius: 16,
    padding: 20,
    width: '100%',
    borderWidth: 1,
    borderColor: colors.border,
  },
});
