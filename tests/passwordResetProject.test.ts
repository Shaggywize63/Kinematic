/**
 * Self-service password reset must run against the tenant that owns the email.
 *
 * `/auth/forgot-password` and `/auth/reset-password` are PUBLIC — no project
 * header, no bearer token — so `withProject` falls through to
 * `fallbackProjectKey()`, which in production is ALWAYS the Tata `default`
 * project. Every reset for every tenant therefore asked Tata's GoTrue. For a
 * Kinematic-tenant user that answers "User with this email not found",
 * `requestReset` swallows it to avoid leaking account existence, and the
 * caller is still told a link was sent: no email, no error, nothing to act on.
 * Production logged it 114 times in a fortnight (real KOF accounts among them)
 * before anyone traced it.
 *
 * The second half failed the same way: a recovery token is only valid against
 * the GoTrue that minted it, so checking a Kinematic token against Tata reads
 * as "Token has expired or is invalid" — which is what users hit after an
 * ADMIN-triggered reset, because that path runs authenticated (project taken
 * from the bearer token) and so did send a working link.
 *
 * These tests pin both halves to the owning project. They fail against the
 * unfixed service, which always used the default one.
 */
process.env.DATA_API_URL = 'http://default.test';
process.env.DATA_API_ANON_KEY = 'd-anon';
process.env.DATA_API_SERVICE_ROLE_KEY = 'd-service';
process.env.KINEMATIC_DATA_API_URL = 'http://kinematic.test';
process.env.KINEMATIC_DATA_API_ANON_KEY = 'k-anon';
process.env.KINEMATIC_DATA_API_SERVICE_ROLE_KEY = 'k-service';
process.env.NODE_ENV = 'production'; // so fallbackProjectKey() is 'default', as in prod

/** Which project URL holds each email's `users` row. */
const owners: Record<string, string> = {};
/** generateLink calls, as [projectUrl, email]. */
const generateLinkCalls: Array<[string, string]> = [];
/** verifyOtp calls, as [projectUrl, email]. */
const verifyOtpCalls: Array<[string, string]> = [];

jest.mock('@supabase/supabase-js', () => ({
  createClient: (url: string) => ({
    from: () => {
      const q: any = {
        select: () => q,
        eq: (_c: string, v: string) => { q.email = v; return q; },
        ilike: (_c: string, v: string) => { q.email = v; return q; },
        limit: () => q,
        abortSignal: () => q,
        update: () => q,
        maybeSingle: async () => ({
          data: owners[q.email] === url ? { id: 'u-1', org_id: 'org-1', is_active: true } : null,
          error: null,
        }),
        single: async () => ({ data: null, error: null }),
      };
      return q;
    },
    auth: {
      admin: {
        generateLink: async ({ email }: { email: string }) => {
          generateLinkCalls.push([url, email]);
          // GoTrue only knows the email on the stack that owns it.
          if (owners[email] !== url) {
            return { data: null, error: { message: 'User with this email not found' } };
          }
          return { data: { properties: { email_otp: 'otp-123' } }, error: null };
        },
        updateUserById: async () => ({ data: null, error: null }),
      },
      verifyOtp: async ({ email }: { email: string }) => {
        verifyOtpCalls.push([url, email]);
        if (owners[email] !== url) {
          return { data: null, error: { message: 'Token has expired or is invalid' } };
        }
        return { data: { user: { id: 'u-1', email } }, error: null };
      },
      signInWithPassword: async ({ email }: { email: string }) => ({
        data: { session: { access_token: 'a', refresh_token: 'r', expires_at: 1 }, user: { id: 'u-1', email } },
        error: null,
      }),
    },
  }),
}));

const sent: Array<{ to: string; org_id: string }> = [];
jest.mock('../src/services/crm/emails.service', () => ({
  sendEmail: async (args: { to: string; org_id: string }) => { sent.push(args); return { id: 'e-1' }; },
}));

import { requestReset, verifyAndReset } from '../src/services/auth/passwordReset.service';
import { clearEmailProjectCache } from '../src/lib/projects';

const KIN = 'http://kinematic.test';
const DEF = 'http://default.test';
const KIN_USER = 'md@kof.coop';          // a real Kinematic-tenant account
const TATA_USER = 'rep@tata.example';     // a default-tenant account
const NOBODY = 'rtofan72@gamil.com';      // a user's typo — genuinely unknown

beforeEach(() => {
  generateLinkCalls.length = 0;
  verifyOtpCalls.length = 0;
  sent.length = 0;
  for (const k of Object.keys(owners)) delete owners[k];
  clearEmailProjectCache();
});

describe('requestReset routes to the project that owns the email', () => {
  it('mints the link on the Kinematic stack for a Kinematic account, and sends the email', async () => {
    owners[KIN_USER] = KIN;
    await requestReset(KIN_USER);

    // The whole point: the link is generated where the account lives.
    expect(generateLinkCalls).toContainEqual([KIN, KIN_USER]);
    expect(sent.map((s) => s.to)).toEqual([KIN_USER]);
  });

  it('never mints a Kinematic account on the default stack', async () => {
    owners[KIN_USER] = KIN;
    await requestReset(KIN_USER);
    // Against the unfixed service this was the ONLY call made, and it failed.
    expect(generateLinkCalls).not.toContainEqual([DEF, KIN_USER]);
  });

  it('still works for a default-tenant account (Tata routing unchanged)', async () => {
    owners[TATA_USER] = DEF;
    await requestReset(TATA_USER);
    expect(generateLinkCalls).toContainEqual([DEF, TATA_USER]);
    expect(sent.map((s) => s.to)).toEqual([TATA_USER]);
  });

  it('is case- and whitespace-insensitive, so a typed-in address still routes', async () => {
    owners[KIN_USER] = KIN;
    await requestReset('  MD@KOF.Coop  ');
    expect(generateLinkCalls).toContainEqual([KIN, KIN_USER]);
    expect(sent.map((s) => s.to)).toEqual([KIN_USER]);
  });

  it('sends nothing for an unknown address, and does not throw', async () => {
    // Anti-enumeration: the controller answers 200 either way, so a wordlist
    // cannot tell a real address from a typo.
    await expect(requestReset(NOBODY)).resolves.toBeUndefined();
    expect(sent).toEqual([]);
  });

  it('tags the email with the org from the owning project, not a zero UUID', async () => {
    owners[KIN_USER] = KIN;
    await requestReset(KIN_USER);
    expect(sent[0].org_id).toBe('org-1');
  });
});

describe('verifyAndReset checks the token on the stack that minted it', () => {
  it('accepts a Kinematic account\'s token', async () => {
    owners[KIN_USER] = KIN;
    const r = await verifyAndReset(KIN_USER, 'otp-123', 'newpassword');
    expect(verifyOtpCalls).toContainEqual([KIN, KIN_USER]);
    expect(r.success).toBe(true);
  });

  it('does not check a Kinematic token against the default stack', async () => {
    owners[KIN_USER] = KIN;
    await verifyAndReset(KIN_USER, 'otp-123', 'newpassword');
    // This mismatch is what surfaced to users as "Reset link is invalid or has expired".
    expect(verifyOtpCalls).not.toContainEqual([DEF, KIN_USER]);
  });

  it('still refuses a genuinely bad token rather than letting anyone through', async () => {
    owners[KIN_USER] = KIN;
    const r = await verifyAndReset(NOBODY, 'otp-123', 'newpassword');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/invalid or has expired/i);
  });

  it('keeps rejecting a short password before touching any project', async () => {
    owners[KIN_USER] = KIN;
    const r = await verifyAndReset(KIN_USER, 'otp-123', 'abc');
    expect(r.success).toBe(false);
    expect(verifyOtpCalls).toEqual([]);
  });
});
