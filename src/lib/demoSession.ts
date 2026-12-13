import { createHmac, timingSafeEqual } from 'crypto';
import { DEMO_USER_ID } from '../utils/demoData';

/**
 * Short-lived signed demo sessions (Dec 2026 audit, finding A18).
 *
 * The public demo used to run on one fixed bearer string that never expired. A demo session is
 * instead an HS256 JWT that lasts DEMO_SESSION_TTL_S. Its key is DERIVED from DATA_API_JWT_SECRET
 * (HMAC with a fixed label), so a demo token can never verify as a real Supabase token.
 * Signed with node:crypto rather than jose: it is a fixed HS256 shape, and jose is ESM-only.
 *
 * DEMO_MODE (production only; outside production everything stays on):
 *   on     - signed sessions AND the legacy fixed token / demo-email elevation (today's behaviour)
 *   signed - signed sessions only; the fixed token and demo-email elevation are refused
 *   unset  - demo login is off
 */
export const DEMO_SESSION_TTL_S = 8 * 60 * 60;
const ISSUER = 'kinematic-demo';
const DEV_FALLBACK = 'dev-only-demo-session-secret';

export function demoSessionsEnabled(): boolean {
  const m = process.env.DEMO_MODE;
  return process.env.NODE_ENV !== 'production' || m === 'on' || m === 'signed';
}

export function legacyDemoEnabled(): boolean {
  return process.env.NODE_ENV !== 'production' || process.env.DEMO_MODE === 'on';
}

function demoKey(): Buffer | null {
  const base = process.env.DATA_API_JWT_SECRET || (process.env.NODE_ENV === 'production' ? '' : DEV_FALLBACK);
  if (!base) return null;
  return createHmac('sha256', base).update('kinematic-demo-session-v1').digest();
}

const b64 = (v: object | Buffer) => (Buffer.isBuffer(v) ? v : Buffer.from(JSON.stringify(v))).toString('base64url');
const HEADER = b64({ alg: 'HS256', typ: 'JWT' });

function signature(key: Buffer, headerAndPayload: string): Buffer {
  return createHmac('sha256', key).update(headerAndPayload).digest();
}

function payloadOf(token: string): Record<string, unknown> | null {
  try { return JSON.parse(Buffer.from(token.split('.')[1] || '', 'base64url').toString('utf8')); } catch { return null; }
}

/** A fresh demo token, or null when demo sessions are off or no key is configured. */
export function mintDemoSession(): { access_token: string; expires_at: number } | null {
  const key = demoKey();
  if (!key || !demoSessionsEnabled()) return null;
  const iat = Math.floor(Date.now() / 1000);
  const expires_at = iat + DEMO_SESSION_TTL_S;
  const body = `${HEADER}.${b64({ typ: 'demo', iss: ISSUER, aud: ISSUER, sub: DEMO_USER_ID, iat, exp: expires_at })}`;
  return { access_token: `${body}.${b64(signature(key, body))}`, expires_at };
}

/** True only for an unexpired demo token signed with our key, while demo sessions are on. */
export function verifyDemoSession(token: string): boolean {
  const key = demoKey();
  if (!key || !demoSessionsEnabled()) return false;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== HEADER) return false;
  const expected = signature(key, `${parts[0]}.${parts[1]}`);
  const given = Buffer.from(parts[2], 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
  const p = payloadOf(token);
  return !!p && p.typ === 'demo' && p.iss === ISSUER && p.aud === ISSUER
    && typeof p.exp === 'number' && p.exp > Math.floor(Date.now() / 1000);
}

/** Unverified shape check, for routing only (never for access decisions). */
export function looksLikeDemoSession(token: string): boolean {
  return payloadOf(token)?.iss === ISSUER;
}
