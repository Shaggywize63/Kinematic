/**
 * Gateway-host -> project resolution.
 *
 * `media.controller` reads the host out of a STORED object URL to decide which
 * project's storage to sign that object against. Stored rows keep whatever host
 * was current when they were written, and the default stack has been renamed
 * twice (`supabase-tata` -> `dataapi-tata` -> the client-neutral `dataapi`), so
 * all three names have to resolve back to it. If they stop doing so the hint
 * goes missing silently: signing still works by probing every project, which is
 * exactly why a regression here would otherwise go unnoticed.
 */

const ENV_KEYS = [
  'DATA_API_URL', 'DATA_API_ANON_KEY', 'DATA_API_SERVICE_ROLE_KEY', 'DATA_API_ALT_HOSTS',
  'KINEMATIC_DATA_API_URL', 'KINEMATIC_DATA_API_ANON_KEY', 'KINEMATIC_DATA_API_SERVICE_ROLE_KEY',
  'KINEMATIC_DATA_API_ALT_HOSTS',
] as const;

const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];

  process.env.DATA_API_URL = 'https://dataapi.kinematicapp.com';
  process.env.DATA_API_ANON_KEY = 'anon-default';
  process.env.DATA_API_SERVICE_ROLE_KEY = 'service-default';
  // The two names the default stack answered on before it was renamed.
  process.env.DATA_API_ALT_HOSTS = 'dataapi-tata.kinematicapp.com, supabase-tata.kinematicapp.com';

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

// Required after the env is in place: the registry is built at module load.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const projects = () => require('../src/lib/projects') as typeof import('../src/lib/projects');

describe('projectKeyForHost', () => {
  it('maps the default stack\'s current, neutral name to it', () => {
    expect(projects().projectKeyForHost('dataapi.kinematicapp.com')).toBe('default');
  });

  it('still maps both names the default stack was renamed away from', () => {
    // A selfie row written before either rename must keep pointing at the stack
    // that physically holds the bytes.
    expect(projects().projectKeyForHost('dataapi-tata.kinematicapp.com')).toBe('default');
    expect(projects().projectKeyForHost('supabase-tata.kinematicapp.com')).toBe('default');
  });

  it('keeps the two stacks apart', () => {
    expect(projects().projectKeyForHost('dataapi-kinematic.kinematicapp.com')).toBe('kinematic');
    expect(projects().projectKeyForHost('supabase-kinematic.kinematicapp.com')).toBe('kinematic');
  });

  it('is case-insensitive and tolerates surrounding whitespace', () => {
    expect(projects().projectKeyForHost('  DataAPI-Tata.KinematicApp.com  ')).toBe('default');
  });

  it('claims nothing for an unknown host, rather than guessing a project', () => {
    // The caller falls back to probing every project; a wrong confident answer
    // would send the lookup to a stack that does not hold the object.
    expect(projects().projectKeyForHost('evil.example.com')).toBeUndefined();
    expect(projects().projectKeyForHost('')).toBeUndefined();
    expect(projects().projectKeyForHost(undefined)).toBeUndefined();
    expect(projects().projectKeyForHost(null)).toBeUndefined();
  });

  it('lists the current name first, then the older ones', () => {
    expect(projects().projectHosts('default')).toEqual([
      'dataapi.kinematicapp.com',
      'dataapi-tata.kinematicapp.com',
      'supabase-tata.kinematicapp.com',
    ]);
  });

  it('never reports a host twice when an alias repeats the configured URL', () => {
    expect(projects().projectHosts('kinematic')).toEqual([
      'dataapi-kinematic.kinematicapp.com',
      'supabase-kinematic.kinematicapp.com',
    ]);
  });
});
