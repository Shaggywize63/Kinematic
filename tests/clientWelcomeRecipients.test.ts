/**
 * Welcome email → chosen recipients + the standing team copy.
 *
 * The button used to send to exactly one address (`clients.email`). It now takes
 * a list the sender picks in the dashboard — the client's admins, plus any
 * address typed in — and every welcome is copied to the Kinematic team mailbox.
 *
 * Both ends matter here, so both are pinned:
 *   - parseWelcomeRecipients is what stands between a posted JSON body and the
 *     mailer, so malformed input must be named rather than silently dropped,
 *     and a duplicate must never turn into two copies of the same email.
 *   - sendClientWelcome must personalise per recipient and must CC the team
 *     mailbox exactly once per welcome, not once per recipient.
 */
import { parseWelcomeRecipients, MAX_WELCOME_RECIPIENTS } from '../src/services/clientEmails.service';

describe('parseWelcomeRecipients', () => {
  it('accepts {email, name} objects and keeps the name for the greeting', () => {
    const { recipients, rejected } = parseWelcomeRecipients([{ email: 'asha@acme.com', name: 'Asha' }]);
    expect(rejected).toEqual([]);
    expect(recipients).toEqual([{ email: 'asha@acme.com', name: 'Asha' }]);
  });

  it('accepts bare strings — a manually typed address has no name', () => {
    const { recipients } = parseWelcomeRecipients(['ops@acme.com']);
    expect(recipients).toEqual([{ email: 'ops@acme.com', name: null }]);
  });

  it('de-duplicates case-insensitively so ticking an admin and typing them sends once', () => {
    const { recipients } = parseWelcomeRecipients([
      { email: 'Asha@Acme.com', name: 'Asha' },
      'asha@acme.com',
    ]);
    expect(recipients).toHaveLength(1);
    expect(recipients[0].name).toBe('Asha');     // the first (named) entry wins
  });

  it('names a malformed address instead of dropping it silently', () => {
    const { recipients, rejected } = parseWelcomeRecipients(['good@acme.com', 'not-an-email', 'a b@acme.com']);
    expect(recipients.map((r) => r.email)).toEqual(['good@acme.com']);
    expect(rejected).toEqual(['not-an-email', 'a b@acme.com']);
  });

  it('trims surrounding whitespace and ignores empty entries', () => {
    const { recipients, rejected } = parseWelcomeRecipients(['  ops@acme.com  ', '', '   ', { email: '' }]);
    expect(recipients).toEqual([{ email: 'ops@acme.com', name: null }]);
    expect(rejected).toEqual([]);
  });

  it('caps the list — this is an onboarding email, not a mailing list', () => {
    const many = Array.from({ length: MAX_WELCOME_RECIPIENTS + 5 }, (_, i) => `user${i}@acme.com`);
    expect(parseWelcomeRecipients(many).recipients).toHaveLength(MAX_WELCOME_RECIPIENTS);
  });

  it('treats a missing / non-array body as "nothing chosen" so the caller can fall back', () => {
    for (const input of [undefined, null, {}, 'ops@acme.com']) {
      expect(parseWelcomeRecipients(input).recipients).toEqual([]);
    }
  });
});

describe('sendClientWelcome', () => {
  const ORG = '11111111-1111-1111-1111-111111111111';
  /** Re-import with a stubbed mailer so each send is captured instead of sent. */
  function load(ccEnv?: string) {
    jest.resetModules();
    if (ccEnv === undefined) delete process.env.WELCOME_CC_EMAIL;
    else process.env.WELCOME_CC_EMAIL = ccEnv;
    const calls: Array<Record<string, any>> = [];
    jest.doMock('../src/services/crm/emails.service', () => ({
      sendEmail: jest.fn(async (input: Record<string, any>) => {
        calls.push(input);
        return { id: 'log-1', tracking_token: 't', status: 'sent', error: null };
      }),
    }));
    const mod = require('../src/services/clientEmails.service');
    return { calls, mod };
  }

  it('sends one personalised email per recipient', async () => {
    const { calls, mod } = load();
    const r = await mod.sendClientWelcome({
      orgId: ORG,
      to: [{ email: 'asha@acme.com', name: 'Asha' }, { email: 'biju@acme.com', name: 'Biju' }],
      data: { clientName: 'Acme', contactName: 'Head Office' },
    });
    expect(calls.map((c) => c.to)).toEqual(['asha@acme.com', 'biju@acme.com']);
    // Each body greets its own recipient, not the client's contact person.
    expect(calls[0].body_text).toContain('Asha');
    expect(calls[1].body_text).toContain('Biju');
    expect(r.sent).toBe(true);
    expect(r.failed).toEqual([]);
  });

  it('CCs the team mailbox exactly once, on the first send only', async () => {
    const { calls, mod } = load();
    await mod.sendClientWelcome({
      orgId: ORG,
      to: [{ email: 'a@acme.com' }, { email: 'b@acme.com' }, { email: 'c@acme.com' }],
      data: { clientName: 'Acme' },
    });
    expect(calls[0].cc).toEqual(['s@kaiyotechnologylabs.com']);
    expect(calls[1].cc).toBeUndefined();
    expect(calls[2].cc).toBeUndefined();
  });

  it('skips the CC when that mailbox is already a recipient', async () => {
    const { calls, mod } = load();
    await mod.sendClientWelcome({
      orgId: ORG,
      to: [{ email: 'S@KaiyoTechnologyLabs.com' }, { email: 'a@acme.com' }],
      data: { clientName: 'Acme' },
    });
    expect(calls.every((c) => c.cc === undefined)).toBe(true);
  });

  it('still accepts a single address — the shape the button posted before the picker', async () => {
    const { calls, mod } = load();
    const r = await mod.sendClientWelcome({
      orgId: ORG, to: 'contact@acme.com',
      data: { clientName: 'Acme', contactName: 'Asha' },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].to).toBe('contact@acme.com');
    expect(r.to).toBe('contact@acme.com');
  });

  it('reports a failed recipient without stopping the rest', async () => {
    jest.resetModules();
    delete process.env.WELCOME_CC_EMAIL;
    jest.doMock('../src/services/crm/emails.service', () => ({
      sendEmail: jest.fn(async (input: Record<string, any>) => (
        input.to === 'bad@acme.com'
          ? { id: 'l', tracking_token: 't', status: 'failed', error: 'bounced' }
          : { id: 'l', tracking_token: 't', status: 'sent', error: null }
      )),
    }));
    const mod = require('../src/services/clientEmails.service');
    const r = await mod.sendClientWelcome({
      orgId: ORG, to: [{ email: 'bad@acme.com' }, { email: 'good@acme.com' }], data: { clientName: 'Acme' },
    });
    expect(r.failed).toEqual(['bad@acme.com']);
    expect(r.sent).toBe(true);                   // the good one still went out
    expect(r.recipients).toHaveLength(2);
  });

  it('honours WELCOME_CC_EMAIL="" so a test environment sends no team copy', async () => {
    const { calls, mod } = load('');
    await mod.sendClientWelcome({ orgId: ORG, to: [{ email: 'a@acme.com' }], data: { clientName: 'Acme' } });
    expect(calls[0].cc).toBeUndefined();
  });
});
