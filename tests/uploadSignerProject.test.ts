/**
 * Signed uploads must name the stack the object was actually written to.
 *
 * `supabaseAdmin` resolves per request, so a Kinematic-tenant upload writes to
 * the Kinematic stack — but the URL handed back was built from
 * `process.env.DATA_API_URL`, which is always the DEFAULT (Tata) stack. Every
 * cheque, POD, return, offer and order-copy photo a Kinematic-tenant rep took
 * therefore came back as a URL on a stack that does not hold the bytes, and
 * `isOurUploadUrl` then rejected the very URL we had just issued.
 *
 * The host check is also widened to every name a stack answers on, because the
 * public hostnames were renamed in Dec 2026 and a row written before the rename
 * keeps the old one (see docs/SUPABASE_DEPENDENCY.md).
 */

const ENV_KEYS = [
  'DATA_API_URL', 'DATA_API_ANON_KEY', 'DATA_API_SERVICE_ROLE_KEY', 'DATA_API_ALT_HOSTS',
  'DATA_API_STORAGE_BUCKET',
  'KINEMATIC_DATA_API_URL', 'KINEMATIC_DATA_API_ANON_KEY', 'KINEMATIC_DATA_API_SERVICE_ROLE_KEY',
  'KINEMATIC_DATA_API_ALT_HOSTS',
] as const;

const saved: Record<string, string | undefined> = {};

const createSignedUploadUrl = jest.fn(async (path: string) => ({
  data: { signedUrl: `https://signed.example/${path}?token=t`, token: 'tok' },
  error: null,
}));
jest.mock('../src/lib/supabase', () => ({
  supabaseAdmin: { storage: { from: () => ({ createSignedUploadUrl: (p: string) => createSignedUploadUrl(p) }) } },
}));

beforeAll(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.DATA_API_URL = 'https://dataapi.kinematicapp.com';
  process.env.DATA_API_ANON_KEY = 'anon-default';
  process.env.DATA_API_SERVICE_ROLE_KEY = 'service-default';
  process.env.DATA_API_ALT_HOSTS = 'dataapi-tata.kinematicapp.com, supabase-tata.kinematicapp.com';
  process.env.DATA_API_STORAGE_BUCKET = 'distribution';
  process.env.KINEMATIC_DATA_API_URL = 'https://dataapi-kinematic.kinematicapp.com';
  process.env.KINEMATIC_DATA_API_ANON_KEY = 'anon-kinematic';
  process.env.KINEMATIC_DATA_API_SERVICE_ROLE_KEY = 'service-kinematic';
  process.env.KINEMATIC_DATA_API_ALT_HOSTS = 'supabase-kinematic.kinematicapp.com';
  jest.resetModules();
});

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  jest.resetModules();
});

// Required after the env is in place: the project registry is built at load.
/* eslint-disable @typescript-eslint/no-var-requires */
const signer = () => require('../src/utils/upload-signer') as typeof import('../src/utils/upload-signer');
const projects = () => require('../src/lib/projects') as typeof import('../src/lib/projects');
/* eslint-enable @typescript-eslint/no-var-requires */

const ORG = '4e2b3517-c1ca-44d8-ac17-ebec68e1af1d';
const pub = (host: string, kind: string, org = ORG) =>
  `https://${host}/storage/v1/object/public/distribution/org/${org}/distribution/${kind}/a.jpg`;

describe('signUpload names the stack the object went to', () => {
  it('hands back a Kinematic URL for a Kinematic-tenant upload', async () => {
    const out = await projects().runWithProject('kinematic', () => signer().signUpload(ORG, 'scheme', 'jpg'));
    expect(out.public_url.startsWith('https://dataapi-kinematic.kinematicapp.com/')).toBe(true);
    expect(out.public_url).toContain(`/public/distribution/org/${ORG}/distribution/scheme/`);
  });

  it('leaves the default (Tata) tenant on its own host, as before', async () => {
    const out = await projects().runWithProject('default', () => signer().signUpload(ORG, 'order_copy', 'jpg'));
    expect(out.public_url.startsWith('https://dataapi.kinematicapp.com/')).toBe(true);
  });

  /** The round trip is the point: what we issue, we must accept back. */
  it('issues a URL that its own validator accepts', async () => {
    await projects().runWithProject('kinematic', async () => {
      const out = await signer().signUpload(ORG, 'scheme', 'jpg');
      expect(signer().isOurUploadUrl(out.public_url, ORG, 'scheme')).toBe(true);
    });
  });
});

describe('isOurUploadUrl', () => {
  it('accepts the current host of the project the request is on', () => {
    projects().runWithProject('kinematic', () => {
      expect(signer().isOurUploadUrl(pub('dataapi-kinematic.kinematicapp.com', 'scheme'), ORG, 'scheme')).toBe(true);
    });
  });

  it('accepts a name the stack was renamed away from, so old rows keep working', () => {
    projects().runWithProject('kinematic', () => {
      expect(signer().isOurUploadUrl(pub('supabase-kinematic.kinematicapp.com', 'cheque'), ORG, 'cheque')).toBe(true);
    });
    projects().runWithProject('default', () => {
      expect(signer().isOurUploadUrl(pub('supabase-tata.kinematicapp.com', 'pod'), ORG, 'pod')).toBe(true);
      expect(signer().isOurUploadUrl(pub('dataapi-tata.kinematicapp.com', 'pod'), ORG, 'pod')).toBe(true);
    });
  });

  it('refuses a host nobody owns, which is the whole point of the check', () => {
    projects().runWithProject('kinematic', () => {
      expect(signer().isOurUploadUrl(pub('evil.example.com', 'scheme'), ORG, 'scheme')).toBe(false);
    });
  });

  /** A crafted host cannot smuggle the expected prefix past the check. */
  it('refuses a URL whose path only looks right in its query string', () => {
    projects().runWithProject('kinematic', () => {
      const url = `https://evil.example.com/x?u=https://dataapi-kinematic.kinematicapp.com/storage/v1/object/public/distribution/org/${ORG}/distribution/scheme/a.jpg`;
      expect(signer().isOurUploadUrl(url, ORG, 'scheme')).toBe(false);
    });
  });

  it('refuses another org and another kind', () => {
    projects().runWithProject('kinematic', () => {
      const other = '00000000-0000-4000-8000-000000000000';
      expect(signer().isOurUploadUrl(pub('dataapi-kinematic.kinematicapp.com', 'scheme', other), ORG, 'scheme')).toBe(false);
      expect(signer().isOurUploadUrl(pub('dataapi-kinematic.kinematicapp.com', 'cheque'), ORG, 'scheme')).toBe(false);
    });
  });

  it('refuses rubbish rather than throwing on it', () => {
    projects().runWithProject('kinematic', () => {
      expect(signer().isOurUploadUrl('', ORG)).toBe(false);
      expect(signer().isOurUploadUrl('not a url', ORG)).toBe(false);
      expect(signer().isOurUploadUrl('javascript:alert(1)', ORG)).toBe(false);
      expect(signer().isOurUploadUrl(undefined as unknown as string, ORG)).toBe(false);
    });
  });

  /** One tenant must not be able to vouch for a URL on another's stack. */
  it('does not accept the other project\'s host', () => {
    projects().runWithProject('kinematic', () => {
      expect(signer().isOurUploadUrl(pub('dataapi.kinematicapp.com', 'scheme'), ORG, 'scheme')).toBe(false);
    });
  });
});
