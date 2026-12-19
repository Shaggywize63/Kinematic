/**
 * The consent page's form POSTs to /oauth/authorize, which 302s to the client's
 * redirect_uri. Browsers apply the page's CSP form-action to that redirect, so
 * the page must allow the (registered) redirect origin; nothing else changes.
 */
import express from 'express';
import helmet from 'helmet';
import request from 'supertest';

jest.mock('../src/lib/oauth/store', () => {
  const actual = jest.requireActual('../src/lib/oauth/store');
  return {
    ...actual,
    getClient: jest.fn(async () => ({
      client_id: 'kin_test', name: 'Muse', redirect_uris: ['https://muse.example.com/oauth/callback'],
      allowed_scopes: ['crm:read'], is_confidential: false, is_active: true,
    })),
  };
});

import { helmetConfig } from '../src/middleware/security';
import { authorize } from '../src/controllers/oauth.controller';

function app() {
  const a = express();
  a.use(helmet(helmetConfig));
  a.get('/oauth/authorize', authorize);
  a.get('/other', (_q, r) => { r.send('ok'); });
  return a;
}

const q = {
  client_id: 'kin_test', redirect_uri: 'https://muse.example.com/oauth/callback', response_type: 'code',
  code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', scope: 'crm:read', state: 's',
};

it('consent page allows the registered redirect origin in form-action', async () => {
  const res = await request(app()).get('/oauth/authorize').query(q);
  expect(res.status).toBe(200);
  expect(res.headers['content-security-policy']).toContain("form-action 'self' https://muse.example.com;");
});

it('other routes keep form-action self only', async () => {
  const res = await request(app()).get('/other');
  expect(res.headers['content-security-policy']).toContain("form-action 'self';");
});

it('an unregistered redirect_uri gets no widened CSP', async () => {
  const res = await request(app()).get('/oauth/authorize').query({ ...q, redirect_uri: 'https://evil.example.com/cb' });
  expect(res.status).toBe(400);
  expect(res.headers['content-security-policy']).not.toContain('evil.example.com');
});
