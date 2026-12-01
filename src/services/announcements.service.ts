/**
 * Platform announcements — a message from Kinematic to the people who run our clients' workspaces.
 *
 * WHY THIS EXISTS AT ALL. The admin broadcast composer (POST /notifications/send) cannot do this: it
 * is scoped to `eq('org_id', caller.org_id)`, and our client admins live in twenty different orgs in
 * the Kinematic project. An announcement to "every client admin" is therefore a cross-org read, which
 * only a named platform operator may make (lib/tenantScope → isPlatformOperator).
 *
 * TWO CHANNELS, DIFFERENT RULES, on purpose:
 *
 *  - EMAIL goes through the shared CRM mailer and HONOURS SUPPRESSION. A product announcement is not
 *    a transactional email: if somebody's address has hard-bounced or they have unsubscribed, one
 *    click means one click, and a repeat send to a bounced address costs us the sending reputation of
 *    the whole domain. (The welcome email passes `bypass_suppression` because an operator sends it to
 *    one named person as part of onboarding. This is not that.)
 *  - THE IN-APP NOTICE is written straight into `notifications`, NOT through services/notify.ts. That
 *    helper asks notificationPolicy first, which answers "no" for any kind an org has not switched on
 *    — and an org with no settings row has nothing switched on, so the notice would be dropped for
 *    almost every client with no error anywhere. The existing admin broadcast inserts its rows
 *    directly for the same reason: a policy built for automated alerts (stagnant leads, overdue
 *    tasks) should not silently eat a message a human deliberately sent. `sent_at` is stamped on
 *    insert so the push dispatcher leaves these alone — the bell reads the row regardless, and these
 *    recipients are dashboard users without a device token.
 *
 * WHO IS SKIPPED BY DEFAULT. Three kinds of address are in the admin list but are not customers:
 * our own `@kinematicapp.com` logins (we created one per client), `.demo` fixtures, and at least one
 * `@example.com` placeholder that would bounce. They are classified rather than dropped, so a dry run
 * reports exactly who is in each bucket and the caller decides — but the default sends only to real
 * customer addresses.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { adminClientFor, currentProjectKey, isKnownProject, runWithProject } from '../lib/projects';
import { isProjectDisabled } from './notificationPolicy';
import { isClientAdminRole } from './clientAdmins.service';
import { sendEmail } from './crm/emails.service';
import {
  RED, INK, RULE, STONE, DIM,
  FONT_BODY, FONT_HEAD, FONT_MONO,
  brandBase, button, esc, h1, kiniHero, p, shell,
} from './emailBrand';
import { logger } from '../lib/logger';

/** The Kinematic tenant. Announcements default here: the Tata tenant is a single client with its own stack. */
export const KINEMATIC_PROJECT = 'kinematic';

// ── Who is on the list ───────────────────────────────────────────────────────

export type RecipientClass = 'customer' | 'internal' | 'placeholder';

/** Domains that are ours, not a customer's. A login on one of these is a Kinematic mailbox. */
const INTERNAL_DOMAINS = new Set(['kinematicapp.com', 'kaiyotechnologylabs.com', 'horizontechstudio.com']);

/** Reserved / fixture suffixes that cannot receive mail (RFC 2606 and our own `.demo` seeds). */
const PLACEHOLDER_SUFFIXES = ['.demo', '.test', '.invalid', '.localhost', '.local', '.example'];
const PLACEHOLDER_DOMAINS = new Set(['example.com', 'example.org', 'example.net']);

const domainOf = (email: string): string => {
  const at = email.lastIndexOf('@');
  return at < 0 ? '' : email.slice(at + 1).trim().toLowerCase();
};

/**
 * Which bucket an address falls in. Deterministic and offline — no guessing from the local part, so a
 * real customer who happens to be called `demo.something@theircompany.com` is still a customer.
 */
export function classifyEmail(email: string | null | undefined): RecipientClass {
  const d = domainOf(String(email ?? ''));
  if (!d) return 'placeholder';
  if (INTERNAL_DOMAINS.has(d)) return 'internal';
  if (PLACEHOLDER_DOMAINS.has(d)) return 'placeholder';
  if (PLACEHOLDER_SUFFIXES.some((s) => d.endsWith(s))) return 'placeholder';
  return 'customer';
}

export interface AnnouncementRecipient {
  userId: string;
  orgId: string;
  clientId: string;
  clientName: string;
  name: string | null;
  email: string;
  role: string;
  kind: RecipientClass;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Every client admin in the project: a login bound to a client (`client_id`) whose role is one the
 * clientAdmins service counts as an admin.
 *
 * The role test is done HERE and not as `.in('role', …)`, for the reason clientAdmins.service gives:
 * `users.role` is a Postgres enum whose values differ between projects, and PostgREST rejects the
 * whole query when a filter names a value that project's enum does not have — which would read as
 * "no admins" rather than as an error.
 */
export async function listClientAdminRecipients(
  admin: SupabaseClient = adminClientFor(KINEMATIC_PROJECT),
): Promise<AnnouncementRecipient[]> {
  const [{ data: users, error: uErr }, { data: clients, error: cErr }] = await Promise.all([
    admin.from('users').select('id, org_id, client_id, name, email, role, is_active').not('client_id', 'is', null),
    admin.from('clients').select('id, name'),
  ]);
  if (uErr) throw new Error(`Could not read the client admins: ${uErr.message}`);
  if (cErr) throw new Error(`Could not read the clients: ${cErr.message}`);

  const nameOf = new Map((clients ?? []).map((c: { id: string; name: string | null }) => [c.id, c.name ?? '']));
  const out: AnnouncementRecipient[] = [];
  const seen = new Set<string>();

  for (const u of (users ?? []) as Array<Record<string, unknown>>) {
    if (!isClientAdminRole(u.role)) continue;
    if (u.is_active === false) continue;
    const email = String(u.email ?? '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) continue;
    if (seen.has(email)) continue;            // one message per address, however many logins share it
    seen.add(email);
    out.push({
      userId: String(u.id),
      orgId: String(u.org_id ?? ''),
      clientId: String(u.client_id ?? ''),
      clientName: nameOf.get(String(u.client_id ?? '')) || 'your workspace',
      name: (String(u.name ?? '').trim() || null),
      email,
      role: String(u.role ?? ''),
      kind: classifyEmail(email),
    });
  }
  out.sort((a, b) => a.clientName.localeCompare(b.clientName) || a.email.localeCompare(b.email));
  return out;
}

// ── The message ──────────────────────────────────────────────────────────────

export interface NewDesignEmailData {
  recipientName?: string | null;
  clientName?: string | null;
  /** Where to sign in. Defaults to the dashboard. */
  dashboardUrl?: string;
  /** The same dashboard with the guided tour opened. */
  tourUrl?: string;
}

/** What the tour walks through, so the email and the product say the same four things. */
const CHANGES: Array<{ t: string; d: string }> = [
  { t: 'A calmer surface', d: 'Softer panels, clearer type and more room between things — with every chart, pie and gauge restyled to match, in light mode and dark.' },
  { t: 'Icons drawn for Kinematic', d: 'Every section of the menu has its own glyph, so you find a page by its shape as much as by reading the label.' },
  { t: 'Your figures, in your order', d: 'Drag a tile somewhere else, make the one you care about bigger, and leave it that way. It is saved for you, and Reset puts the page back.' },
  { t: 'Recent updates, rebuilt', d: "On a lead's Timeline: fuller note cards with the time in IST, and one tap to log a note as a call, a visit or a follow-up." },
];

/** Words that mean a role or a mailbox, never a person. */
const NOT_A_NAME = new Set(['admin', 'admins', 'administrator', 'user', 'users', 'team', 'info', 'support', 'office', 'sales', 'hr', 'account', 'accounts', 'owner', 'manager', 'contact', 'test', 'demo']);

/**
 * The first name to greet, or "there".
 *
 * A `users.name` is whatever somebody typed when the login was made, and in real data it is often the
 * COMPANY ("Quick Pure Foods and Beverage Pvt Ltd") or a ROLE ("Agni-admin", "EFocus Admin"). Taking
 * the first word of those gives "Hello Quick" and "Hello Agni-admin" — worse than not greeting at
 * all, because it is visibly machine-made and it is wrong about who the reader is.
 *
 * So a first word is used only when it reads like a given name: letters (with the marks names carry)
 * and nothing else, two to twenty of them, not a role word, and not the start of the client's own
 * name. Anything else falls back to "there", which is never wrong.
 */
export function greetingName(recipientName?: string | null, clientName?: string | null): string {
  const first = String(recipientName ?? '').trim().split(/\s+/)[0] ?? '';
  // `\p{M}` is not optional padding: Indic scripts write vowels as combining marks, so "अनुराग" is
  // letters AND marks. Letters alone would refuse most names written in the scripts our customers
  // actually use, and greet them as "there".
  if (!/^[\p{L}][\p{L}\p{M}'’-]*$/u.test(first)) return 'there';   // digits, dots, "Agni-admin" joins
  if (first.length < 2 || first.length > 20) return 'there';
  const lower = first.toLowerCase();
  if (NOT_A_NAME.has(lower)) return 'there';
  if (lower.includes('admin')) return 'there';
  const client = String(clientName ?? '').trim().toLowerCase();
  if (client && (client === lower || client.startsWith(`${lower} `))) return 'there';
  return first;
}

export function renderNewDesignEmail(d: NewDesignEmailData = {}): { subject: string; html: string; text: string } {
  const base = brandBase();
  const dashboardUrl = d.dashboardUrl || base;
  const tourUrl = d.tourUrl || `${base}/dashboard?tour=new-design`;
  const who = greetingName(d.recipientName, d.clientName);
  const subject = 'Your Kinematic dashboard has a new look';

  const rows = CHANGES.map((c) => `<tr>
      <td valign="top" style="padding:0 0 15px;">
        <div style="font-family:${FONT_HEAD};font-size:15px;font-weight:700;color:${INK};margin:0 0 3px;">${esc(c.t)}</div>
        <div style="font-family:${FONT_BODY};font-size:14px;line-height:1.6;color:${DIM};">${esc(c.d)}</div>
      </td></tr>`).join('');

  const bodyHtml = [
    h1('A new look — and the old one, one click away'),
    kiniHero(`Hello ${esc(who)} — I have been busy. Your dashboard on the web looks rather different today, and
      I would like to show you around. <strong>Nothing has moved out of reach</strong>, and if you prefer things
      the way they were, one switch puts them back.`),
    p(`The new design is now on for everyone on the ${d.clientName ? `${esc(d.clientName)} ` : ''}web dashboard. Sign in and it is there — nothing to install and nothing to pay.`),
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:18px 0 2px;">${rows}</table>`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
        style="margin:8px 0 2px;background:${STONE};border:1px solid ${RULE};border-left:3px solid ${RED};border-radius:10px;">
      <tr><td style="padding:13px 16px;font-family:${FONT_BODY};font-size:14px;line-height:1.6;color:${INK};">
        <strong>Prefer the classic look?</strong> There is a <strong>Classic &#8646; New</strong> switch in the header,
        on the right. Your choice is remembered on that browser, it affects nobody else on your team, and your data is
        exactly the same either way.
      </td></tr></table>`,
    button(tourUrl, 'Open the dashboard and take the tour'),
    p(`<span style="font-family:${FONT_MONO};font-size:12.5px;color:${DIM};">Or sign in as usual at
      <a href="${esc(dashboardUrl)}" style="color:${RED};">${esc(dashboardUrl.replace(/^https?:\/\//, ''))}</a></span>`),
    p(`You can run the tour again whenever you like from <strong>My account &rarr; Appearance</strong>. Nothing changes
      on the Android or iOS apps — this is the web dashboard.`),
  ].join('');

  const html = shell({
    title: subject,
    preheader: 'The new Kinematic dashboard is live on the web — with a switch back to Classic whenever you want it.',
    eyebrow: 'New in Kinematic',
    bodyHtml,
    footerText: "You're receiving this because you manage a Kinematic account. Replies reach a real human on our team.",
  });

  const text = [
    'A new look — and the old one, one click away',
    '',
    `Hello ${who},`,
    '',
    'The new Kinematic design is now on for everyone on the web dashboard. Sign in and it is there.',
    '',
    ...CHANGES.map((c) => `* ${c.t} — ${c.d}`),
    '',
    'Prefer the classic look? There is a Classic / New switch in the header, on the right. Your choice is',
    'remembered on that browser, it affects nobody else on your team, and your data is the same either way.',
    '',
    `Take the tour: ${tourUrl}`,
    `Or sign in as usual: ${dashboardUrl}`,
    '',
    'You can run the tour again any time from My account -> Appearance. Nothing changes on the Android or',
    'iOS apps — this is the web dashboard.',
    '',
    "You're receiving this because you manage a Kinematic account. Replies reach a real human on our team.",
  ].join('\n');

  return { subject, html, text };
}

// ── Sending ──────────────────────────────────────────────────────────────────

export interface SendOutcome { email: string; clientName: string; emailStatus: 'sent' | 'failed' | 'skipped'; error?: string | null; inApp: boolean }

export interface AnnouncementReport {
  project: string;
  dryRun: boolean;
  /** Which buckets were in scope for this run. */
  included: RecipientClass[];
  counts: Record<RecipientClass, number> & { total: number; selected: number };
  /** Everyone found, with their bucket — so a dry run shows exactly who would be written to. */
  recipients: Array<Pick<AnnouncementRecipient, 'email' | 'clientName' | 'role' | 'kind'>>;
  /** Per-recipient result; empty on a dry run. */
  results: SendOutcome[];
  subject: string;
  /** What was ASKED for, and what will actually happen — they differ where a project forbids one. */
  channels: { email: boolean; inApp: boolean };
  /** Anything the caller should know that the counts do not say. Shown on a dry run too. */
  notes: string[];
}

export interface SendAnnouncementOpts {
  /** Nothing is sent and nothing is written; the report says who would get it. Defaults to TRUE. */
  dryRun?: boolean;
  /** Buckets to send to. Defaults to real customer addresses only. */
  include?: RecipientClass[];
  channels?: { email?: boolean; inApp?: boolean };
  /** The operator, recorded on the email log rows. */
  actorUserId?: string;
  project?: string;
  /** Test seam. */
  admin?: SupabaseClient;
}

/**
 * The in-app notice. Written directly, with `sent_at` stamped — see the header for why this does not
 * go through services/notify.ts, and why the push dispatcher must not pick it up.
 */
async function writeInAppNotices(
  admin: SupabaseClient,
  rows: AnnouncementRecipient[],
  subject: string,
): Promise<Set<string>> {
  if (rows.length === 0) return new Set();
  const now = new Date().toISOString();
  const payload = rows.map((r) => ({
    user_id: r.userId,
    org_id: r.orgId,
    title: subject,
    body: 'The new design is on for everyone. The Classic ⇄ New switch is in the header — open My account → Appearance to take the tour.',
    type: 'general',                 // guaranteed to exist in every tenant's notification_type enum
    is_read: false,
    sent_at: now,                    // not a push: the bell reads the row, the dispatcher skips it
    data: { kind: 'product_update', topic: 'new-design', tour: '/dashboard?tour=new-design' },
  }));
  const { error } = await admin.from('notifications').insert(payload);
  if (error) {
    logger.error(`[announce] in-app insert failed: ${error.message}`);
    return new Set();
  }
  return new Set(rows.map((r) => r.email));
}

/**
 * Announce the new design to the client admins. DRY BY DEFAULT: a caller must ask for a real send,
 * so a mistyped request reports instead of mailing twenty-odd customers.
 */
export async function sendNewDesignAnnouncement(opts: SendAnnouncementOpts = {}): Promise<AnnouncementReport> {
  const project = opts.project || KINEMATIC_PROJECT;
  const dryRun = opts.dryRun !== false;
  const include = opts.include && opts.include.length ? opts.include : (['customer'] as RecipientClass[]);
  const asked = { email: opts.channels?.email !== false, inApp: opts.channels?.inApp !== false };

  // Everything runs inside the project, because the mailer and the notifications table are both
  // reached through the ambient project key (lib/projects → currentProjectKey).
  return runWithProject(project, async () => {
    const notes: string[] = [];
    if (!isKnownProject(project)) {
      notes.push(`The project "${project}" is not configured on this server, so this ran against "${currentProjectKey()}" instead.`);
    }
    /**
     * A project can have notifications switched off ENTIRELY (NOTIFICATIONS_DISABLED_PROJECTS, which
     * defaults to the Tata `default` project). Writing bell rows there anyway would quietly overrule a
     * deliberate operational decision, so the in-app channel stands down and says so. The email still
     * goes: that switch is about notification delivery, not about whether we may write to a customer.
     */
    const inAppBlocked = asked.inApp && isProjectDisabled(currentProjectKey());
    if (inAppBlocked) {
      notes.push(`In-app notices are switched off for the "${currentProjectKey()}" project, so only the email goes. Nothing was written to the notification bell.`);
    }
    const channels = { email: asked.email, inApp: asked.inApp && !inAppBlocked };

    const admin = opts.admin ?? adminClientFor(project);
    const all = await listClientAdminRecipients(admin);
    const selected = all.filter((r) => include.includes(r.kind));
    const counts = {
      customer: all.filter((r) => r.kind === 'customer').length,
      internal: all.filter((r) => r.kind === 'internal').length,
      placeholder: all.filter((r) => r.kind === 'placeholder').length,
      total: all.length,
      selected: selected.length,
    };
    const { subject } = renderNewDesignEmail();

    const report: AnnouncementReport = {
      project: currentProjectKey(),
      dryRun,
      included: include,
      counts,
      recipients: all.map((r) => ({ email: r.email, clientName: r.clientName, role: r.role, kind: r.kind })),
      results: [],
      subject,
      channels,
      notes,
    };
    if (dryRun) return report;

    const notified = channels.inApp ? await writeInAppNotices(admin, selected, subject) : new Set<string>();

    for (const r of selected) {
      if (!channels.email) {
        report.results.push({ email: r.email, clientName: r.clientName, emailStatus: 'skipped', inApp: notified.has(r.email) });
        continue;
      }
      const rendered = renderNewDesignEmail({ recipientName: r.name, clientName: r.clientName });
      try {
        // Suppression is NOT bypassed: see the header. A bounced or unsubscribed address is recorded
        // as blocked by the mailer and comes back as 'failed' here, which is the honest answer.
        const sent = await sendEmail({
          org_id: r.orgId,
          user_id: opts.actorUserId,
          to: r.email,
          subject: rendered.subject,
          body_html: rendered.html,
          body_text: rendered.text,
          track_links: false,            // keep the sign-in and tour links real
        });
        report.results.push({
          email: r.email, clientName: r.clientName,
          emailStatus: sent.status === 'failed' ? 'failed' : 'sent',
          error: sent.error ?? null,
          inApp: notified.has(r.email),
        });
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        logger.error(`[announce] send to ${r.email} failed: ${msg}`);
        report.results.push({ email: r.email, clientName: r.clientName, emailStatus: 'failed', error: msg, inApp: notified.has(r.email) });
      }
    }
    return report;
  });
}
