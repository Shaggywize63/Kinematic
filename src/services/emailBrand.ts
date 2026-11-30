/**
 * The Kinematic brand chrome every outbound transactional email wears.
 *
 * One place, because an email with no mark on it does not read as ours, and a second hand-built shell would
 * drift from the first within a release. The system is the one in `kinematic-dashboard/BRAND.md`: stone
 * canvas, white card, the real logo lockup, Manrope display / Inter body / JetBrains Mono eyebrow, and brand
 * red as the single accent — "red is a spice, not a sauce", so red is the eyebrow, the CTA and nothing else.
 *
 * Two rules that are easy to break and expensive to debug in a mail client:
 *
 *  - **The mark is PNG artwork served over https, never SVG, a data: URI, or shapes drawn in HTML.** Gmail,
 *    Outlook and most mobile clients drop SVG and inline data images; hand-drawn marks have repeatedly come
 *    out with the geometry shifted and the dot colours swapped. `asset()` points at the dashboard's
 *    `public/email/` folder, which Amplify serves publicly with no login.
 *  - **Every image carries alt text**, because a great many inboxes block images by default and the email
 *    still has to read.
 */
import { dashboardBase as rawDashboardBase } from './finance/share';

// ── Brand tokens (BRAND.md) ──────────────────────────────────────────────────
export const RED = '#D01E2C';
export const INK = '#0A0E1A';
export const NAVY = '#0E1A2E';
export const STONE = '#FAFAFB';
export const PAPER = '#FFFFFF';
export const RULE = '#E4E6EB';
export const DIM = '#55657D';
export const MUTE = '#7A8BA0';
export const REDWASH = '#FBE7E9';
export const BODY_INK = '#2A3341';

export const FONT_HEAD = "'Manrope','Segoe UI',Arial,sans-serif";
export const FONT_BODY = "'Inter',-apple-system,'Segoe UI',Roboto,Arial,sans-serif";
export const FONT_MONO = "'JetBrains Mono','SF Mono',Consolas,monospace";
export const FONT_LINK = 'https://fonts.googleapis.com/css2?family=Manrope:wght@500;700;800&family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@500;600&display=swap';

const BASE_FALLBACK = 'https://dashboard.kinematicapp.com';

/**
 * Where the brand art and dashboard links come from. A stale `DASHBOARD_URL` left pointing at the retired
 * Railway host would 404 every logo and strand every link, so that one is ignored outright.
 */
export function brandBase(): string {
  const raw = rawDashboardBase();
  let host = '';
  try { host = new URL(raw).host; } catch { return BASE_FALLBACK; }
  if (/\.up\.railway\.app$/i.test(host)) return BASE_FALLBACK;
  return raw;
}

/** A brand image in the dashboard's `public/email/` folder, e.g. `asset('kinematic-logo.png')`. */
export const asset = (name: string): string => `${brandBase()}/email/${name}`;

export function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

/** Keep an author's line breaks without trusting their markup. */
export const escMultiline = (v: unknown): string => esc(v).replace(/\r?\n/g, '<br>');

export const h1 = (text: string): string =>
  `<h1 style="margin:0 0 12px;font-family:${FONT_HEAD};font-size:25px;line-height:1.2;font-weight:800;letter-spacing:-0.5px;color:${INK};">${text}</h1>`;

export const p = (html: string): string =>
  `<p style="margin:0 0 14px;font-family:${FONT_BODY};font-size:15px;line-height:1.65;font-weight:400;color:${BODY_INK};">${html}</p>`;

/** Red, bulletproof-ish CTA. */
export function button(href: string, label: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:26px 0 6px;"><tr>
    <td align="center" bgcolor="${RED}" style="border-radius:12px;">
      <a href="${esc(href)}" target="_blank" style="display:inline-block;padding:14px 30px;font-family:${FONT_HEAD};font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:12px;">${esc(label)} &rarr;</a>
    </td></tr></table>`;
}

/** KINI the mascot beside a speech bubble — the friendly opener. */
export function kiniHero(bubbleHtml: string): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 22px;"><tr>
      <td valign="top" width="92" style="padding-right:14px;">
        <img src="${asset('kini.png')}" width="78" height="78" alt="KINI, the Kinematic robot" style="display:block;border:0;outline:none;width:78px;height:78px;">
      </td>
      <td valign="middle">
        <div style="position:relative;background:${STONE};border:1px solid ${RULE};border-radius:4px 14px 14px 14px;padding:12px 16px;font-family:${FONT_BODY};font-size:14.5px;line-height:1.5;color:${INK};">
          ${bubbleHtml}
        </div>
      </td>
    </tr></table>`;
}

const DEFAULT_FOOTER = "You're receiving this because you manage a Kinematic account. Replies reach a real human on our team.";

/** Full email shell: stone canvas, white card, logo header, eyebrow, body, footer. */
export function shell(o: {
  title: string;
  preheader: string;
  eyebrow: string;
  bodyHtml: string;
  /** Plain text for the footer line (escaped here). Defaults to the account-management line. */
  footerText?: string;
}): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light only"><title>${esc(o.title)}</title>
<link rel="stylesheet" href="${FONT_LINK}"></head>
<body style="margin:0;padding:0;background:${STONE};">
<span style="display:none!important;opacity:0;color:${STONE};font-size:1px;line-height:1px;max-height:0;max-width:0;overflow:hidden;">${esc(o.preheader)}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${STONE};padding:28px 12px;">
  <tr><td align="center">
    <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:100%;background:${PAPER};border:1px solid ${RULE};border-radius:20px;overflow:hidden;">
      <tr><td style="padding:28px 34px 0;">
        <img src="${asset('kinematic-logo.png')}" height="30" alt="Kinematic" style="display:block;border:0;outline:none;height:30px;width:auto;">
      </td></tr>
      <tr><td style="padding:22px 34px 4px;">
        <div style="font-family:${FONT_MONO};font-size:11px;font-weight:600;letter-spacing:1.5px;text-transform:uppercase;color:${RED};">${esc(o.eyebrow)}</div>
      </td></tr>
      <tr><td style="padding:4px 34px 8px;">${o.bodyHtml}</td></tr>
      <tr><td style="padding:20px 34px 28px;border-top:1px solid ${RULE};">
        <p style="margin:0;font-family:${FONT_BODY};font-size:12px;line-height:1.6;color:${MUTE};">${o.footerText ? esc(o.footerText) : DEFAULT_FOOTER}</p>
      </td></tr>
    </table>
    <p style="margin:16px 0 0;font-family:${FONT_MONO};font-size:10.5px;letter-spacing:0.5px;color:#9AA7B8;">&copy; ${new Date().getUTCFullYear()} KINEMATIC &middot; SENT BY KINI &#129302;</p>
  </td></tr>
</table></body></html>`;
}
