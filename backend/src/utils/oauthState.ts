import { createHmac, randomBytes } from 'crypto';
import { config } from '../config';

const STATE_TTL_MS = 60 * 60 * 1000;

type StatePayload = {
  userId: string;
  nonce: string;
  ts: number;
  [key: string]: unknown;
};

const base64UrlEncode = (value: string) =>
  Buffer.from(value, 'utf8').toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');

const base64UrlDecode = (value: string) => {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padding = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + padding, 'base64').toString('utf8');
};

const sign = (payload: string, secret: string) =>
  createHmac('sha256', secret).update(payload).digest('base64url');

export const createSignedState = (userId: string, extra: Record<string, unknown> = {}, secret = config.widget.sharedSecret) => {
  const payload: StatePayload = {
    ...extra,
    userId,
    nonce: randomBytes(16).toString('hex'),
    ts: Date.now(),
  };
  const encoded = base64UrlEncode(JSON.stringify(payload));
  const signature = sign(encoded, secret);
  return `${encoded}.${signature}`;
};

export const verifySignedState = (state: string, secret = config.widget.sharedSecret): StatePayload | null => {
  if (!state || !state.includes('.')) return null;
  const [encoded, signature] = state.split('.');
  if (!encoded || !signature) return null;
  const expected = sign(encoded, secret);
  if (expected !== signature) return null;
  try {
    const payload = JSON.parse(base64UrlDecode(encoded)) as StatePayload;
    if (!payload.userId || !payload.nonce || !payload.ts) return null;
    if (Date.now() - payload.ts > STATE_TTL_MS) return null;
    return payload;
  } catch {
    return null;
  }
};
