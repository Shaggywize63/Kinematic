/**
 * OAuth hardening: PKCE is S256-only (what the metadata already advertises), and the
 * Google/Outlook/Meta `state` secret never falls back to the known dev string in production.
 */
import crypto from 'crypto';
import { verifyPkce } from '../src/lib/oauth/store';
import { oauthStateSecret } from '../src/lib/oauthState';

describe('verifyPkce', () => {
  const verifier = 'a'.repeat(50);
  const s256 = crypto.createHash('sha256').update(verifier).digest('base64url');

  it('accepts a correct S256 verifier', () => {
    expect(verifyPkce(verifier, s256, 'S256')).toBe(true);
  });
  it('rejects a wrong S256 verifier', () => {
    expect(verifyPkce('b'.repeat(50), s256, 'S256')).toBe(false);
  });
  it('rejects plain, even when verifier === challenge', () => {
    expect(verifyPkce(verifier, verifier, 'plain')).toBe(false);
  });
  it('rejects empty input', () => {
    expect(verifyPkce('', s256, 'S256')).toBe(false);
  });
});

describe('oauthStateSecret', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });

  it('prefers GOOGLE_OAUTH_STATE_SECRET, then DATA_API_JWT_SECRET', () => {
    process.env.GOOGLE_OAUTH_STATE_SECRET = 'g';
    process.env.DATA_API_JWT_SECRET = 'd';
    expect(oauthStateSecret()).toBe('g');
    delete process.env.GOOGLE_OAUTH_STATE_SECRET;
    expect(oauthStateSecret()).toBe('d');
  });
  it('uses the dev fallback outside production', () => {
    delete process.env.GOOGLE_OAUTH_STATE_SECRET;
    delete process.env.DATA_API_JWT_SECRET;
    process.env.NODE_ENV = 'test';
    expect(oauthStateSecret()).toBe('dev-only-secret-replace-me');
  });
  it('throws in production when neither secret is set', () => {
    delete process.env.GOOGLE_OAUTH_STATE_SECRET;
    delete process.env.DATA_API_JWT_SECRET;
    process.env.NODE_ENV = 'production';
    expect(() => oauthStateSecret()).toThrow(/not configured/);
  });
});

describe('POST /oauth/authorize sign-in throttle', () => {
  it('allows 10 tries per (IP, email) in 15 minutes, then answers 429', async () => {
    jest.isolateModules(() => {
      jest.doMock('../src/controllers/oauth.controller', () => ({
        register: (_q: any, r: any) => r.end(), authorize: (_q: any, r: any) => r.end(),
        token: (_q: any, r: any) => r.end(), revoke: (_q: any, r: any) => r.end(),
        authorizeSubmit: (_q: any, r: any) => r.status(200).send('consent page'),
      }));
    });
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const express = require('express');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const request = require('supertest');
    let router: any;
    jest.isolateModules(() => { router = require('../src/routes/oauth.routes').default; });
    const app = express();
    app.use('/oauth', router);
    const post = (email: string) => request(app).post('/oauth/authorize').type('form').send({ email, password: 'x' });
    for (let i = 0; i < 10; i++) expect((await post('a@x.com')).status).toBe(200);
    const blocked = await post('a@x.com');
    expect(blocked.status).toBe(429);
    expect(blocked.text).toMatch(/Too many sign-in attempts/);
    // A different email from the same IP has its own budget.
    expect((await post('b@x.com')).status).toBe(200);
  });
});
