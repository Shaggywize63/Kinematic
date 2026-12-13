import request from 'supertest';
import { createHmac } from 'crypto';
import { mintDemoSession, verifyDemoSession, demoSessionsEnabled, legacyDemoEnabled, looksLikeDemoSession } from '../src/lib/demoSession';

jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock } = require('./helpers/supabaseMock');
  const m = createSupabaseMock();
  return { supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});
// eslint-disable-next-line @typescript-eslint/no-var-requires
import app from '../src/app';

// Hand-built HS256 token, for forging / expiring cases.
function jwt(secret: Buffer | string, payload: object) {
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc(payload)}`;
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}
const demoClaims = (exp = Math.floor(Date.now() / 1000) + 3600) => ({ typ: 'demo', iss: 'kinematic-demo', aud: 'kinematic-demo', exp });

function withEnv(env: Record<string, string | undefined>, fn: () => unknown) {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) { saved[k] = process.env[k]; if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  const restore = () => { for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } };
  try { const r = fn(); if (r instanceof Promise) return r.finally(restore); restore(); return r; } catch (e) { restore(); throw e; }
}

describe('DEMO_MODE in production', () => {
  it.each([
    ['on', true, true],
    ['signed', true, false],
    [undefined, false, false],
    ['off', false, false],
  ])('DEMO_MODE=%s -> signed %s, legacy %s', (mode, signed, legacy) => {
    withEnv({ NODE_ENV: 'production', DEMO_MODE: mode as string | undefined }, () => {
      expect(demoSessionsEnabled()).toBe(signed);
      expect(legacyDemoEnabled()).toBe(legacy);
    });
  });

  it('mints nothing in production without a signing secret', () =>
    withEnv({ NODE_ENV: 'production', DEMO_MODE: 'signed', DATA_API_JWT_SECRET: undefined }, async () => {
      expect(mintDemoSession()).toBeNull();
    }));

  it('a token minted while on stops working once demo mode is off', () =>
    withEnv({ NODE_ENV: 'production', DEMO_MODE: 'signed', DATA_API_JWT_SECRET: 'prod-secret' }, async () => {
      const s = mintDemoSession();
      expect(verifyDemoSession(s!.access_token)).toBe(true);
      process.env.DEMO_MODE = 'off';
      expect(verifyDemoSession(s!.access_token)).toBe(false);
    }));
});

describe('demo session tokens', () => {
  it('expire after about 8 hours', async () => {
    const s = mintDemoSession();
    const left = s!.expires_at - Math.floor(Date.now() / 1000);
    expect(left).toBeGreaterThan(8 * 3600 - 5);
    expect(left).toBeLessThanOrEqual(8 * 3600);
    expect(looksLikeDemoSession(s!.access_token)).toBe(true);
  });

  it('reject a tampered token', async () => {
    const s = mintDemoSession();
    const [h, p] = s!.access_token.split('.');
    expect(verifyDemoSession(`${h}.${p}.AAAA`)).toBe(false);
  });

  it('reject a token signed with the raw project secret (it is not the derived key)', () =>
    withEnv({ DATA_API_JWT_SECRET: 'raw-secret' }, async () => {
      const t = jwt('raw-secret', demoClaims());
      expect(verifyDemoSession(t)).toBe(false);
    }));

  it('reject an expired token', () =>
    withEnv({ DATA_API_JWT_SECRET: 'k' }, async () => {
      const key = createHmac('sha256', 'k').update('kinematic-demo-session-v1').digest();
      expect(verifyDemoSession(jwt(key, demoClaims()))).toBe(true);
      const t = jwt(key, demoClaims(Math.floor(Date.now() / 1000) - 60));
      expect(verifyDemoSession(t)).toBe(false);
    }));
});

describe('POST /api/v1/auth/demo-session', () => {
  it('issues a token the API accepts as the demo account', async () => {
    const res = await request(app).post('/api/v1/auth/demo-session');
    expect(res.status).toBe(200);
    expect(res.body.data.user.email).toBe('demo@kinematic.com');
    const list = await request(app).get('/api/v1/crm/leads').set('Authorization', `Bearer ${res.body.data.access_token}`);
    expect(list.status).toBe(200);
    expect(list.body.success).toBe(true);
  });

  it('a forged demo-looking token is refused', async () => {
    const t = jwt('guess', demoClaims());
    const res = await request(app).get('/api/v1/crm/leads').set('Authorization', `Bearer ${t}`);
    // It falls through to normal token verification, which the jose stub can't do here (503); in prod it is a 401.
    expect([401, 503]).toContain(res.status);
  });

  it('the demo login via /auth/login now returns a signed token', async () => {
    const res = await request(app).post('/api/v1/auth/login').send({ email: 'demo@kinematic.com', password: 'Demo@1234' });
    expect(res.status).toBe(200);
    expect(looksLikeDemoSession(res.body.data.access_token)).toBe(true);
  });

  it('the legacy fixed token still works while DEMO_MODE allows it', async () => {
    const res = await request(app).get('/api/v1/crm/leads').set('Authorization', 'Bearer demo-token-jwt-placeholder');
    expect(res.status).toBe(200);
  });
});
