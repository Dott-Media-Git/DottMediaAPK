import React, { useEffect, useState } from 'react';
import { Linking, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { DMButton } from '@components/DMButton';
import { colors } from '@constants/colors';
import {
  fetchVideoDraftPreview, fetchVideoLoop, generateVideoDraft, reviewVideoDraft, saveVideoLoop,
  type VideoLoopChannel, type VideoLoopResponse, type VideoLoopSettings, type VideoLoopState,
} from '@services/social';

const initialSettings: VideoLoopSettings = {
  brief: 'Create short videos for Dotti AI. Help small businesses follow up with leads, reply to customers, and keep their social channels active.',
  intervalHours: 168,
  monthlyLimit: 4,
  mode: 'review',
  platforms: [],
  enabled: false,
};

const channelLabels: Record<VideoLoopChannel, string> = {
  instagram_reels: 'Instagram Reels', facebook: 'Facebook', linkedin: 'LinkedIn',
};
const cadence = [
  { hours: 24, label: 'Daily' }, { hours: 48, label: 'Every 2 days' }, { hours: 168, label: 'Weekly' },
] as const;
const statusLabels = {
  queued: 'Waiting to start', preparing: 'Writing the script', rendering: 'Rendering on HeyGen',
  ready: 'Ready to review', publishing: 'Sending to the posting queue', scheduled: 'Queued in Posting History',
  failed: 'Needs attention',
};

function Choice({ label, selected, onPress }: { label: string; selected: boolean; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={[styles.choice, selected && styles.selected]}
    >
      <Text style={styles.label}>{label}</Text>
    </Pressable>
  );
}

export function HeyGenVideoLoop() {
  const [server, setServer] = useState<VideoLoopResponse>();
  const [settings, setSettings] = useState(initialSettings);
  const [limit, setLimit] = useState(String(initialSettings.monthlyLimit));
  const [state, setState] = useState<VideoLoopState | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [video, setVideo] = useState<{ id: string; url: string }>();
  const episode = state?.episode;
  const refreshing = state?.settings.enabled || Boolean(episode && ['queued', 'preparing', 'rendering', 'publishing'].includes(episode.status));

  useEffect(() => {
    let active = true;
    void fetchVideoLoop().then(result => {
      if (!active) return;
      setServer(result);
      setState(result.state ?? null);
      if (result.state) {
        setSettings(result.state.settings);
        setLimit(String(result.state.settings.monthlyLimit));
      }
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!refreshing || working || !server?.configured) return;
    let active = true;
    const timer = setInterval(() => {
      void fetchVideoLoop().then(result => {
        if (active) {
          setServer(result);
          setState(result.state ?? null);
        }
      }).catch(() => undefined);
    }, 8_000);
    return () => { active = false; clearInterval(timer); };
  }, [refreshing, working, server?.configured]);

  if (!server?.available) return null;

  const perform = (task: () => Promise<void>) => {
    setWorking(true);
    setError('');
    void task().catch(failure => setError(failure instanceof Error ? failure.message : 'Try again shortly.'))
      .finally(() => setWorking(false));
  };

  const save = async (enabled = state?.settings.enabled ?? false) => {
    const monthlyLimit = Number(limit);
    if (!Number.isInteger(monthlyLimit) || monthlyLimit < 1 || monthlyLimit > 12) {
      throw new Error('Choose a monthly limit between 1 and 12 videos.');
    }
    const result = await saveVideoLoop({ ...settings, monthlyLimit, enabled });
    setState(result.state);
    return result;
  };

  const canGenerate = !working && (!episode || episode.status === 'scheduled' || episode.status === 'failed');
  const hasPreview = episode && ['ready', 'scheduled'].includes(episode.status);
  const availableChannels = server.platforms ?? [];
  const visibleChannels = Array.from(new Set([...availableChannels, ...settings.platforms]));
  const month = new Date().toISOString().slice(0, 7);
  const attempts = state?.period === month ? state.used : 0;
  const limitReached = Boolean(state && attempts >= state.settings.monthlyLimit);

  return (
    <View style={styles.card}>
      <Text style={styles.heading}>HeyGen Video Loop</Text>
      {!server.configured ? (
        <Text style={styles.note}>Dotti is waiting for its HeyGen server connection.</Text>
      ) : (
        <>
          <Text style={styles.note}>A fresh script and a 12-second vertical video each run.</Text>
          <Text style={styles.label}>Video brief</Text>
          <TextInput
            accessibilityLabel="Video brief"
            style={[styles.input, styles.brief]}
            value={settings.brief}
            multiline
            onChangeText={brief => setSettings(current => ({ ...current, brief }))}
            maxLength={2400}
          />
          <Text style={styles.label}>Generate a new video</Text>
          <View style={styles.row}>
            {cadence.map(entry => (
              <Choice key={entry.hours} label={entry.label} selected={settings.intervalHours === entry.hours}
                onPress={() => setSettings(current => ({ ...current, intervalHours: entry.hours }))} />
            ))}
          </View>
          <Text style={styles.label}>Monthly render limit</Text>
          <TextInput accessibilityLabel="Monthly video limit" style={[styles.input, styles.limit]} keyboardType="number-pad"
            maxLength={2} value={limit} onChangeText={setLimit} />
          <View style={styles.row}>
            <Choice label="Review first" selected={settings.mode === 'review'}
              onPress={() => setSettings(current => ({ ...current, mode: 'review' }))} />
            <Choice label="Publish automatically" selected={settings.mode === 'automatic'}
              onPress={() => setSettings(current => ({ ...current, mode: 'automatic' }))} />
          </View>
          <Text style={styles.label}>Connected channels</Text>
          <View style={styles.row}>
            {visibleChannels.map(channel => (
              <Choice key={channel} label={`${channelLabels[channel]} · ${availableChannels.includes(channel) ? server.channelLabels?.[channel] || 'Connected' : 'Disconnected'}`}
                selected={settings.platforms.includes(channel)}
                onPress={() => setSettings(current => ({
                  ...current, platforms: current.platforms.includes(channel)
                    ? current.platforms.filter(item => item !== channel) : [...current.platforms, channel],
                }))} />
            ))}
          </View>
          {!server.platforms?.length && <Text style={styles.note}>Drafts are available while Dotti verifies your publishing accounts.</Text>}
          <Text style={styles.note}>TikTok videos go through creator review in Social Integrations.</Text>
          <View style={styles.row}>
            <DMButton size="compact" title="Save settings" disabled={working} onPress={() => perform(async () => { await save(); })} />
            <DMButton size="compact" title="Generate draft" disabled={!canGenerate || limitReached} onPress={() => perform(async () => {
              await save();
              setState((await generateVideoDraft()).state);
            })} />
            <DMButton size="compact" title={state?.settings.enabled ? 'Pause loop' : 'Start loop'} disabled={working}
              onPress={() => perform(async () => {
                if (state?.settings.enabled) setState((await saveVideoLoop({ ...state.settings, enabled: false })).state);
                else await save(true);
              })} />
          </View>
          {limitReached && <Text style={styles.note}>Monthly render limit reached.</Text>}
          {state?.settings.enabled && state.nextRun && !limitReached && episode?.status !== 'ready' && <Text style={styles.note}>
            Next run {new Date(state.nextRun).toLocaleString('en-UG', { timeZone: 'Africa/Kampala', dateStyle: 'medium', timeStyle: 'short' })} EAT
          </Text>}
          {episode && (
            <View style={styles.episode}>
              <Text style={styles.label}>{episode.title || 'Current video'}</Text>
              <Text style={styles.note}>{statusLabels[episode.status]}</Text>
              {episode.script && <Text style={styles.note}>{episode.script}</Text>}
              {episode.caption && <Text style={styles.note}>{episode.caption}</Text>}
              {episode.error && <Text style={styles.error}>{episode.error}</Text>}
              {Platform.OS === 'web' && video && video.id === episode.id && React.createElement('video', {
                src: video.url, controls: true, playsInline: true, style: { maxWidth: '100%', maxHeight: 420, borderRadius: 12 },
              })}
              <View style={styles.row}>
                {hasPreview && <DMButton size="compact" title="Preview video" disabled={working}
                  onPress={() => perform(async () => {
                    const { url } = await fetchVideoDraftPreview(episode.id);
                    if (Platform.OS === 'web') setVideo({ id: episode.id, url });
                    else await Linking.openURL(url);
                  })} />}
                {episode.status === 'ready' && <>
                  <DMButton size="compact" title="Queue for posting" disabled={working || !settings.platforms.length}
                    onPress={() => perform(async () => {
                      await save();
                      setState((await reviewVideoDraft(episode.id, 'publish')).state);
                    })} />
                  <DMButton size="compact" title="Discard draft" disabled={working}
                    onPress={() => perform(async () => { setState((await reviewVideoDraft(episode.id, 'discard')).state); })} />
                </>}
              </View>
            </View>
          )}
          {error ? <Text style={styles.error} accessibilityRole="alert">{error}</Text> : null}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { width: '100%', maxWidth: 840, alignSelf: 'center', backgroundColor: colors.surface, borderRadius: 18, borderWidth: 1, borderColor: colors.border, padding: 18, gap: 12 },
  heading: { color: colors.text, fontSize: 21, fontWeight: '700' },
  label: { color: colors.text, fontSize: 14, fontWeight: '600' },
  note: { color: colors.subtext, lineHeight: 20 },
  error: { color: '#f87171', lineHeight: 20 },
  input: { borderWidth: 1, borderColor: colors.border, borderRadius: 12, padding: 10, color: colors.text },
  brief: { minHeight: 78, textAlignVertical: 'top' },
  limit: { width: 76 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  choice: { borderWidth: 1, borderColor: colors.border, borderRadius: 12, paddingVertical: 8, paddingHorizontal: 10 },
  selected: { borderColor: colors.accent },
  episode: { borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 12, gap: 8 },
});
