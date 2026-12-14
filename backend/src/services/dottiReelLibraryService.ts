import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { SocialAccounts } from '../packages/services/socialPostingService.js';
import { selectConfiguredMedia } from './configuredMediaSelection.js';

export const DOTTI_INSTAGRAM_ID = '17841448754415534';
export const DOTTI_INSTAGRAM_USERNAME = 'dotti.ai';
const manifestSchema = z.object({
  items: z.array(z.object({
    filename: z.string().regex(/^[a-z0-9][a-z0-9-]{0,100}\.mp4$/),
    title: z.string().trim().min(1).max(100),
    caption: z.string().trim().min(1).max(2200),
  })).min(1).max(150),
});

export type DottiReel = { url: string; caption: string; title: string };
const configuredLibrary = () => process.env.DOTTI_REEL_LIBRARY?.trim() ?? '';

export function usesDottiReelLibrary(userId: string) {
  const owner = process.env.DOTTI_REEL_OWNER_ID?.trim();
  return Boolean(owner && userId === owner && /^dotti-reels-\d{4}-\d{2}$/.test(configuredLibrary()));
}

export async function getDottiReelLibrary(): Promise<DottiReel[]> {
  const origin = new URL(process.env.SUPABASE_URL ?? '');
  const bucket = process.env.SUPABASE_MEDIA_BUCKET?.trim() || 'dott-campaign';
  const library = configuredLibrary();
  if (origin.protocol !== 'https:' || !/^[a-z0-9]+\.supabase\.co$/.test(origin.hostname) ||
      origin.username || origin.password || origin.port || !/^[a-z0-9_-]+$/i.test(bucket) ||
      !/^dotti-reels-\d{4}-\d{2}$/.test(library)) {
    throw new Error('Dotti Reel library configuration is invalid.');
  }
  const base = `${origin.origin}/storage/v1/object/public/${bucket}/app-uploads/videos/${library}/`;
  const manifest = await readFile(new URL(`../data/${library}.json`, import.meta.url), 'utf8');
  return parseDottiLibrary(base, JSON.parse(manifest));
}

export function parseDottiLibrary(base: string, manifest: unknown): DottiReel[] {
  const { items } = manifestSchema.parse(manifest);
  if (new Set(items.map(item => item.filename)).size !== items.length) {
    throw new Error('Dotti Reel library contains duplicate files.');
  }
  return items.map(({ filename, title, caption }) => ({ url: base + filename, title, caption }));
}

export function selectDottiLibraryReel(
  library: DottiReel[], existing: string[], cursor: number, recent: Set<string>,
) {
  const selected = selectConfiguredMedia([...library.map(item => item.url), ...existing], cursor, recent);
  if (!selected) return {};
  const source = library.find(item => item.url === selected.url);
  return { videoUrl: selected.url, nextCursor: selected.nextCursor, title: source?.title, caption: source?.caption };
}

export async function verifyDottiInstagramAccount(): Promise<NonNullable<SocialAccounts['instagram']>> {
  const requestedVersion = process.env.META_GRAPH_VERSION ?? '';
  const graphVersion = /^v\d+\.\d+$/.test(requestedVersion) ? requestedVersion : 'v23.0';
  const credentials = new Set([
    process.env.DOTT_MAIN_INSTAGRAM_ACCESS_TOKEN?.trim(),
    process.env.DOTT_MAIN_FACEBOOK_PAGE_TOKEN?.trim(),
  ].filter(Boolean) as string[]);
  for (const accessToken of credentials) {
    const response = await fetch(
      `https://graph.facebook.com/${graphVersion}/${DOTTI_INSTAGRAM_ID}?fields=id,username`,
      { headers: { Authorization: `Bearer ${accessToken}` }, redirect: 'error', signal: AbortSignal.timeout(8_000) },
    ).catch(() => null);
    if (!response?.ok) continue;
    const identity = await response.json().catch(() => null);
    if (identity?.id === DOTTI_INSTAGRAM_ID && identity?.username === DOTTI_INSTAGRAM_USERNAME) {
      return { accountId: DOTTI_INSTAGRAM_ID, username: DOTTI_INSTAGRAM_USERNAME, accessToken, graphVersion };
    }
  }
  throw new Error('Dotti could not verify its Instagram account.');
}
