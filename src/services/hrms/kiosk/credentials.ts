// HRMS phase 19: the kiosk's two credentials, and the only place either is hashed or compared.
//
// The browser prototype kept every worker's PIN in clear in localStorage (`pins: Record<id, string>`). That cannot
// move to a server, so neither secret is ever stored:
//
//   * A PIN is four digits a person types at a gate. Four digits is 10,000 guesses, so the defence is the SERVER-SIDE
//     LOCKOUT (engine.ts `checkPin`), and the hash is deliberately slow on top of it: scrypt, salted per PIN.
//     Stored as `s1:<salt hex>:<hash hex>`.
//   * A DEVICE TOKEN is 32 random bytes we generate. There is nothing to guess, so a fast hash is right: SHA-256,
//     stored as `t1:<hex>`. The token is shown ONCE and is not recoverable from the row.
//
// Both comparisons use `timingSafeEqual`, and both accessors refuse a stored value that is not in the expected
// format rather than falling back to a plaintext compare — a column that somehow held digits must FAIL to match, not
// silently authenticate.

import crypto from 'crypto';

// scrypt at these parameters costs a few milliseconds per attempt: unnoticeable at a gate, and 10,000 of them is
// not a quick offline sweep. N must be a power of two.
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };
const PIN_PREFIX = 's1';
const TOKEN_PREFIX = 't1';

/** `s1:<salt>:<hash>` — never the digits. */
export function hashPin(pin: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pin, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `${PIN_PREFIX}:${salt.toString('hex')}:${hash.toString('hex')}`;
}

/**
 * Does this PIN match the stored hash? False for a malformed or missing payload — including one that looks like a
 * plaintext PIN, which must never authenticate.
 */
export function pinMatches(stored: string | null | undefined, pin: string): boolean {
  if (!stored) return false;
  const parts = String(stored).split(':');
  if (parts.length !== 3 || parts[0] !== PIN_PREFIX) return false;
  const [, saltHex, hashHex] = parts as [string, string, string];
  if (!/^[0-9a-f]+$/.test(saltHex) || !/^[0-9a-f]+$/.test(hashHex)) return false;
  const expected = Buffer.from(hashHex, 'hex');
  let actual: Buffer;
  try {
    actual = crypto.scryptSync(pin, Buffer.from(saltHex, 'hex'), expected.length, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  } catch {
    return false;
  }
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

export interface IssuedToken { token: string; hash: string; hint: string }

/**
 * A new device token. The CALLER shows `token` to the admin once and stores only `hash` and `hint`; there is no way
 * back from the row to the token.
 */
export function issueDeviceToken(): IssuedToken {
  const token = crypto.randomBytes(32).toString('base64url');
  return { token, hash: hashDeviceToken(token), hint: token.slice(-4) };
}

export const hashDeviceToken = (token: string): string =>
  `${TOKEN_PREFIX}:${crypto.createHash('sha256').update(token, 'utf8').digest('hex')}`;

/**
 * Compare a presented token against a stored hash in constant time. Used by the device lookup, which finds the row
 * by hash equality — so a token that is not in the table simply matches nothing.
 */
export function tokenMatches(stored: string | null | undefined, token: string): boolean {
  if (!stored || !String(stored).startsWith(`${TOKEN_PREFIX}:`)) return false;
  const a = Buffer.from(String(stored), 'utf8');
  const b = Buffer.from(hashDeviceToken(token), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
