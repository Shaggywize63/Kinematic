/**
 * Platform announcements (services/announcements.service.ts): who is on the list, what the message
 * says, and the rules that stop a mistake reaching a customer.
 *
 * The rules this exists to pin:
 *   - a dry run is the DEFAULT, and sends nothing at all;
 *   - only real customer addresses are mailed unless a bucket is asked for by name — our own
 *     @kinematicapp.com logins, the .demo fixtures and the example.com placeholder are each
 *     classified and reported, not quietly mailed and not quietly dropped;
 *   - the admin list is read across EVERY org (the thing the broadcast composer cannot do), with the
 *     role test applied in JS because `users.role` is an enum whose values differ between projects;
 *   - one message per address, even when two logins share it;
 *   - the in-app notice is written with `sent_at` stamped, so the push dispatcher leaves it alone;
 *   - suppression is NOT bypassed, because this is an announcement and not a transactional email.
 */
import {
  classifyEmail, greetingName, listClientAdminRecipients, renderNewDesignEmail, sendNewDesignAnnouncement,
} from '../src/services/announcements.service';

const sendEmail = jest.fn();
jest.mock('../src/services/crm/emails.service', () => ({
  sendEmail: (...args: unknown[]) => sendEmail(...args),
}));

// ── A purpose-built PostgREST double ─────────────────────────────────────────
// Only what this service uses: select with `.not(col,'is',null)`, and insert. `not` is APPLIED rather
// than recorded, because the service relies on it to leave out logins with no client — a double that
// ignored it would pass while production behaved differently.

type Row = Record<string, unknown>;

function makeAdmin(tables: { users: Row[]; clients: Row[] }) {
  const inserted: Record<string, Row[]> = {};
  const client = {
    from(table: string) {
      const chain: Record<string, unknown> = {};
      let rows: Row[] = (tables as unknown as Record<string, Row[]>)[table] ?? [];
      const self = {
        select: () => self,
        not: (col: string, op: string, val: unknown) => {
          if (op === 'is' && val === null) rows = rows.filter((r) => r[col] !== null && r[col] !== undefined);
          return self;
        },
        insert: (payload: Row | Row[]) => {
          const list = Array.isArray(payload) ? payload : [payload];
          inserted[table] = [...(inserted[table] ?? []), ...list];
          return Promise.resolve({ data: list, error: null });
        },
        then: (resolve: (v: { data: Row[]; error: null }) => unknown) => resolve({ data: rows, error: null }),
      };
      Object.assign(chain, self);
      return self;
    },
  };
  return { client: client as never, inserted };
}

const CLIENTS: Row[] = [
  { id: 'c-real', name: 'Allergenix Diagnostic' },
  { id: 'c-demo', name: 'MoiSoi' },
];

const USERS: Row[] = [
  // Two real customer admins at the same client, one of them with a second login on the same address.
  { id: 'u1', org_id: 'o-1', client_id: 'c-real', name: 'Rahul Shah', email: 'rahul@allergenix.in', role: 'client', is_active: true },
  { id: 'u2', org_id: 'o-1', client_id: 'c-real', name: 'Suraj Pathak', email: 'surajpathak@allergenix.in', role: 'admin', is_active: true },
  { id: 'u2b', org_id: 'o-1', client_id: 'c-real', name: 'Suraj (old login)', email: 'surajpathak@allergenix.in', role: 'client', is_active: true },
  // Ours, not a customer's.
  { id: 'u3', org_id: 'o-1', client_id: 'c-real', name: 'Ops', email: 'allergenix@kinematicapp.com', role: 'client', is_active: true },
  // A fixture address, and a placeholder that would bounce.
  { id: 'u4', org_id: 'o-2', client_id: 'c-demo', name: 'Demo', email: 'admin@moisoi.demo', role: 'client', is_active: true },
  { id: 'u5', org_id: 'o-2', client_id: 'c-demo', name: 'Gomant', email: 'gomant.admin@example.com', role: 'admin', is_active: true },
  // Left out: not an admin role, switched off, no client, no usable address.
  { id: 'u6', org_id: 'o-1', client_id: 'c-real', name: 'A rep', email: 'rep@allergenix.in', role: 'field_executive', is_active: true },
  { id: 'u7', org_id: 'o-1', client_id: 'c-real', name: 'Gone', email: 'gone@allergenix.in', role: 'client', is_active: false },
  { id: 'u8', org_id: 'o-1', client_id: null, name: 'Internal admin', email: 'ops@kinematicapp.com', role: 'admin', is_active: true },
  { id: 'u9', org_id: 'o-1', client_id: 'c-real', name: 'No mail', email: '', role: 'client', is_active: true },
];

beforeEach(() => { sendEmail.mockReset(); sendEmail.mockResolvedValue({ status: 'sent', error: null }); });

// ── classification ───────────────────────────────────────────────────────────

describe('classifyEmail', () => {
  test('a customer domain is a customer', () => {
    expect(classifyEmail('rahul@allergenix.in')).toBe('customer');
    expect(classifyEmail('takahito.tanifuji@transcosmos.com')).toBe('customer');
    expect(classifyEmail('someone@gmail.com')).toBe('customer');
  });

  test('our own mailboxes are internal', () => {
    expect(classifyEmail('vanrakshak@kinematicapp.com')).toBe('internal');
    expect(classifyEmail('S@KinematicApp.com')).toBe('internal');
    expect(classifyEmail('s@kaiyotechnologylabs.com')).toBe('internal');
  });

  test('reserved and fixture addresses are placeholders', () => {
    expect(classifyEmail('admin@moisoi.demo')).toBe('placeholder');
    expect(classifyEmail('gomant.admin@example.com')).toBe('placeholder');
    expect(classifyEmail('x@thing.test')).toBe('placeholder');
    expect(classifyEmail('x@thing.invalid')).toBe('placeholder');
    expect(classifyEmail('')).toBe('placeholder');
    expect(classifyEmail(null)).toBe('placeholder');
  });

  test('judges the DOMAIN, so a customer with "demo" in their name is still a customer', () => {
    expect(classifyEmail('demo.account@solarseeds.co.in')).toBe('customer');
    expect(classifyEmail('tally.demo@realcompany.com')).toBe('customer');
  });
});

// ── the list ─────────────────────────────────────────────────────────────────

describe('listClientAdminRecipients', () => {
  test('every client admin, across orgs, with their client and their bucket', async () => {
    const { client } = makeAdmin({ users: USERS, clients: CLIENTS });
    const list = await listClientAdminRecipients(client);
    const emails = list.map((r) => r.email);

    expect(emails).toEqual([
      // sorted by client, then address
      'rahul@allergenix.in', 'surajpathak@allergenix.in', 'allergenix@kinematicapp.com',
      'admin@moisoi.demo', 'gomant.admin@example.com',
    ].sort((a, b) => {
      const c = (e: string) => (e.includes('allergenix') ? 'Allergenix Diagnostic' : 'MoiSoi');
      return c(a).localeCompare(c(b)) || a.localeCompare(b);
    }));

    expect(list.find((r) => r.email === 'rahul@allergenix.in')).toMatchObject({
      clientName: 'Allergenix Diagnostic', orgId: 'o-1', role: 'client', kind: 'customer',
    });
    expect(list.find((r) => r.email === 'allergenix@kinematicapp.com')!.kind).toBe('internal');
    expect(list.find((r) => r.email === 'admin@moisoi.demo')!.kind).toBe('placeholder');
  });

  test('one message per address, however many logins share it', async () => {
    const { client } = makeAdmin({ users: USERS, clients: CLIENTS });
    const list = await listClientAdminRecipients(client);
    expect(list.filter((r) => r.email === 'surajpathak@allergenix.in')).toHaveLength(1);
  });

  test('leaves out non-admin roles, switched-off logins, logins with no client, and empty addresses', async () => {
    const { client } = makeAdmin({ users: USERS, clients: CLIENTS });
    const emails = (await listClientAdminRecipients(client)).map((r) => r.email);
    expect(emails).not.toContain('rep@allergenix.in');     // field executive
    expect(emails).not.toContain('gone@allergenix.in');    // is_active false
    expect(emails).not.toContain('ops@kinematicapp.com');  // no client_id — one of ours, not a client's admin
    expect(emails.some((e) => e === '')).toBe(false);
  });

  test('a client whose name is missing still gets a readable one', async () => {
    const { client } = makeAdmin({
      users: [{ id: 'x', org_id: 'o', client_id: 'c-unknown', name: 'A', email: 'a@b.com', role: 'client', is_active: true }],
      clients: [],
    });
    expect((await listClientAdminRecipients(client))[0]!.clientName).toBe('your workspace');
  });
});

// ── the message ──────────────────────────────────────────────────────────────

describe('greetingName', () => {
  // Every case below is a REAL `users.name` from the Kinematic tenant's client admins.
  test('greets a person by their given name', () => {
    expect(greetingName('Rahul Nikam', 'Allergenix Diagnostic')).toBe('Rahul');
    expect(greetingName('Takahito Tanifuji', 'Konica Minolta')).toBe('Takahito');
    expect(greetingName('Mitali', 'Aadinath Peripherals & Consumables')).toBe('Mitali');
    expect(greetingName('Vijay C', 'Bahwancy')).toBe('Vijay');
  });

  test('falls back to "there" when the name field holds the COMPANY', () => {
    expect(greetingName('Quick Pure Foods and Beverage Pvt Ltd', 'Quick Pure Foods and Beverage Pvt Ltd')).toBe('there');
    expect(greetingName('EFocus Admin', 'EFocus Instruments')).toBe('there');
    expect(greetingName('Agrisynx Admin', 'Agrisynx Corporation pvt ltd')).toBe('there');
  });

  test('falls back to "there" when it holds a ROLE', () => {
    expect(greetingName('Agni-admin', 'Spark and Ray')).toBe('there');
    expect(greetingName('Quick Pure Admin', 'Quick Pure Foods and Beverage Pvt Ltd')).toBe('there');
    expect(greetingName('admin', 'Bright Kid Mont')).toBe('there');
    expect(greetingName('Support Team', 'Anyone')).toBe('there');
  });

  test('falls back on anything that is not a name at all', () => {
    expect(greetingName('', 'X')).toBe('there');
    expect(greetingName(null)).toBe('there');
    expect(greetingName('   ')).toBe('there');
    expect(greetingName('A', 'X')).toBe('there');               // one letter reads as an initial
    expect(greetingName('user1234', 'X')).toBe('there');        // digits
    expect(greetingName('x'.repeat(40), 'X')).toBe('there');
  });

  test('keeps the marks real names carry', () => {
    expect(greetingName("O'Brien Smith")).toBe("O'Brien");
    expect(greetingName('Jean-Luc Picard')).toBe('Jean-Luc');
    expect(greetingName('José Álvarez')).toBe('José');
    expect(greetingName('अनुराग दत्ता')).toBe('अनुराग');
  });

  test('the email uses it, so no customer is greeted by their own company name', () => {
    const { html, text } = renderNewDesignEmail({
      recipientName: 'Quick Pure Foods and Beverage Pvt Ltd',
      clientName: 'Quick Pure Foods and Beverage Pvt Ltd',
    });
    expect(html).toContain('Hello there');
    expect(html).not.toContain('Hello Quick');
    expect(text).toContain('Hello there');
  });
});

describe('renderNewDesignEmail', () => {
  test('says what it is, how to switch back, and links to the tour', () => {
    const { subject, html, text } = renderNewDesignEmail({ recipientName: 'Rahul Shah' });
    expect(subject).toBe('Your Kinematic dashboard has a new look');
    expect(html).toContain('Hello Rahul');                       // first name only
    expect(html).toContain('tour=new-design');
    expect(html).toContain('Classic');
    expect(html).toMatch(/switch/i);
    // Every change the tour walks through is named in the email too.
    for (const bit of ['A calmer surface', 'Icons drawn for Kinematic', 'Recent updates, rebuilt']) {
      expect(html).toContain(bit);
    }
    // ...and the plain-text part is a real alternative, not a stub.
    expect(text).toContain('tour=new-design');
    expect(text).toContain('Classic / New switch');
    expect(text.length).toBeGreaterThan(400);
  });

  test('is readable with no name at all', () => {
    const { html } = renderNewDesignEmail();
    expect(html).toContain('Hello there');
  });

  test('escapes what it is given', () => {
    const { html } = renderNewDesignEmail({ recipientName: '<script>x</script>', clientName: 'A & B <b>' });
    expect(html).not.toContain('<script>');
    expect(html).toContain('A &amp; B');
  });

  test('tells people the mobile apps are unchanged, because they are', () => {
    const { html, text } = renderNewDesignEmail();
    expect(html).toMatch(/Android|iOS/);
    expect(text).toMatch(/Android|iOS/);
  });
});

// ── sending ──────────────────────────────────────────────────────────────────

describe('sendNewDesignAnnouncement', () => {
  test('is dry by DEFAULT: counts every bucket and sends nothing', async () => {
    const { client, inserted } = makeAdmin({ users: USERS, clients: CLIENTS });
    const report = await sendNewDesignAnnouncement({ admin: client });

    expect(report.dryRun).toBe(true);
    expect(report.counts).toMatchObject({ customer: 2, internal: 1, placeholder: 2, total: 5, selected: 2 });
    expect(report.included).toEqual(['customer']);
    expect(report.results).toEqual([]);
    expect(sendEmail).not.toHaveBeenCalled();
    expect(inserted.notifications).toBeUndefined();
    // The dry run names everyone, so the operator can see who is in each bucket before deciding.
    expect(report.recipients).toHaveLength(5);
    expect(report.recipients.filter((r) => r.kind === 'internal')[0]!.email).toBe('allergenix@kinematicapp.com');
  });

  test('a real send reaches the customers only, and writes each of them an in-app notice', async () => {
    const { client, inserted } = makeAdmin({ users: USERS, clients: CLIENTS });
    const report = await sendNewDesignAnnouncement({ admin: client, dryRun: false, actorUserId: 'op-1' });

    expect(report.dryRun).toBe(false);
    expect(sendEmail).toHaveBeenCalledTimes(2);
    const to = sendEmail.mock.calls.map((c) => (c[0] as { to: string }).to).sort();
    expect(to).toEqual(['rahul@allergenix.in', 'surajpathak@allergenix.in']);
    expect(report.results.every((r) => r.emailStatus === 'sent' && r.inApp)).toBe(true);

    expect(inserted.notifications).toHaveLength(2);
    const n = inserted.notifications![0] as Record<string, unknown>;
    expect(n.type).toBe('general');                 // the enum value every tenant DB has
    expect(n.sent_at).toBeTruthy();                 // stamped: this is not a push
    expect(n.is_read).toBe(false);
    expect((n.data as { kind: string }).kind).toBe('product_update');
    expect(String(n.body)).toContain('Classic');
  });

  test('does not bypass suppression, and does not track links', async () => {
    const { client } = makeAdmin({ users: USERS, clients: CLIENTS });
    await sendNewDesignAnnouncement({ admin: client, dryRun: false });
    const arg = sendEmail.mock.calls[0]![0] as Record<string, unknown>;
    expect(arg.bypass_suppression).toBeUndefined();  // an announcement honours a bounce / unsubscribe
    expect(arg.track_links).toBe(false);             // the sign-in and tour links stay real
    expect(arg.org_id).toBe('o-1');                  // logged in the RECIPIENT's org, not the operator's
  });

  test('a bucket can be asked for by name, and then it is the only one mailed', async () => {
    const { client } = makeAdmin({ users: USERS, clients: CLIENTS });
    const report = await sendNewDesignAnnouncement({ admin: client, dryRun: false, include: ['internal'] });
    expect(report.counts.selected).toBe(1);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect((sendEmail.mock.calls[0]![0] as { to: string }).to).toBe('allergenix@kinematicapp.com');
  });

  test('one channel can be used on its own', async () => {
    const { client, inserted } = makeAdmin({ users: USERS, clients: CLIENTS });
    const report = await sendNewDesignAnnouncement({ admin: client, dryRun: false, channels: { email: false } });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(inserted.notifications).toHaveLength(2);
    expect(report.results.every((r) => r.emailStatus === 'skipped' && r.inApp)).toBe(true);
  });

  test('a failed address is reported as failed and does not stop the rest', async () => {
    const { client } = makeAdmin({ users: USERS, clients: CLIENTS });
    sendEmail
      .mockResolvedValueOnce({ status: 'failed', error: 'suppressed: hard bounce' })
      .mockResolvedValueOnce({ status: 'sent', error: null });
    const report = await sendNewDesignAnnouncement({ admin: client, dryRun: false });
    expect(report.results.map((r) => r.emailStatus).sort()).toEqual(['failed', 'sent']);
    expect(report.results.find((r) => r.emailStatus === 'failed')!.error).toMatch(/hard bounce/);
  });

  test('a project with notifications switched off gets the email only, and is told so', async () => {
    // NOTIFICATIONS_DISABLED_PROJECTS defaults to the Tata `default` project, and the policy is
    // active outside tests — so turn it on here to exercise the real production shape.
    const prev = { policy: process.env.NOTIFICATION_POLICY, disabled: process.env.NOTIFICATIONS_DISABLED_PROJECTS };
    process.env.NOTIFICATION_POLICY = 'on';
    process.env.NOTIFICATIONS_DISABLED_PROJECTS = 'default';
    try {
      const { client, inserted } = makeAdmin({ users: USERS, clients: CLIENTS });
      const report = await sendNewDesignAnnouncement({ admin: client, dryRun: false, project: 'default' });

      expect(report.channels.inApp).toBe(false);           // asked for, and stood down
      expect(report.channels.email).toBe(true);
      expect(inserted.notifications).toBeUndefined();      // nothing written to the bell
      expect(report.notes.join(' ')).toMatch(/switched off/i);
      expect(sendEmail).toHaveBeenCalledTimes(2);          // the email still goes
      expect(report.results.every((r) => r.inApp === false)).toBe(true);
    } finally {
      process.env.NOTIFICATION_POLICY = prev.policy;
      process.env.NOTIFICATIONS_DISABLED_PROJECTS = prev.disabled;
    }
  });

  test('a dry run says it too, so the limitation is known BEFORE sending', async () => {
    const prev = { policy: process.env.NOTIFICATION_POLICY, disabled: process.env.NOTIFICATIONS_DISABLED_PROJECTS };
    process.env.NOTIFICATION_POLICY = 'on';
    process.env.NOTIFICATIONS_DISABLED_PROJECTS = 'default';
    try {
      const { client } = makeAdmin({ users: USERS, clients: CLIENTS });
      const report = await sendNewDesignAnnouncement({ admin: client, project: 'default' });
      expect(report.dryRun).toBe(true);
      expect(report.channels.inApp).toBe(false);
      expect(report.notes.join(' ')).toMatch(/switched off/i);
    } finally {
      process.env.NOTIFICATION_POLICY = prev.policy;
      process.env.NOTIFICATIONS_DISABLED_PROJECTS = prev.disabled;
    }
  });

  test('a thrown mailer error is caught, so one bad address cannot abandon the run', async () => {
    const { client } = makeAdmin({ users: USERS, clients: CLIENTS });
    sendEmail.mockRejectedValueOnce(new Error('provider timeout')).mockResolvedValueOnce({ status: 'sent' });
    const report = await sendNewDesignAnnouncement({ admin: client, dryRun: false });
    expect(report.results).toHaveLength(2);
    expect(report.results.find((r) => r.error === 'provider timeout')).toBeTruthy();
  });
});
