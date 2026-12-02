/**
 * Dedup orchestrator — the single entry point both the lead-source integration
 * webhooks AND the bulk import controller call when ingesting a normalised
 * lead from outside the manual-create flow.
 *
 * Behaviour:
 *   1. Hash phone + email (same formula as the GENERATED columns on crm_leads).
 *   2. Look the existing lead up by either hash via the partial indexes.
 *   3a. MATCH  → insert a row in `crm_lead_attribution` (junction; one lead
 *                may have many sources). Bump `crm_leads.updated_at`.
 *                Returns `{ lead_id: existing, was_new: false,
 *                merged_into: existing }`.
 *   3b. NO MATCH → call `leads.service.createLead({ skipDedup: true })` so we
 *                  inherit owner assignment, lead-scoring, edge-fn rescore,
 *                  and the `lead_created` automation trigger for free.
 *                  Then insert the FIRST attribution row tying the new
 *                  lead to the source. Returns `{ lead_id: new,
 *                  was_new: true }`.
 *
 * `skipDedup: true` on createLead is intentional — the orchestrator owns the
 * decision (it considered both phone AND email, the createLead path throws
 * 409 on either). We've already cleared that path before reaching here.
 *
 * Lives in its own file (not inside dedup.service.ts) to avoid a circular
 * dependency — leads.service.ts already imports dedup.service.ts.
 */
import { supabaseAdmin } from '../../../lib/supabase';
import { hashPhone, hashEmail, findByHashes } from '../dedup.service';
import { createLead } from '../leads.service';
import { sendEmail } from '../emails.service';
import type { Lead } from '../../../types/crm.types';

// Roles that stand in for the owner when a Google-Ads lead lands unassigned.
const GOOGLE_ADS_FALLBACK_ADMIN_ROLES = ['admin', 'super_admin', 'sub_admin', 'city_manager', 'main_admin'];

function leadName(lead: any): string {
  const n = `${lead?.first_name ?? ''} ${lead?.last_name ?? ''}`.trim();
  return n || lead?.company || lead?.email || lead?.phone || 'New lead';
}

/**
 * A lead just landed from Google Ads. Notify the person who owns it — in-app
 * AND by email — so paid leads get worked fast. Best-effort: never throws, so
 * a notification hiccup can't fail the ingestion. Fires only for google_ads.
 */
async function notifyGoogleAdsLead(org_id: string, lead: any): Promise<void> {
  try {
    // Resolve recipients: the owner if assigned, else the org's admins.
    let recipients: { id: string; name?: string | null; email?: string | null }[] = [];
    if (lead?.owner_id) {
      const { data: owner } = await supabaseAdmin
        .from('users').select('id, name, email').eq('id', lead.owner_id).maybeSingle();
      if (owner) recipients = [owner as any];
    }
    if (recipients.length === 0) {
      const { data: admins } = await supabaseAdmin
        .from('users').select('id, name, email, role')
        .eq('org_id', org_id).eq('is_active', true).limit(50);
      recipients = (admins ?? []).filter((u: any) =>
        GOOGLE_ADS_FALLBACK_ADMIN_ROLES.includes((u.role ?? '').toLowerCase()),
      ) as any;
    }
    if (recipients.length === 0) return;

    const name = leadName(lead);
    const campaign = (lead?.utm_campaign ? ` · campaign ${lead.utm_campaign}` : '');
    const title = 'New Google Ads lead';
    const body = `${name} came in from Google Ads${campaign}. Follow up while it's hot.`;

    // In-app notification for every recipient.
    await supabaseAdmin.from('notifications').insert(
      recipients.map((r) => ({
        org_id, user_id: r.id,
        title, body,
        type: 'general',
        data: { kind: 'lead_from_google_ads', lead_id: lead.id, source: 'google_ads' },
        is_read: false, sent_at: null,
      })),
    );

    // Email the owner (or each admin fallback) — transactional internal alert.
    const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#0A0E1A">
      <p style="margin:0 0 12px"><strong>New Google Ads lead</strong></p>
      <p style="margin:0 0 12px">${name} just came in from Google Ads${campaign}.</p>
      <table style="border-collapse:collapse;font-size:13px">
        ${lead?.phone ? `<tr><td style="padding:2px 12px 2px 0;color:#64748B">Phone</td><td>${lead.phone}</td></tr>` : ''}
        ${lead?.email ? `<tr><td style="padding:2px 12px 2px 0;color:#64748B">Email</td><td>${lead.email}</td></tr>` : ''}
        ${lead?.city ? `<tr><td style="padding:2px 12px 2px 0;color:#64748B">City</td><td>${lead.city}</td></tr>` : ''}
        ${lead?.company ? `<tr><td style="padding:2px 12px 2px 0;color:#64748B">Company</td><td>${lead.company}</td></tr>` : ''}
      </table>
      <p style="margin:12px 0 0;color:#64748B">Follow up while it's hot.</p>
    </div>`;
    await Promise.all(recipients
      .filter((r) => r.email)
      .map((r) => sendEmail({
        org_id, user_id: r.id, to: r.email!,
        subject: `New Google Ads lead: ${name}`,
        body_html: html,
        lead_id: lead.id,
      }).catch(() => {})),
    );
  } catch { /* best-effort — never break ingestion */ }
}

export interface NormalizedLead {
  first_name?: string | null;
  last_name?: string | null;
  email?: string | null;
  phone?: string | null;
  company?: string | null;
  title?: string | null;
  industry?: string | null;
  country?: string | null;
  city?: string | null;
  state?: string | null;
  notes?: string | null;
  tags?: string[];
  custom_fields?: Record<string, unknown>;
  // Additional built-in lead columns, wired so bulk import (CSV) can map the
  // full New-Lead-form field set. All optional + only applied when present, so
  // webhook / web-form ingestion is unchanged.
  alternate_mobiles?: string[];
  date_of_birth?: string | null;
  gender?: string | null;
  preferred_contact_method?: string | null;
  address_line1?: string | null;
  address_line2?: string | null;
  postal_code?: string | null;
  district?: string | null;
  block?: string | null;
  status?: string | null;
  is_b2c?: boolean;
  marketing_consent?: boolean;
  whatsapp_consent?: boolean;
  latitude?: number | null;
  longitude?: number | null;
  utm_source?: string | null;
  utm_medium?: string | null;
  utm_campaign?: string | null;
  utm_term?: string | null;
  utm_content?: string | null;
  referrer_url?: string | null;
  landing_page?: string | null;
  /** Acquisition channel classified from UTM/referrer signals (e.g. "Google
   *  Ads", "ChatGPT", "Direct") — web_form only (see providers/webForm.ts).
   *  When set, the webhook controller resolves a per-channel crm_lead_sources
   *  row instead of using the integration's single default source_id, so the
   *  CRM leads list shows where a lead actually came from rather than always
   *  the ingestion method ("Web Form"). */
  channel?: string | null;
  /** Provider's id for this lead, e.g. Meta `leadgen_id` — kept on the
   *  attribution row for replay/debug, not on the lead itself. */
  external_id?: string | null;
}

export interface FindOrCreateInput {
  org_id: string;
  source_id: string;                  // crm_lead_sources.id (auto-created on integration setup)
  normalized: NormalizedLead;
  integration_id?: string | null;     // crm_lead_source_integrations.id (null when called by Excel import)
  raw_event_id?: string | null;       // crm_lead_inbound_events.id  (null for import path)
  user_id?: string | null;            // created_by when a new lead is inserted
  /** Resolved owner for a newly-inserted lead. The bulk-import path resolves
   *  the CSV's `owner_email` column to a user id and passes it here so the
   *  lead is assigned to its real owner instead of falling through to the
   *  "creator becomes owner" assignment fallback (which would assign every
   *  imported lead to the person running the import). NULL/undefined keeps
   *  the existing assignment-rule → creator → default-owner chain. */
  owner_id?: string | null;
  /** Client scope stamped onto the lead so reps with a pinned X-Client-Id
   *  see it. The webhook router fetches this from the integration row
   *  (which captured it at integration-create time). NULL = org-wide. */
  client_id?: string | null;
}

export interface FindOrCreateResult {
  lead_id: string;
  was_new: boolean;
  /** When was_new=false, the id of the existing lead the new source was attached to. */
  merged_into?: string;
}

// Names a form or bot stamps when the person gave none ("Inquiry" from the
// website forms, "WhatsApp lead" from the KINI WhatsApp bot, "IndiaMART Buyer"
// which IndiaMART's API substitutes when a buyer sent no name). A real name on a
// later touch replaces them; any other existing name is kept.
const PLACEHOLDER_NAMES = new Set(['inquiry', 'whatsapp lead', 'indiamart buyer']);
const FILLABLE = ['email', 'phone', 'company', 'title', 'industry', 'country', 'city', 'state'] as const;
const MAX_NOTES = 4000;

type LeadSnapshot = Partial<Record<(typeof FILLABLE)[number] | 'first_name' | 'last_name' | 'notes', string | null>>;

/**
 * What a repeat touch (same phone/email) should add to the existing lead:
 * fields that are still blank, a real name over a placeholder one, and notes
 * that aren't already there. Never overwrites a value someone has set.
 */
export function blankFieldPatch(current: LeadSnapshot, n: NormalizedLead): Record<string, string | null> {
  const patch: Record<string, string | null> = {};
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

  const currentName = `${text(current.first_name)} ${text(current.last_name)}`.trim().toLowerCase();
  const newName = `${text(n.first_name)} ${text(n.last_name)}`.trim();
  if (newName && !PLACEHOLDER_NAMES.has(newName.toLowerCase()) && (!currentName || PLACEHOLDER_NAMES.has(currentName))) {
    patch.first_name = text(n.first_name) || null;
    patch.last_name = text(n.last_name) || null;
  }

  for (const key of FILLABLE) {
    const incoming = text((n as Record<string, unknown>)[key]);
    if (incoming && !text(current[key])) patch[key] = incoming;
  }

  const newNotes = text(n.notes);
  const oldNotes = text(current.notes);
  if (newNotes && !oldNotes.includes(newNotes)) {
    patch.notes = (oldNotes ? `${oldNotes}\n\n${newNotes}` : newNotes).slice(0, MAX_NOTES);
  }
  return patch;
}

export async function findOrCreateLead(input: FindOrCreateInput): Promise<FindOrCreateResult> {
  const { org_id, source_id, normalized, integration_id, raw_event_id, user_id, owner_id, client_id } = input;

  const phone_hash = hashPhone(normalized.phone);
  const email_hash = hashEmail(normalized.email);

  // 1. Try to find an existing lead by either hash. If both are null we
  // can't dedup — fall straight through to insert.
  const existing = (phone_hash || email_hash)
    ? await findByHashes(org_id, phone_hash, email_hash)
    : null;

  if (existing?.id) {
    // 2a. Merge: append attribution + bump updated_at on the lead so SLA /
    //     "leads with recent activity" reports surface the new touch.
    await supabaseAdmin.from('crm_lead_attribution').insert({
      lead_id:        existing.id,
      source_id,
      integration_id: integration_id ?? null,
      external_id:    normalized.external_id ?? null,
      raw_payload_id: raw_event_id ?? null,
    });
    // If the caller resolved an explicit owner (e.g. import with
    // owner_email column), reassign on merge. Lets a rep correct the
    // owner mapping by re-importing without having to manually re-
    // assign every row.
    // Fill fields the lead is still missing (e.g. a WhatsApp chat created it
    // with just a phone, and the bot later learnt the email and company).
    const { data: current } = await supabaseAdmin.from('crm_leads')
      .select('first_name, last_name, email, phone, company, title, industry, country, city, state, notes')
      .eq('id', existing.id).eq('org_id', org_id).maybeSingle();
    const fill = current ? blankFieldPatch(current as LeadSnapshot, normalized) : {};
    const updatePayload: Record<string, unknown> = { ...fill, updated_at: new Date().toISOString() };
    if (owner_id) updatePayload.owner_id = owner_id;
    const { error: mergeError } = await supabaseAdmin.from('crm_leads')
      .update(updatePayload)
      .eq('id', existing.id).eq('org_id', org_id);
    if (mergeError && (fill.phone || fill.email)) {
      // A filled phone/email can collide with another open lead's unique hash —
      // keep the merge, just without those two.
      const { phone: _p, email: _e, ...rest } = updatePayload;
      await supabaseAdmin.from('crm_leads').update(rest).eq('id', existing.id).eq('org_id', org_id);
    }

    return { lead_id: existing.id, was_new: false, merged_into: existing.id };
  }

  // 2b. Insert: hand off to the canonical createLead so all side effects
  //     (assignment, scoring, edge-fn rescore, lead_created automation) fire.
  //     skipDedup=true because we've already done that decision above.
  const payload: Partial<Lead> = {
    first_name:    normalized.first_name   ?? null,
    last_name:     normalized.last_name    ?? null,
    email:         normalized.email        ?? null,
    phone:         normalized.phone        ?? null,
    company:       normalized.company      ?? null,
    title:         normalized.title        ?? null,
    industry:      normalized.industry     ?? null,
    country:       normalized.country      ?? null,
    // Inbound webhooks (web forms, Meta, Google Ads, Zapier…) and Excel
    // imports often don't carry a city. Leave it NULL rather than stamping
    // a synthetic placeholder — the leads list now shows a lead to its
    // owner regardless of city scope, and surfaces city-less leads to
    // tenant-wide (data_scope='all') admins, so a real geo value is no
    // longer required for visibility. Org admins can set a real city on
    // triage. (Previously this defaulted to the literal 'Online', which
    // sat outside every rep's and city-capped admin's scope and so hid
    // the lead from everyone but platform super-admins.)
    city:          (normalized.city && normalized.city.trim()) || null,
    notes:         normalized.notes        ?? null,
    tags:          normalized.tags         ?? [],
    custom_fields: normalized.custom_fields ?? {},
    source_id,
    // Explicit owner from the caller (e.g. bulk import resolving
    // owner_email → user id) wins over the assignment fallback. Omitted
    // when null/undefined so webhook leads keep the rule → creator →
    // default-owner chain in createLead.
    ...(owner_id ? { owner_id } : {}),
    // Auto-inherit client scope from the integration so reps pinned to
    // that client (X-Client-Id strict mode) see the lead immediately.
    ...(client_id ? { client_id } : {}),
  } as Partial<Lead> & { client_id?: string };

  // UTM + landing-page attribution lives on crm_leads but isn't on the
  // Lead type today — pass through via the same as-Record cast createLead
  // uses internally so we don't lose campaign signal.
  const extras: Record<string, unknown> = {};
  if (normalized.utm_source)   extras.utm_source   = normalized.utm_source;
  if (normalized.utm_medium)   extras.utm_medium   = normalized.utm_medium;
  if (normalized.utm_campaign) extras.utm_campaign = normalized.utm_campaign;
  if (normalized.utm_term)     extras.utm_term     = normalized.utm_term;
  if (normalized.utm_content)  extras.utm_content  = normalized.utm_content;
  if (normalized.referrer_url) extras.referrer_url = normalized.referrer_url;
  if (normalized.landing_page) extras.landing_page = normalized.landing_page;
  if (normalized.state)        extras.state        = normalized.state;
  // Extra built-in columns from bulk import (only set when the CSV provided
  // them, so integration ingestion behaviour is unchanged).
  if (normalized.alternate_mobiles?.length) extras.alternate_mobiles = normalized.alternate_mobiles;
  if (normalized.date_of_birth)             extras.date_of_birth = normalized.date_of_birth;
  if (normalized.gender)                    extras.gender = normalized.gender;
  if (normalized.preferred_contact_method)  extras.preferred_contact_method = normalized.preferred_contact_method;
  if (normalized.address_line1)             extras.address_line1 = normalized.address_line1;
  if (normalized.address_line2)             extras.address_line2 = normalized.address_line2;
  if (normalized.postal_code)               extras.postal_code = normalized.postal_code;
  if (normalized.district)                  extras.district = normalized.district;
  if (normalized.block)                     extras.block = normalized.block;
  if (normalized.status)                    extras.status = normalized.status;
  if (typeof normalized.is_b2c === 'boolean')            extras.is_b2c = normalized.is_b2c;
  if (typeof normalized.marketing_consent === 'boolean') extras.marketing_consent = normalized.marketing_consent;
  if (typeof normalized.whatsapp_consent === 'boolean')  extras.whatsapp_consent = normalized.whatsapp_consent;
  if (typeof normalized.latitude === 'number')           extras.latitude = normalized.latitude;
  if (typeof normalized.longitude === 'number')          extras.longitude = normalized.longitude;

  const lead = await createLead({
    org_id,
    user_id: user_id ?? undefined,
    payload: { ...payload, ...extras } as Partial<Lead>,
    skipDedup: true,
  });

  await supabaseAdmin.from('crm_lead_attribution').insert({
    lead_id:        lead.id,
    source_id,
    integration_id: integration_id ?? null,
    external_id:    normalized.external_id ?? null,
    raw_payload_id: raw_event_id ?? null,
  });

  // Paid Google Ads leads get an owner alert (in-app + email) so they're worked
  // fast. Best-effort; carry the resolved owner + campaign onto the lead object
  // for the message. Fires only for google_ads so other sources are unchanged.
  if (normalized.utm_source === 'google_ads') {
    await notifyGoogleAdsLead(org_id, { ...lead, utm_campaign: normalized.utm_campaign ?? (lead as any).utm_campaign });
  }

  return { lead_id: lead.id, was_new: true };
}
