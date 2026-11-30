/**
 * The emails a customer gets about their support ticket.
 *
 * Sent through the shared `sendEmail` abstraction (services/crm/emails.service → the configured provider,
 * Resend in production), so a support email lands in `crm_email_logs` beside every other outbound email and
 * the dashboard's email-log view shows it.
 *
 * Deliberate choices:
 *
 *  - **Sent as Kinematic, logged under the support org.** The ticket belongs to the customer's own project,
 *    but the email comes from Kinematic, so the caller passes the support org's id and wraps the call in the
 *    Kinematic project (exactly as the WhatsApp path does).
 *  - **Suppression is bypassed.** `sendEmail`'s own docs reserve that for "transactional flows where the
 *    recipient triggered the email themselves", which is precisely a reply on a ticket they opened. Without
 *    it, one old marketing unsubscribe would silently swallow every support answer.
 *  - **Link tracking off.** Rewriting the one link in a support email through a tracking domain buys nothing
 *    and makes the message look like marketing to spam filters.
 *  - **No imported runtime value from supportTickets.service** — only types — so the two modules never form
 *    an import cycle. The caller passes the status label and the support org id in.
 *
 * Times are rendered in IST, because that is the clock every Kinematic customer works to.
 */
import { sendEmail } from '../crm/emails.service';
import { logger } from '../../lib/logger';
import {
  INK, RULE, STONE, DIM, MUTE, FONT_HEAD, FONT_BODY, FONT_MONO,
  brandBase, esc, escMultiline, shell, h1, p, button, kiniHero,
} from '../emailBrand';
import type { Ticket } from './supportTickets.service';

export interface EmailOutcome {
  email: 'sent' | 'skipped' | 'failed';
  note?: string;
}

/** What prompted the email. Drives the subject and the opening line. */
export type SupportEmailKind = 'raised' | 'status' | 'comment';

const FROM = () => process.env.SUPPORT_FROM_EMAIL || 'support@kinematic.app';

export const ticketUrl = (t: Pick<Ticket, 'id'>): string =>
  `${brandBase()}/dashboard/support?ticket=${encodeURIComponent(t.id)}`;

/** "27 Nov 2026, 6:35 PM IST" — the only clock a Kinematic customer cares about. */
export function istStamp(iso: string | null | undefined): string {
  const d = iso ? new Date(iso) : new Date();
  if (isNaN(d.getTime())) return '';
  const s = d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
    hour: 'numeric', minute: '2-digit', hour12: true,
  });
  return `${s} IST`;
}

export function subjectFor(kind: SupportEmailKind, t: Ticket, statusLabel: string, raisedByTeam?: string | null): string {
  // "We have your request" is wrong for a ticket the team opened for the client — they never sent one.
  if (kind === 'raised') {
    return raisedByTeam
      ? `[${t.ref}] We have raised this for you — ${t.subject}`
      : `[${t.ref}] We have your request — ${t.subject}`;
  }
  if (kind === 'comment') return `[${t.ref}] Update from Kinematic support — ${t.subject}`;
  return `[${t.ref}] ${statusLabel} — ${t.subject}`;
}

function openingFor(kind: SupportEmailKind, t: Ticket, statusLabel: string, raisedByTeam?: string | null): string {
  if (kind === 'raised') {
    // A ticket the Kinematic team opened on the client's behalf must say so, or it reads as a reply to
    // something the client never sent.
    if (raisedByTeam) {
      return `${esc(raisedByTeam)} from the Kinematic team has raised this with us on your behalf, as <strong>${esc(t.ref)}</strong>. You can follow it here and reply on it at any time.`;
    }
    return `Thanks for getting in touch. We have logged your request as <strong>${esc(t.ref)}</strong> and our team has been notified.`;
  }
  if (kind === 'comment') return `Our team has replied to your ticket <strong>${esc(t.ref)}</strong>.`;
  switch (t.status) {
    case 'resolved':
      return `Good news — we have marked <strong>${esc(t.ref)}</strong> as resolved.`;
    case 'closed':
      return `Your ticket <strong>${esc(t.ref)}</strong> has been closed.`;
    case 'rejected':
      return `We will not be taking <strong>${esc(t.ref)}</strong> forward for now.`;
    case 'release_pending':
      return `The fix for <strong>${esc(t.ref)}</strong> is ready and ships in our next release.`;
    case 'waiting_on_customer':
      return `We need a little more from you on <strong>${esc(t.ref)}</strong> before we can carry on.`;
    default:
      return `Your ticket <strong>${esc(t.ref)}</strong> is now <strong>${esc(statusLabel)}</strong>.`;
  }
}

/** What the customer can do next, which differs by where the ticket now stands. */
function closingFor(kind: SupportEmailKind, t: Ticket): string {
  if (t.status === 'resolved' || t.status === 'closed') {
    return 'If the problem is still there, reply on the ticket and we will pick it up again. We would also be glad to hear how we did.';
  }
  if (t.status === 'rejected') return 'If this is blocking you, reply on the ticket and tell us why — we will look again.';
  if (t.status === 'waiting_on_customer') return 'Reply on the ticket with the detail and we will carry on.';
  if (kind === 'raised') return 'We will keep you posted here, and you can follow the ticket in your dashboard at any time.';
  return 'You can reply on the ticket if there is anything to add.';
}

/**
 * The status chip's colour comes from BRAND.md's functional palette, which is for product UI — a ticket
 * notification is product comms, not marketing, and "resolved" has to be readable at a glance in an inbox.
 */
const CHIP: Record<string, { fg: string; bg: string }> = {
  resolved: { fg: '#0A8A4E', bg: '#E7F5ED' },
  closed: { fg: '#55657D', bg: '#EFF1F4' },
  rejected: { fg: '#55657D', bg: '#EFF1F4' },
  waiting_on_customer: { fg: '#C97A00', bg: '#FDF3E3' },
  release_pending: { fg: '#C97A00', bg: '#FDF3E3' },
};
const chipFor = (status: string) => CHIP[status] ?? { fg: '#0052CC', bg: '#E8F0FF' };

/** ALL-CAPS mono label above the headline. Mirrors the eyebrow on every other Kinematic email. */
function eyebrowFor(kind: SupportEmailKind, t: Ticket, statusLabel: string, raisedByTeam?: string | null): string {
  if (kind === 'raised') return raisedByTeam ? `Raised for you \u00b7 ${t.ref}` : `Ticket ${t.ref}`;
  if (kind === 'comment') return `Update \u00b7 ${t.ref}`;
  return `${statusLabel} \u00b7 ${t.ref}`;
}

function detailRows(t: Ticket, statusLabel: string): string {
  const chip = chipFor(t.status);
  const rows: Array<[string, string]> = [
    ['Ticket', `<span style="font-family:${FONT_MONO};font-size:13px;font-weight:600;color:${INK};">${esc(t.ref)}</span>`],
    ['Status', `<span style="display:inline-block;padding:3px 9px;border-radius:999px;background:${chip.bg};color:${chip.fg};font-family:${FONT_MONO};font-size:11px;font-weight:600;letter-spacing:0.6px;text-transform:uppercase;">${esc(statusLabel)}</span>`],
    ['Raised', esc(istStamp(t.created_at))],
  ];
  if (t.area) rows.push(['Area', esc(t.area)]);
  if (t.platforms?.length) rows.push(['Platform', esc(t.platforms.join(', '))]);
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:18px 0 2px;border:1px solid ${RULE};border-radius:12px;background:${STONE};">
    ${rows.map(([k, v], i) => `<tr>
      <td style="padding:10px 14px;width:33%;font-family:${FONT_BODY};font-size:13px;color:${MUTE};${i ? `border-top:1px solid ${RULE};` : ''}">${k}</td>
      <td style="padding:10px 14px;font-family:${FONT_BODY};font-size:13.5px;color:${INK};${i ? `border-top:1px solid ${RULE};` : ''}">${v}</td>
    </tr>`).join('')}
  </table>`;
}

function html(kind: SupportEmailKind, t: Ticket, statusLabel: string, message: string | null, raisedByTeam?: string | null): string {
  const opening = openingFor(kind, t, statusLabel, raisedByTeam);
  const quote = message
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 2px;"><tr>
        <td style="padding:13px 16px;background:${STONE};border:1px solid ${RULE};border-left:3px solid ${INK};border-radius:4px 12px 12px 4px;font-family:${FONT_BODY};font-size:14.5px;line-height:1.6;color:${INK};">${escMultiline(message)}</td>
      </tr></table>`
    : '';

  // KINI opens the ticket's own email, as on every other Kinematic email; a status change is a plain,
  // operational note, so the mascot stays out of the way there.
  const body = kind === 'raised'
    ? `${h1(esc(t.subject))}${kiniHero(opening)}${quote}${detailRows(t, statusLabel)}${button(ticketUrl(t), 'View the ticket')}${p(`<span style="font-size:13.5px;color:${DIM};">${esc(closingFor(kind, t))}</span>`)}`
    : `${h1(esc(t.subject))}${p(opening)}${quote}${detailRows(t, statusLabel)}${button(ticketUrl(t), 'View the ticket')}${p(`<span style="font-size:13.5px;color:${DIM};">${esc(closingFor(kind, t))}</span>`)}`;

  return shell({
    title: `${t.ref} — ${t.subject}`,
    // What the inbox shows beside the subject, so the state is readable before opening.
    preheader: `${statusLabel} · ${t.subject}`,
    eyebrow: eyebrowFor(kind, t, statusLabel, raisedByTeam),
    bodyHtml: body,
    footerText: `You're getting this because ticket ${t.ref} was raised on your Kinematic account. Replies reach a real human on our support team.`,
  });
}

function text(kind: SupportEmailKind, t: Ticket, statusLabel: string, message: string | null, raisedByTeam?: string | null): string {
  const strip = (s: string) => s.replace(/<[^>]+>/g, '');
  return [
    `KINEMATIC SUPPORT`,
    ``,
    t.subject,
    ``,
    strip(openingFor(kind, t, statusLabel, raisedByTeam)),
    ...(message ? ['', message] : []),
    ``,
    `Ticket: ${t.ref}`,
    `Status: ${statusLabel}`,
    `Raised: ${istStamp(t.created_at)}`,
    ``,
    `View the ticket: ${ticketUrl(t)}`,
    ``,
    strip(closingFor(kind, t)),
    ``,
    `— Kinematic Support`,
  ].join('\n');
}

export interface RenderInput {
  ticket: Ticket;
  kind: SupportEmailKind;
  statusLabel: string;
  message: string | null;
  /** The Kinematic person who raised it, when the team opened the ticket for the client. */
  raisedByTeam?: string | null;
}

export interface RenderedEmail { subject: string; html: string; text: string }

/**
 * Build the email without sending it. Pure, so `scripts/preview_support_emails.ts` can write every variant
 * to disk for a look, and a test can assert on the markup, with no provider involved.
 */
export function renderSupportEmail({ ticket, kind, statusLabel, message, raisedByTeam }: RenderInput): RenderedEmail {
  return {
    subject: subjectFor(kind, ticket, statusLabel, raisedByTeam),
    html: html(kind, ticket, statusLabel, message, raisedByTeam),
    text: text(kind, ticket, statusLabel, message, raisedByTeam),
  };
}

/**
 * Email the customer about their ticket. Never throws: a failed email can't be allowed to undo the status
 * change or the reply that triggered it. The caller must already be inside the support project.
 */
export async function emailCustomer(args: {
  ticket: Ticket;
  kind: SupportEmailKind;
  statusLabel: string;
  /** The team's note or reply, shown as a quote. */
  message: string | null;
  /** The org the send is logged under — the support (Kinematic) org. */
  orgId: string | null;
  /** Set when the Kinematic team raised this for the client, so the email says so. */
  raisedByTeam?: string | null;
  /** Other client admins who should see it. */
  cc?: string[];
}): Promise<EmailOutcome> {
  const { ticket: t, kind, statusLabel, message, orgId, raisedByTeam, cc } = args;
  const to = String(t.contact_email ?? '').trim();
  if (!to || !to.includes('@')) {
    return { email: 'skipped', note: 'No email address on this ticket.' };
  }
  if (!orgId) {
    return { email: 'skipped', note: "Kinematic's support organisation could not be resolved, so no email was sent." };
  }
  try {
    const rendered = renderSupportEmail({ ticket: t, kind, statusLabel, message, raisedByTeam });
    const r = await sendEmail({
      org_id: orgId,
      to,
      cc: cc && cc.length ? cc : undefined,
      subject: rendered.subject,
      body_html: rendered.html,
      body_text: rendered.text,
      from_email: FROM(),
      // The customer opened this ticket, so this is transactional: an old marketing unsubscribe
      // must not swallow the answer they are waiting for.
      bypass_suppression: true,
      track_links: false,
    });
    const status = (r as { status?: string } | null)?.status;
    if (status && status !== 'sent') {
      return { email: 'failed', note: (r as { error?: string }).error || `Email ${status}` };
    }
    return { email: 'sent' };
  } catch (e: any) {
    logger.warn(`[support] email to customer failed ticket=${t.ref}: ${e?.message || e}`);
    return { email: 'failed', note: e?.message || 'Email send failed' };
  }
}
