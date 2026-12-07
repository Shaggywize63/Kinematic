/*
 * Write every support email to disk so the templates can be looked at in a browser.
 *
 *   npx tsx src/scripts/preview_support_emails.ts [outDir]
 *
 * Uses renderSupportEmail — the same function the real send path uses — so what you see here is exactly
 * what a customer receives. Nothing is sent and no provider or database is touched.
 */
import fs from 'fs';
import path from 'path';

// The support service transitively loads lib/projects, which throws at module load when the default
// project's Supabase vars are absent. Nothing here dials Supabase — the renderer is pure — so fill the
// same placeholders the Jest setup uses, BEFORE the modules are required.
process.env.DATA_API_URL ||= 'http://localhost:54321';
process.env.DATA_API_ANON_KEY ||= 'preview-anon-key';
process.env.DATA_API_SERVICE_ROLE_KEY ||= 'preview-service-role-key';
process.env.DATA_API_JWT_SECRET ||= 'preview-jwt-secret';
process.env.LOG_LEVEL ||= 'error';

/* eslint-disable @typescript-eslint/no-var-requires */
const { renderSupportEmail } = require('../services/support/supportEmail') as typeof import('../services/support/supportEmail');
const { STATUS_LABEL } = require('../services/support/supportTickets.service') as typeof import('../services/support/supportTickets.service');
type SupportEmailKind = import('../services/support/supportEmail').SupportEmailKind;
type Ticket = import('../services/support/supportTickets.service').Ticket;
type TicketStatus = import('../services/support/supportTickets.service').TicketStatus;

const outDir = process.argv[2] || path.join(process.cwd(), 'tmp', 'support-email-preview');

/** A realistic ticket: the kind of thing a Kinematic customer actually raises. */
const base: Ticket = {
  id: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
  ref: 'KM-5007',
  status: 'open',
  priority: 'high',
  category: 'issue',
  platforms: ['android', 'web'],
  area: 'attendance',
  subject: 'Attendance not syncing for the Pune team',
  description: 'Since this morning the app shows no check-ins for the Pune team, though the reps say they have marked attendance.',
  channel: 'dashboard',
  project_key: 'kinematic',
  org_id: '302c3beb-e06f-4d26-933c-19918d0ea09a',
  org_name: 'Vanrakshak',
  raised_by_user_id: 'u-asha',
  contact_name: 'Asha Rao',
  contact_phone: '919811112222',
  contact_email: 'asha@vanrakshak.in',
  resolution_note: null,
  created_at: '2026-11-30T04:35:00Z',
  updated_at: '2026-11-30T04:35:00Z',
  resolved_at: null,
  first_response_at: null,
  csat_rating: null,
  csat_comment: null,
  csat_at: null,
  attachments: [],
};

interface Variant {
  file: string;
  label: string;
  kind: SupportEmailKind;
  status: TicketStatus;
  message: string | null;
  raisedByTeam?: string | null;
}

const VARIANTS: Variant[] = [
  { file: '01-raised-by-customer', label: 'Ticket raised (by the customer)', kind: 'raised', status: 'open', message: null },
  {
    file: '02-raised-by-kinematic', label: 'Ticket raised by Kinematic on the client\'s behalf',
    kind: 'raised', status: 'open', message: null, raisedByTeam: 'Sagar Bhargava',
  },
  { file: '03-triaged', label: 'Status: triaged', kind: 'status', status: 'triaged', message: 'Logged with the attendance team — we are looking at the Pune sync queue first.' },
  { file: '04-in-progress', label: 'Status: in progress', kind: 'status', status: 'in_progress', message: 'Reproduced it. The sync worker stopped picking up the Pune shard at 06:10 IST.' },
  { file: '05-waiting-on-you', label: 'Status: waiting on the customer', kind: 'status', status: 'waiting_on_customer', message: 'Could you confirm whether the reps saw a green tick after marking attendance?' },
  { file: '06-release-pending', label: 'Status: fix ready, ships next release', kind: 'status', status: 'release_pending', message: 'Fixed and merged. It goes out with the next app release.' },
  { file: '07-resolved', label: 'Status: resolved', kind: 'status', status: 'resolved', message: 'The sync worker was restarted and the backlog has cleared. Yesterday\'s check-ins are now showing.' },
  { file: '08-rejected', label: 'Status: not planned', kind: 'status', status: 'rejected', message: 'This is working as designed — attendance outside a mapped beat is not counted. We can look at changing that if it is blocking you.' },
  { file: '09-team-reply', label: 'A team reply on the ticket', kind: 'comment', status: 'in_progress', message: 'Quick update: the backlog is draining and should be fully caught up within the hour.' },
];

function page(v: Variant, subject: string, body: string): string {
  // A thin frame around the real email, so the subject line and the recipient are visible too.
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${v.label}</title>
<style>
  body { margin:0; background:#eef0f4; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif; }
  .meta { max-width:640px; margin:18px auto 0; background:#fff; border:1px solid #d9dde5; border-radius:10px; padding:14px 16px; font-size:13px; color:#2c3444; }
  .meta b { color:#0a0e1a; }
  .meta div + div { margin-top:5px; }
  .frame { max-width:640px; margin:12px auto 28px; border:1px solid #d9dde5; border-radius:10px; overflow:hidden; background:#fff; }
</style></head>
<body>
  <div class="meta">
    <div><b>${v.label}</b></div>
    <div>From: <b>support@kinematic.app</b></div>
    <div>To: <b>${base.contact_name} &lt;${base.contact_email}&gt;</b></div>
    <div>Subject: <b>${subject.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</b></div>
  </div>
  <div class="frame">${body}</div>
</body></html>`;
}

fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(path.join(outDir, 'raw'), { recursive: true });
const index: string[] = [];
const manifest: { file: string; label: string; kind: string; status: string; subject: string }[] = [];

for (const v of VARIANTS) {
  const ticket: Ticket = {
    ...base,
    status: v.status,
    resolved_at: ['resolved', 'closed', 'rejected'].includes(v.status) ? '2026-11-30T06:05:00Z' : null,
    resolution_note: v.status === 'resolved' ? v.message : null,
  };
  const { subject, html, text } = renderSupportEmail({
    ticket, kind: v.kind, statusLabel: STATUS_LABEL[v.status] ?? v.status,
    message: v.message, raisedByTeam: v.raisedByTeam,
  });
  fs.writeFileSync(path.join(outDir, `${v.file}.html`), page(v, subject, html));
  fs.writeFileSync(path.join(outDir, `${v.file}.txt`), `Subject: ${subject}\n\n${text}\n`);
  // The bare body, with nothing of ours around it — what the mail client actually gets.
  fs.writeFileSync(path.join(outDir, 'raw', `${v.file}.html`), html);
  manifest.push({ file: v.file, label: v.label, kind: v.kind, status: v.status, subject });
  index.push(`<li><a href="${v.file}.html">${v.label}</a> — <code>${subject.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</code></li>`);
  console.log(`${v.file}  ${subject}`);
}

fs.writeFileSync(path.join(outDir, 'index.html'), `<!doctype html>
<html><head><meta charset="utf-8"><title>Support emails</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;max-width:720px;margin:40px auto;padding:0 16px;color:#0a0e1a}
li{margin:9px 0;line-height:1.5}code{background:#f2f4f7;padding:1px 5px;border-radius:4px;font-size:12.5px}</style></head>
<body><h1>Support emails</h1>
<p>Rendered from <code>renderSupportEmail</code> — the same function the live send path uses. A plain-text part is written beside each one.</p>
<ol>${index.join('\n')}</ol></body></html>`);

fs.writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

console.log(`\n${VARIANTS.length} emails written to ${outDir}`);
