import axios, { AxiosError } from 'axios';
import OpenAI from 'openai';
import { config } from '../config.js';
import { firestore } from '../db/firestore.js';
import { pickFallbackReply, FallbackKind } from './fallbackReplyLibrary.js';
import { resolveBrandIdForClient } from './brandKitService.js';
import { OPENAI_REPLY_TIMEOUT_MS } from '../utils/openaiTimeout.js';
import { consumeUsage, consumeUsageForUserId, resolveBillingScope } from './billing/billingService.js';
import { generateCarmarketDmReply, getCarmarketPublicListings, isCarmarketOwner, type DmHistory, type DmTurn } from './carmarketDmReply.js';
import { supabaseFallbackService } from './supabaseFallbackService.js';
import { DOTT_ENERGY_OWNER_ID, DOTT_ENERGY_INSTAGRAM_ID, DOTT_ENERGY_PAGE_ID, dottEnergyRepliesSince } from './dottEnergyReplyScope.js';
import { generateDottEnergyReply } from './dottEnergyReplyService.js';
import { generateNgogoReply, ngogoRepliesSince, NGOGO_REPLY_INSTAGRAM_ID, NGOGO_REPLY_OWNER_ID, NGOGO_REPLY_PAGE_ID } from './ngogoReplyService.js';

const GRAPH_VERSION = 'v19.0';
const SETTINGS_CACHE_TTL_MS = 5 * 60 * 1000;
const replyPromptCache = new Map<string, { value: string; fetchedAt: number; loaded: boolean }>();
const replyProfileCache = new Map<string, { value: string; fetchedAt: number; loaded: boolean }>();

type Platform = 'instagram' | 'facebook' | 'threads';
type ReplyAccountIdentity = {
  accountId?: string;
  pageId?: string;
  username?: string;
};

const ACCOUNT_REPLY_PROFILES: Array<{ profile: string; accountIds: string[]; pageIds: string[]; usernames: string[] }> = [
  {
    profile: 'auxwellness',
    accountIds: ['17841420336656466', process.env.AUXWELLNESS_THREADS_PROFILE_ID ?? ''].filter(Boolean),
    pageIds: ['1371096759416007'],
    usernames: ['aux_wellness_hub'],
  },
  {
    profile: 'default',
    accountIds: ['17841448754415534', '28808899498698518', process.env.DOTT_MAIN_THREADS_PROFILE_ID ?? ''].filter(Boolean),
    pageIds: ['1120716914467835'],
    usernames: ['dotti_ai', 'dottimedia'],
  },
];

const CLIENT_REPLY_PROFILES: Record<string, string> = {
  ouwaugr76lhdq6ijbtuock9ymv93: 'ngogo',
  cmpzqccgggbhze9dbvtxfmbehp02: 'auxwellness',
  tce1fq1cofgdupoxp23mpumqraz1: 'shecare',
  '80byieiuuknftuvxtuobxmfc7pu1': 'dotthr',
  lvr7p3wzdfm51ds92kacf6s40og2: 'dottenergy',
  '1zvy9nnyxmcfxdpqeyx0bidk7r53': 'bwinbetug',
  acmvetccoithegk5d7edyieamdf3: 'carmarketplace',
  d1ingjlknraqh35m0nmgfw1lvd2: 'staysphere',
  vzdh1dnfflvjly8bbgc26wacmmw2: 'gamers44life',
  x0obafqft0uwzee9ibuyyaeabfo2: 'simplicityhomedecor',
};

// NVIDIA NIM exposes an OpenAI-compatible chat-completions API, so all social
// auto-replies can share the provider selected for the main assistant.
const replyAI = new OpenAI({
  apiKey: config.assistantAI.apiKey,
  baseURL: config.assistantAI.baseURL,
  timeout: OPENAI_REPLY_TIMEOUT_MS,
});
const aiRepliesEnabled = () => {
  if (process.env.AUTO_REPLY_OPENAI_ENABLED === 'false' || process.env.OPENAI_AUTO_REPLY_ENABLED === 'false') return false;
  if (process.env.AUTO_REPLY_AI_ENABLED === 'false') return false;
  const key = config.assistantAI.apiKey?.trim() ?? '';
  return Boolean(key) && !/^sk-(test|example|placeholder)/i.test(key);
};

const buildGraphUrl = (path: string) => `https://graph.facebook.com/${GRAPH_VERSION}/${path}`;
const THREADS_GRAPH_VERSION = process.env.THREADS_GRAPH_VERSION ?? 'v1.0';
const THREADS_GRAPH_BASE_URL = process.env.THREADS_GRAPH_BASE_URL ?? 'https://graph.threads.net';

const formatAxiosError = (error: unknown, label: string) => {
  const err = error as AxiosError;
  const status = err.response?.status;
  const data = err.response?.data;
  return new Error(`${label} failed${status ? ` (${status})` : ''}${data ? `: ${JSON.stringify(data)}` : ''}`);
};

const getAutoReplyPromptOverride = async (userId?: string) => {
  if (!userId) return null;
  const now = Date.now();
  const cached = replyPromptCache.get(userId);
  if (cached?.loaded && now - cached.fetchedAt < SETTINGS_CACHE_TTL_MS) {
    return cached.value || null;
  }
  try {
    const read = firestore.collection('assistant_settings').doc(userId).get();
    const snap = userId === 'ouwaugr76lhdQ6IJbTuoCK9yMV93'
      ? await Promise.race([read, new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(new Error('Reply settings timed out')), 3000);
          timer.unref();
        })])
      : await read;
    const value = (snap.data()?.autoReplyPrompt as string | undefined)?.trim() ?? '';
    replyPromptCache.set(userId, { value: value || '', fetchedAt: now, loaded: true });
    return value || null;
  } catch (error) {
    console.warn('Failed to load auto-reply prompt override', (error as Error).message);
    replyPromptCache.set(userId, { value: '', fetchedAt: now, loaded: true });
    return null;
  }
};

const getIdentityReplyProfile = (identity?: ReplyAccountIdentity) => {
  if (!identity) return null;
  const accountId = identity.accountId?.trim();
  const pageId = identity.pageId?.trim();
  const username = identity.username?.trim().toLowerCase().replace(/^@/, '');
  const match = ACCOUNT_REPLY_PROFILES.find(profile =>
    (accountId && profile.accountIds.includes(accountId)) ||
    (pageId && profile.pageIds.includes(pageId)) ||
    (username && profile.usernames.includes(username)),
  );
  return match?.profile ?? null;
};

const getReplyProfile = async (userId?: string, identity?: ReplyAccountIdentity) => {
  const identityProfile = getIdentityReplyProfile(identity);
  if (identityProfile) return identityProfile;
  if (!userId) return null;
  const userProfile = CLIENT_REPLY_PROFILES[userId.trim().toLowerCase()];
  if (userProfile) return userProfile;
  const now = Date.now();
  const cached = replyProfileCache.get(userId);
  if (cached?.loaded && now - cached.fetchedAt < SETTINGS_CACHE_TTL_MS) {
    return cached.value || null;
  }
  try {
    const snap = await firestore.collection('users').doc(userId).get();
    const data = snap.data() as
      | {
          email?: string;
          socialAccounts?: {
            facebook?: { pageName?: string };
            instagram?: { username?: string };
          };
        }
      | undefined;
    const email = (data?.email as string | undefined)?.toLowerCase().trim() ?? '';
    const brandId = email ? resolveBrandIdForClient(email) : null;
    const socialKey = [
      data?.socialAccounts?.facebook?.pageName,
      data?.socialAccounts?.instagram?.username,
      email,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    const profile =
      brandId === 'bwinbetug'
        ? 'bwinbetug'
        : /carmarket|carmarketug/.test(socialKey)
          ? 'carmarketplace'
          : /staysphere|stay-sphere/.test(socialKey)
            ? 'staysphere'
            : /gamers44life/.test(socialKey)
              ? 'gamers44life'
              : /shecare/.test(socialKey)
                ? 'shecare'
                : /dott human resource|dotthr|dott hr/.test(socialKey)
                  ? 'dotthr'
                  : /dott energy|dottenergy/.test(socialKey)
                    ? 'dottenergy'
              : '';
    replyProfileCache.set(userId, { value: profile, fetchedAt: now, loaded: true });
    return profile || null;
  } catch (error) {
    console.warn('Failed to load reply profile', (error as Error).message);
    replyProfileCache.set(userId, { value: '', fetchedAt: now, loaded: true });
    return null;
  }
};

async function loadDirectMessageTurns(platform: 'instagram' | 'facebook', userId: string, accountId: string | undefined, history: DmHistory) {
  if (history.turns) return history.turns;
  if (!accountId || !history.senderId) return [];
  const rows = await supabaseFallbackService.listRecentDirectMessages(platform, userId, accountId, history.senderId);
  return rows.reverse().flatMap(row => {
    if (row.id === history.storageId) return [];
    const turns: DmTurn[] = [];
    if (row.message) turns.push({ role: 'customer', text: row.message });
    if (row.status === 'sent' && row.reply) turns.push({ role: 'business', text: row.reply.replace(/^Automated reply · /, '') });
    return turns;
  });
}

export async function generateDirectMessageReply(
  message: string,
  platform: 'instagram' | 'facebook',
  userId: string | undefined,
  identity: ReplyAccountIdentity,
  history: DmHistory,
) {
  const accountId = platform === 'facebook' ? identity.pageId : identity.accountId;
  if (userId === NGOGO_REPLY_OWNER_ID && ngogoRepliesSince() &&
      accountId === (platform === 'instagram' ? NGOGO_REPLY_INSTAGRAM_ID : NGOGO_REPLY_PAGE_ID)) {
    const turns = await loadDirectMessageTurns(platform, userId, accountId, history).catch(() => {
      console.warn('[ngogo-replies] Could not load recent DM context', { platform });
      return [];
    });
    const reply = await generateNgogoReply(message, 'message', { turns });
    if (!reply) throw new Error('Ngogo message did not need an automatic reply.');
    return reply;
  }
  if (userId === DOTT_ENERGY_OWNER_ID && dottEnergyRepliesSince() &&
      (platform === 'instagram' ? identity.accountId === DOTT_ENERGY_INSTAGRAM_ID : identity.pageId === DOTT_ENERGY_PAGE_ID)) {
    const reply = await generateDottEnergyReply(message, 'message');
    if (!reply) throw new Error('Dott Energy message did not need an automatic reply.');
    return reply;
  }
  if (!userId || !isCarmarketOwner(userId)) return generateReply(message, platform, userId, 'message', identity);
  const enabled = aiRepliesEnabled();
  const model = process.env.CARMARKET_DM_MODEL?.trim() || (
    config.assistantAI.provider === 'nvidia' ? 'minimaxai/minimax-m3.1-flash' : config.assistantAI.model
  );
  if (!enabled) console.warn('[carmarket-dm] AI provider disabled or unconfigured', { platform });
  return generateCarmarketDmReply(message, {
    readHistory: () => loadDirectMessageTurns(platform, userId, accountId, history),
    loadListings: getCarmarketPublicListings,
    complete: enabled ? async messages => {
      // Use the existing owner-managed billing scope. Its exemption is checked
      // before a Firestore read, so a quota outage cannot delay this reply.
      await consumeUsage(resolveBillingScope(userId), 'aiReplies');
      const completion = await replyAI.chat.completions.create({
        model,
        temperature: 0.45,
        max_tokens: 200,
        messages,
      }, { timeout: 6500, maxRetries: 0 });
      return completion.choices[0]?.message?.content;
    } : undefined,
    onAiFailure: error => console.warn('[carmarket-dm] AI reply unavailable', {
      platform,
      provider: config.assistantAI.provider,
      status: error instanceof OpenAI.APIError ? error.status : undefined,
      type: error instanceof Error ? error.name : undefined,
    }),
  });
}

export async function generateReply(
  message: string,
  platform: Platform,
  userId?: string,
  kind: FallbackKind = 'message',
  identity?: ReplyAccountIdentity,
  options?: { neutralUnknown?: boolean },
) {
  const profile = await getReplyProfile(userId, identity);
  if (profile === 'bwinbetug' && kind === 'comment') {
    return 'Thanks for the support. For more football updates or to place bets, follow the link in the bio.';
  }
  const clientInstructions: Record<string, string> = {
    ngogo: 'You reply for Ngogo Safari Lodge in Uganda. Be warm, concise and helpful. For bookings ask for dates and number of guests. Never invent prices, availability, activities, or contact details, and never promote Dott Media.',
    carmarketplace:
      'You reply for Carmarketug, a car marketplace. Be brief, helpful, and ask for budget, preferred model, location, or viewing details. Do not mention Dott Media or AI Sales Agent.',
    staysphere:
      'You reply for Stay-sphere93, a short-stay and accommodation brand. Be brief, helpful, and ask for dates, guest count, preferred area, budget, or availability. Do not mention Dott Media or AI Sales Agent.',
    gamers44life:
      'You reply for Gamers44life, a gaming community page. Be brief, energetic, and ask about the game, platform, rank, setup, or content ideas. Do not mention Dott Media or AI Sales Agent.',
    simplicityhomedecor:
      'You reply for Simplicity Home Decor. Be warm, concise, and sales-focused. Answer questions about throws, cushions, bedsheets, colours, availability, and delivery without inventing prices or stock. Invite every interested customer to WhatsApp +256 774 055 210 (https://wa.me/256774055210). Never mention Dott Media or AI.',
    shecare:
      'You reply for SheCare Doctor, a private women’s health support account. Be warm, discreet, respectful, and brief. Encourage private DM or WhatsApp for confidential support. Do not give medical instructions, do not judge, and never mention Dott Media or AI.',
    dotthr:
      'You reply for Dott Human Resource. Be professional, warm, and practical. Ask about hiring needs, team size, HR structure, onboarding, policy, or staff-management support. Never mention Dott Media or AI.',
    dottenergy:
      'You reply for Dott Energy, a wind turbine and renewable energy store. Ask for location, power needs, preferred turbine size, battery/inverter setup, and whether they need a turbine, generator, or controller. Promote the store when relevant and never mention Dott Media or AI.',
    auxwellness:
      'You reply for AUX Wellness Hub, a wellness and active-lifestyle store. Be warm, concise, and helpful. Answer questions about back support, warm or cool pain relief, knee stabilizers, gym wear, sizing, availability, and ordering without inventing prices, stock, or medical guarantees. Encourage the customer to message for product guidance and never mention Dott Media or AI.',
  };
  const bwinInstruction =
    kind === 'comment'
      ? 'Reply with exactly: "Thanks for the support. For more football updates or to place bets, follow the link in the bio."'
      : 'Always direct users to the link in bio for full details, fixtures, markets, or support.';
  const baseSystem =
    profile === 'bwinbetug'
      ? `You are our sports team's sports assistant. Reply briefly (1-2 sentences), friendly, and sports-focused. ${bwinInstruction} Platform: ${platform}.`
      : profile && clientInstructions[profile]
        ? `${clientInstructions[profile]} Reply in 1-2 sentences. Platform: ${platform}.`
      : options?.neutralUnknown && !profile
        ? `Reply on behalf of the business to the comment in 1-2 friendly sentences. Do not invent products, prices, contact details, or promote another business. Platform: ${platform}.`
        : `You are Dotti, the Dott Media AI assistant. Reply briefly (1-2 sentences), friendly, and guide them to buy or book the Dott Media AI Sales Agent. Always include a clear CTA like 'Grab the AI Sales Agent' or 'Book a demo'. Platform: ${platform}.`;
  const override = await getAutoReplyPromptOverride(userId);
  const system = override ? `${baseSystem}\nAdditional guidance: ${override}` : baseSystem;
  const fallback = options?.neutralUnknown && !profile
    ? 'Thank you for your comment! We appreciate your interest.'
    : pickFallbackReply({ channel: platform, kind, profile });
  if (!aiRepliesEnabled()) {
    return fallback;
  }
  try {
    if (userId) {
      await consumeUsageForUserId(userId, 'aiReplies', 1);
    }
    const completion = await replyAI.chat.completions.create({
      model: config.assistantAI.model,
      temperature: 0.4,
      max_tokens: 120,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: message.slice(0, 500) },
      ],
    });
    return completion.choices[0]?.message?.content?.trim() || fallback;
  } catch (err) {
    console.error('Social AI generateReply failed', {
      error: (err as Error).message,
      platform,
      provider: config.assistantAI.provider,
    });
    // Return a safe, short fallback so webhook flow continues even if the AI is unavailable
    return fallback;
  }
} 

export async function replyToInstagramComment(commentId: string, message: string, accessToken?: string) {
  const url = buildGraphUrl(`${commentId}/replies`);
  const token = accessToken ?? process.env.INSTAGRAM_ACCESS_TOKEN;
  if (!token) {
    console.warn('INSTAGRAM_ACCESS_TOKEN missing, skipping IG comment reply', { commentId });
    return;
  }
  try {
    await axios.post(url, null, {
      params: {
        message,
        access_token: token,
      },
    });
  } catch (error) {
    throw formatAxiosError(error, 'IG comment reply');
  }
} 

export async function replyToFacebookComment(commentId: string, message: string, pageToken?: string) {
  const url = buildGraphUrl(`${commentId}/comments`);
  const token = pageToken ?? process.env.FACEBOOK_PAGE_TOKEN;
  if (!token) {
    console.warn('FACEBOOK_PAGE_TOKEN missing, skipping FB comment reply', { commentId });
    return;
  }
  try {
    await axios.post(url, null, {
      params: {
        message,
        access_token: token,
      },
    });
  } catch (error) {
    throw formatAxiosError(error, 'FB comment reply');
  }
}

export async function replyToThreadsComment(
  replyToId: string,
  message: string,
  options: { accountId?: string; accessToken?: string; requireReceipt?: boolean } = {},
) {
  const accountId = options.accountId?.trim();
  const token = options.accessToken?.trim();
  if (!accountId || !token) {
    throw new Error('Threads accountId/accessToken missing');
  }
  try {
    const createResp = await axios.post(`${THREADS_GRAPH_BASE_URL}/${THREADS_GRAPH_VERSION}/${accountId}/threads`, null, {
      params: {
        media_type: 'TEXT',
        text: message,
        reply_to_id: replyToId,
        access_token: token,
      },
    });
    const creationId = createResp.data?.id as string | undefined;
    if (!creationId) throw new Error('Threads reply container missing id');
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        const published = await axios.post(`${THREADS_GRAPH_BASE_URL}/${THREADS_GRAPH_VERSION}/${accountId}/threads_publish`, null, {
          params: { creation_id: creationId, access_token: token },
        });
        if (options.requireReceipt && !published.data?.id) throw new Error('Threads did not confirm the reply');
        break;
      } catch (error) {
        const apiError = (error as AxiosError<{ error?: { code?: number; error_subcode?: number } }>).response?.data?.error;
        // Retry only Meta's explicit not-found response for the just-created
        // container. Network errors can be ambiguous and must not be retried.
        if (apiError?.code !== 24 || apiError.error_subcode !== 4279009 || attempt === 5) throw error;
        await new Promise(resolve => setTimeout(resolve, 2500));
      }
    }
  } catch (error) {
    throw formatAxiosError(error, 'Threads comment reply');
  }
}

export async function likeInstagramComment(commentId: string, accessToken?: string) {
  const token = accessToken ?? process.env.INSTAGRAM_ACCESS_TOKEN;
  if (!commentId || !token) return;
  const url = buildGraphUrl(`${commentId}/likes`);
  try {
    await axios.post(url, null, {
      params: { access_token: token },
    });
  } catch (error) {
    throw formatAxiosError(error, 'IG comment like');
  }
}

export async function likeFacebookComment(commentId: string, pageToken?: string) {
  const token = pageToken ?? process.env.FACEBOOK_PAGE_TOKEN;
  if (!commentId || !token) return;
  const url = buildGraphUrl(`${commentId}/likes`);
  try {
    await axios.post(url, null, {
      params: { access_token: token },
    });
  } catch (error) {
    throw formatAxiosError(error, 'FB comment like');
  }
}
export class InstagramDmDeliveryError extends Error {
  constructor(
    readonly httpStatus?: number,
    readonly providerCode?: number,
    readonly providerSubcode?: number,
    readonly traceId?: string,
  ) {
    super('Instagram did not confirm the DM reply.');
  }

  static from(error: unknown) {
    if (error instanceof InstagramDmDeliveryError) return error;
    const response = axios.isAxiosError(error) ? error.response : undefined;
    const provider = response?.data?.error;
    const traceId = typeof provider?.fbtrace_id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(provider.fbtrace_id)
      ? provider.fbtrace_id : undefined;
    return new InstagramDmDeliveryError(
      response?.status,
      typeof provider?.code === 'number' ? provider.code : undefined,
      typeof provider?.error_subcode === 'number' ? provider.error_subcode : undefined,
      traceId,
    );
  }
}

export async function replyToInstagramMessage(
  userId: string,
  message: string,
  options?: { accessToken?: string; igBusinessId?: string; pageId?: string }
) {
  const igBusinessId = options?.igBusinessId ?? process.env.INSTAGRAM_BUSINESS_ID;
  if (!igBusinessId) throw new Error('INSTAGRAM_BUSINESS_ID missing');
  const targetId = options?.pageId ?? igBusinessId;
  const url = `https://graph.facebook.com/v19.0/${targetId}/messages`;
  const token = options?.accessToken ?? process.env.INSTAGRAM_ACCESS_TOKEN;
  if (!token) throw new Error('INSTAGRAM_ACCESS_TOKEN missing');
  try {
    const response = await axios.post<{ message_id?: string }>(
      url,
      {
        recipient: { id: userId },
        message: { text: message },
      },
      { headers: { Authorization: `Bearer ${token}` }, timeout: 15000 },
    );
    if (!response.data?.message_id) throw new InstagramDmDeliveryError(response.status);
  } catch (error) {
    throw InstagramDmDeliveryError.from(error);
  }
}

export async function replyToInstagramLoginMessage(userId: string, message: string, accessToken?: string) {
  const token = accessToken?.trim();
  if (!token) throw new Error('Instagram Login access token missing');
  try {
    const response = await axios.post<{ message_id?: string }>(
      'https://graph.instagram.com/me/messages',
      {
        recipient: { id: userId },
        message: { text: message },
      },
      { headers: { Authorization: `Bearer ${token}` }, timeout: 15000 },
    );
    if (!response.data?.message_id) throw new InstagramDmDeliveryError(response.status);
  } catch (error) {
    throw InstagramDmDeliveryError.from(error);
  }
}

export async function replyToFacebookMessage(userId: string, message: string, pageToken?: string, options?: { requireReceipt?: boolean }) {
  const url = `https://graph.facebook.com/v19.0/me/messages`;
  const token = options?.requireReceipt ? pageToken : (pageToken ?? process.env.FACEBOOK_PAGE_TOKEN);
  if (!token) {
    if (options?.requireReceipt) throw new Error('Messenger page credential unavailable');
    console.warn('FACEBOOK_PAGE_TOKEN missing, skipping FB DM reply', { userId });
    return;
  }
  try {
    const response = await axios.post<{ message_id?: string }>(
      url,
      {
        recipient: { id: userId },
        messaging_type: 'RESPONSE',
        message: { text: message },
      },
      options?.requireReceipt
        ? { headers: { Authorization: `Bearer ${token}` }, timeout: 8000 }
        : { params: { access_token: token } },
    );
    if (options?.requireReceipt && !response.data?.message_id) throw new Error('Messenger send receipt missing');
  } catch (error) {
    throw formatAxiosError(error, 'FB DM reply');
  }
}
