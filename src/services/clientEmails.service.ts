/**
 * Transactional emailers sent from Client Management:
 *   - Welcome email    — onboarding a client (manual button), with setup steps.
 *   - Payment reminder  — against the client's next unpaid invoice.
 *
 * Styled on the Kinematic brand system (see kinematic-dashboard/BRAND.md):
 * stone canvas, Manrope display / Inter body / JetBrains Mono eyebrow, the real
 * logo lockup, and brand red (#D01E2C) as the single accent — "red is a spice,
 * not a sauce". KINI, the robot mascot, narrates (the quirky bit). Images are
 * PNGs served from the dashboard's public folder so they render in every mail
 * client (SVG / data-URIs don't); every image has alt text so a blocked-image
 * inbox still reads cleanly.
 *
 * Both render HTML AND plain text and go through the shared CRM mailer. They're
 * transactional (an operator triggers each), so the caller bypasses suppression
 * and turns off link tracking so the sign-in / invoice links stay real.
 */
import { sendEmail } from './crm/emails.service';
import { publicDocUrl } from './finance/share';
import {
  RED, INK, NAVY, STONE, PAPER, RULE, DIM, MUTE, REDWASH,
  FONT_HEAD, FONT_BODY, FONT_MONO,
  asset, brandBase as dashboardBase, esc, shell, h1, p, button, kiniHero,
} from './emailBrand';

/** ₹ with Indian digit grouping; no decimals when whole. */
export function inr(n: number): string {
  const v = Number(n) || 0;
  const whole = Math.round(v * 100) % 100 === 0;
  return `₹${v.toLocaleString('en-IN', { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 })}`;
}

function fmtDate(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}


// ── Welcome ──────────────────────────────────────────────────────────────────
export interface WelcomeData {
  clientName: string;
  contactName?: string | null;
  loginUrl?: string;
}

const SETUP_STEPS: Array<{ t: string; d: string }> = [
  { t: 'Claim your account', d: 'Sign in with the email this landed in and set a strong password on first login.' },
  { t: 'Add your field executives', d: 'Invite your team, then assign their roles, beats / routes and supervisors.' },
  { t: 'Switch on what you use', d: 'Attendance, routes, forms and the modules on your plan — flip on only what the team needs.' },
  { t: 'Hand them the app', d: 'Point your executives at the Kinematic mobile app and the check-ins start rolling in.' },
];

export function renderWelcomeEmail(d: WelcomeData): { subject: string; html: string; text: string } {
  const who = (d.contactName || '').trim() || d.clientName;
  const loginUrl = d.loginUrl || dashboardBase();
  const subject = `${d.clientName} is live on Kinematic 🎉`;

  const steps = SETUP_STEPS.map((s, i) => `<tr>
      <td valign="top" width="40" style="padding:0 14px 16px 0;">
        <div style="width:30px;height:30px;line-height:30px;text-align:center;background:${RED};color:#fff;border-radius:50%;font-family:${FONT_HEAD};font-size:14px;font-weight:800;">${i + 1}</div>
      </td>
      <td valign="top" style="padding:0 0 16px;">
        <div style="font-family:${FONT_HEAD};font-size:15px;font-weight:700;color:${INK};">${esc(s.t)}</div>
        <div style="font-family:${FONT_BODY};font-size:13.5px;line-height:1.55;color:${DIM};margin-top:2px;">${esc(s.d)}</div>
      </td>
    </tr>`).join('');

  const body = `
    ${kiniHero(`Hey ${esc(who)} &mdash; I'm <strong>KINI</strong>, your in-app co-pilot. Welcome to the team! I'll be riding shotgun in the corner of every screen. &#128075;`)}
    ${h1(`${esc(d.clientName)} is live. Let's get the team moving.`)}
    ${p('Your workspace is set up and ready to go. Four quick steps &mdash; about ten minutes &mdash; and your field force is up and running.')}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:18px 0 4px;background:${STONE};border:1px solid ${RULE};border-radius:14px;padding:20px 20px 4px;">
      <tr><td style="font-family:${FONT_MONO};font-size:11px;font-weight:600;letter-spacing:1.2px;text-transform:uppercase;color:${DIM};padding-bottom:16px;">Get rolling in 4 steps</td></tr>
      <tr><td><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${steps}</table></td></tr>
    </table>
    ${button(loginUrl, 'Sign in to your dashboard')}
    ${p(`Once your executives check in from the app, live attendance, routes and visits roll straight into your dashboard. Stuck anywhere? Give me a poke &mdash; I'm right there in the corner.`)}
    <p style="margin:18px 0 0;font-family:${FONT_HEAD};font-size:14px;font-weight:700;color:${INK};">&mdash; KINI &amp; the Kinematic team</p>`;

  const text = [
    `${d.clientName} is live on Kinematic`,
    ``,
    `Hey ${who} — I'm KINI, your in-app co-pilot. Welcome to the team!`,
    ``,
    `Your workspace is ready. Get rolling in 4 steps (about ten minutes):`,
    ...SETUP_STEPS.map((s, i) => `  ${i + 1}. ${s.t} — ${s.d}`),
    ``,
    `Sign in to your dashboard: ${loginUrl}`,
    ``,
    `Once your executives check in from the app, live attendance, routes and visits roll into your dashboard. Stuck? Just reply to this email.`,
    `— KINI & the Kinematic team`,
  ].join('\n');

  return { subject, html: shell({ title: subject, preheader: `Welcome aboard — set up ${d.clientName} in 4 quick steps.`, eyebrow: 'Welcome aboard', bodyHtml: body }), text };
}

// ── Payment reminder ─────────────────────────────────────────────────────────
export interface ReminderInvoice {
  number: string;
  due_date: string | null;
  total: number;
  balance: number;
  share_token?: string | null;
}
export interface ReminderData {
  clientName: string;
  contactName?: string | null;
  invoice: ReminderInvoice;
}

export function renderPaymentReminderEmail(d: ReminderData): { subject: string; html: string; text: string } {
  const who = (d.contactName || '').trim() || d.clientName;
  const inv = d.invoice;
  const today = new Date().toISOString().slice(0, 10);
  const overdue = !!inv.due_date && String(inv.due_date).slice(0, 10) < today;
  const payUrl = inv.share_token ? publicDocUrl(inv.share_token) : null;
  const subject = overdue
    ? `A gentle nudge: invoice ${inv.number} is overdue`
    : `A quick heads-up on invoice ${inv.number}`;

  const rows = [
    ['Invoice', esc(inv.number)],
    ['Amount due', `<span style="color:${RED};font-weight:800;">${inr(inv.balance)}</span>`],
    ...(inv.balance !== inv.total ? [['Invoice total', inr(inv.total)]] : []),
    ['Due date', inv.due_date ? `${fmtDate(inv.due_date)}${overdue ? ` <span style="color:${RED};font-weight:700;">&middot; overdue</span>` : ''}` : 'On receipt'],
  ].map(([k, v], i) => `<tr>
      <td style="padding:10px 0;${i ? `border-top:1px solid ${RULE};` : ''}font-family:${FONT_BODY};font-size:13.5px;color:${DIM};">${k}</td>
      <td style="padding:10px 0;${i ? `border-top:1px solid ${RULE};` : ''}font-family:${FONT_HEAD};font-size:15px;font-weight:700;color:${INK};text-align:right;">${v}</td>
    </tr>`).join('');

  const body = `
    ${kiniHero(`Psst &mdash; <strong>KINI</strong> here with a tiny nudge for ${esc(who)}. &#129534;`)}
    ${h1(overdue ? `Invoice ${esc(inv.number)} slipped a little past due.` : `A quick heads-up on invoice ${esc(inv.number)}.`)}
    ${p(`Just flagging <strong>${esc(d.clientName)}</strong>'s next payment so nothing sneaks up on you.`)}
    ${overdue ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px;background:${REDWASH};border:1px solid #F2C5CA;border-radius:12px;"><tr><td style="padding:12px 16px;font-family:${FONT_BODY};font-size:13.5px;line-height:1.55;color:#8E1420;">This one's past its due date &mdash; whenever you get a moment to settle it, I'd be ever so grateful. &#128591;</td></tr></table>` : ''}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 2px;background:${STONE};border:1px solid ${RULE};border-radius:14px;padding:6px 18px;">${rows}</table>
    ${payUrl ? button(payUrl, 'View & pay invoice') : ''}
    ${p(`Already sorted it? Then ignore me and carry on &mdash; you're a star. &#11088; Questions on the invoice? Reply straight to this email and a human will pick it up.`)}
    <p style="margin:18px 0 0;font-family:${FONT_HEAD};font-size:14px;font-weight:700;color:${INK};">&mdash; KINI, keeping the books tidy</p>`;

  const text = [
    overdue ? `A gentle nudge: invoice ${inv.number} is overdue` : `A quick heads-up on invoice ${inv.number}`,
    ``,
    `Psst — KINI here with a tiny nudge for ${who}.`,
    `Just flagging ${d.clientName}'s next payment so nothing sneaks up on you.`,
    overdue ? `\nThis one's past its due date — whenever you get a moment to settle it, I'd be grateful.` : '',
    ``,
    `Invoice:    ${inv.number}`,
    `Amount due: ${inr(inv.balance)}${inv.balance !== inv.total ? ` (invoice total ${inr(inv.total)})` : ''}`,
    `Due date:   ${inv.due_date ? fmtDate(inv.due_date) : 'On receipt'}${overdue ? ' (overdue)' : ''}`,
    payUrl ? `\nView & pay: ${payUrl}` : '',
    ``,
    `Already sorted it? Ignore me and carry on. Questions? Just reply.`,
    `— KINI, keeping the books tidy`,
  ].filter((l) => l !== '').join('\n');

  return { subject, html: shell({ title: subject, preheader: `Invoice ${inv.number} — ${inr(inv.balance)} ${overdue ? 'is overdue' : 'coming up'}.`, eyebrow: overdue ? 'Friendly nudge' : 'Payment reminder', bodyHtml: body }), text };
}

// ── Send wrappers ────────────────────────────────────────────────────────────
const isLive = () => ['resend', 'ses'].includes((process.env.EMAIL_PROVIDER || '').toLowerCase());

/**
 * Every welcome email is copied to the Kinematic team mailbox, so there is one
 * internal record of what a new client was told and when. Override with
 * WELCOME_CC_EMAIL, or set it empty on a test environment to drop the copy.
 */
export const WELCOME_CC_EMAIL = (process.env.WELCOME_CC_EMAIL ?? 's@kaiyotechnologylabs.com').trim();

/** Who a welcome email goes to. `name` greets that person instead of the client's contact. */
export interface WelcomeRecipient { email: string; name?: string | null }

export interface WelcomeSendResult { to: string; status: 'sent' | 'failed'; error?: string | null }

/** Picking more than this in one go is a mailing list, not an onboarding email. */
export const MAX_WELCOME_RECIPIENTS = 10;

// Deliberately loose: one @, no whitespace or list separators, a dotted domain.
// Anything stricter starts rejecting addresses that real mail servers accept.
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]{2,}$/;

/**
 * Normalises whatever the dashboard posted into a clean recipient list: accepts
 * `{ email, name }` objects or bare strings, trims, de-duplicates
 * case-insensitively (ticking an admin AND typing their address must not send
 * twice) and caps the count. Malformed addresses come back in `rejected` so the
 * caller can name them rather than silently dropping one.
 */
export function parseWelcomeRecipients(input: unknown): { recipients: WelcomeRecipient[]; rejected: string[] } {
  const raw = Array.isArray(input) ? input : [];
  const seen = new Set<string>();
  const recipients: WelcomeRecipient[] = [];
  const rejected: string[] = [];
  for (const item of raw) {
    const isObj = !!item && typeof item === 'object';
    const email = String((isObj ? (item as { email?: unknown }).email : item) ?? '').trim();
    if (!email) continue;
    if (!EMAIL_RE.test(email)) { rejected.push(email); continue; }
    const key = email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const rawName = isObj ? (item as { name?: unknown }).name : null;
    recipients.push({ email, name: rawName == null ? null : (String(rawName).trim() || null) });
    if (recipients.length >= MAX_WELCOME_RECIPIENTS) break;
  }
  return { recipients, rejected };
}

/**
 * Sends the welcome email to one or more people. Each recipient gets their own
 * message greeted by their own name — three admins get three personalised
 * mails, not one addressed to whoever the contact person happens to be — which
 * also keeps per-recipient delivery tracking in crm_email_logs honest.
 *
 * The team copy (WELCOME_CC_EMAIL) rides on the FIRST send only: one internal
 * record per welcome, not one per recipient. It is skipped entirely when that
 * mailbox is already one of the recipients.
 */
export async function sendClientWelcome(opts: {
  orgId: string; userId?: string;
  /** A single address (the original shape) or the recipients chosen in the UI. */
  to: string | WelcomeRecipient[];
  data: WelcomeData;
}) {
  const list: WelcomeRecipient[] = typeof opts.to === 'string'
    ? [{ email: opts.to, name: opts.data.contactName ?? null }]
    : opts.to;

  const ccAlreadyRecipient = list.some((r) => r.email.toLowerCase() === WELCOME_CC_EMAIL.toLowerCase());
  const cc = WELCOME_CC_EMAIL && !ccAlreadyRecipient ? [WELCOME_CC_EMAIL] : undefined;

  const results: WelcomeSendResult[] = [];
  let subject = '';
  for (const [i, r] of list.entries()) {
    const rendered = renderWelcomeEmail({
      ...opts.data,
      contactName: (r.name || '').trim() || opts.data.contactName,
    });
    subject = rendered.subject;
    const sent = await sendEmail({
      org_id: opts.orgId, user_id: opts.userId, to: r.email, subject: rendered.subject,
      ...(i === 0 && cc ? { cc } : {}),
      body_html: rendered.html, body_text: rendered.text, bypass_suppression: true, track_links: false,
    });
    results.push({ to: r.email, status: sent.status === 'failed' ? 'failed' : 'sent', error: sent.error ?? null });
  }

  const failed = results.filter((r) => r.status === 'failed').map((r) => r.to);
  return {
    to: list.map((r) => r.email).join(', '),
    recipients: results,
    cc: cc ?? [],
    failed,
    sent: results.some((r) => r.status === 'sent'),
    subject,
    live: isLive(),
  };
}

export async function sendClientPaymentReminder(opts: { orgId: string; userId?: string; to: string; data: ReminderData }) {
  const { subject, html, text } = renderPaymentReminderEmail(opts.data);
  const r = await sendEmail({
    org_id: opts.orgId, user_id: opts.userId, to: opts.to, subject,
    body_html: html, body_text: text, bypass_suppression: true, track_links: false,
  });
  return { to: opts.to, subject, live: isLive(), ...r };
}
