/**
 * Invoices raised in Tally, pulled through to the dealer's Marketing Executive.
 *
 * Client feedback item 8 — "Generated invoices from Tally to be shared to respective ME."
 * Most clients bill from Tally rather than from Kinematic (Solar Seeds: 3,300+ dealers,
 * zero rows in `invoices`), so today the rep never sees the bill their dealer was sent and
 * the dealer's dues stop at the Tally carry-forward.
 *
 * The rows land in their own table, `tally_invoices` (see migrations/tally_invoice_pull.sql):
 * nothing enqueues it, so a pulled bill can never be pushed back as a duplicate voucher,
 * and `invoices`' NOT NULL `order_id` / `outlet_id` stay as they are.
 *
 * Everything in here is pure except `resolveParties` and `upsertPulledInvoices`, so the
 * shape rules are tested without a database.
 */
import { supabaseAdmin } from '../../../lib/supabase';
import { logger } from '../../../lib/logger';

/** One voucher as the connector sends it (connector 0.5.4, `listSalesVouchers`). */
export interface RawVoucher {
  master_id?: unknown; tally_guid?: unknown; voucher_no?: unknown; vch_type?: unknown;
  date?: unknown; party_name?: unknown; reference?: unknown; narration?: unknown;
  amount?: unknown; is_cancelled?: unknown; items?: unknown;
}

export interface PulledInvoice {
  tally_master_id: string;
  tally_guid: string | null;
  voucher_no: string | null;
  voucher_type: string | null;
  party_name: string;
  voucher_date: string | null;
  amount: number;
  /** The same figure with Tally's sign kept. A Journal's direction lives only here. */
  amount_signed: number;
  is_cancelled: boolean;
  reference: string | null;
  narration: string | null;
  items: Array<{ name: string; qty: string; rate: string; amount: number }>;
}

export const MAX_INVOICES_PER_POST = 500;
const MAX_ITEMS = 200;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const text = (v: unknown, n: number): string | null => {
  const s = typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
  return s ? s.slice(0, n) : null;
};
const money = (v: unknown): number => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? Math.round(Math.abs(n) * 100) / 100 : 0;
};
/** Same parse, sign intact — what tells a Journal which way it went. */
const signedMoney = (v: unknown): number => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};

/**
 * Accept a voucher only if it carries the two things that make it usable: a stable id to
 * dedupe re-pulls on, and the party it was billed to. Anything else is coerced, never
 * guessed — a bill with an unreadable date is kept and shown undated rather than dropped,
 * because the rep still needs to know it exists.
 */
export function normalizeVoucher(raw: RawVoucher): PulledInvoice | null {
  const masterId = text(raw.master_id, 100);
  const party = text(raw.party_name, 300);
  if (!masterId || !party) return null;
  const date = text(raw.date, 10);
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  return {
    tally_master_id: masterId,
    tally_guid: text(raw.tally_guid, 100),
    voucher_no: text(raw.voucher_no, 100),
    voucher_type: text(raw.vch_type, 100),
    party_name: party,
    voucher_date: date && DAY.test(date) ? date : null,
    amount: money(raw.amount),
    amount_signed: signedMoney(raw.amount),
    is_cancelled: raw.is_cancelled === true || String(raw.is_cancelled ?? '').toLowerCase() === 'yes',
    reference: text(raw.reference, 200),
    narration: text(raw.narration, 1000),
    items: rawItems.slice(0, MAX_ITEMS).map((it) => {
      const i = (it ?? {}) as Record<string, unknown>;
      return {
        name: text(i.name, 200) ?? '',
        qty: text(i.qty, 60) ?? '',
        rate: text(i.rate, 60) ?? '',
        amount: money(i.amount),
      };
    }).filter((i) => i.name),
  };
}

/** Tally party names differ only by case and spacing between exports; compare on this. */
export const partyKey = (s: string): string => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

export interface DealerMatch { distributor_id: string; salesman_id: string | null }

/**
 * Party name -> dealer, for a whole batch in two queries.
 *
 * The connector's own master pull already linked every party it imported or matched
 * (`distribution_tally_masters.matched_ref_id`), so that is the first and authoritative
 * source — it survives a dealer being renamed in Kinematic. Only names it does not cover
 * fall back to matching a dealer by name within the same tenant.
 */
export async function resolveParties(
  integrationId: string, orgId: string, clientId: string | null, names: string[],
): Promise<Map<string, DealerMatch>> {
  const wanted = [...new Set(names.map(partyKey).filter(Boolean))];
  const out = new Map<string, DealerMatch>();
  if (wanted.length === 0) return out;

  const byKey = new Map<string, string>();        // party key -> distributor id
  const { data: masters } = await supabaseAdmin.from('distribution_tally_masters')
    .select('name, matched_ref_id')
    .eq('integration_id', integrationId).eq('kind', 'party')
    .not('matched_ref_id', 'is', null)
    .limit(20_000);
  for (const m of ((masters ?? []) as Array<{ name: string; matched_ref_id: string }>)) {
    const k = partyKey(m.name);
    if (k && !byKey.has(k)) byKey.set(k, m.matched_ref_id);
  }

  const missing = wanted.filter((k) => !byKey.has(k));
  if (missing.length) {
    // Fallback: the dealer book itself, scoped to the tenant. Paged, because a whole-book
    // client has more dealers than PostgREST will return in one go.
    const PAGE = 1000;
    for (let from = 0; from < 50_000; from += PAGE) {
      let q = supabaseAdmin.from('distributors').select('id, name').eq('org_id', orgId);
      if (clientId) q = q.eq('client_id', clientId);
      const { data, error } = await q.order('id').range(from, from + PAGE - 1);
      if (error) break;
      for (const d of ((data ?? []) as Array<{ id: string; name: string }>)) {
        const k = partyKey(d.name);
        if (k && !byKey.has(k)) byKey.set(k, d.id);
      }
      if (!data || data.length < PAGE) break;
    }
  }

  const ids = [...new Set(wanted.map((k) => byKey.get(k)).filter((x): x is string => !!x))];
  const reps = new Map<string, string | null>();
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await supabaseAdmin.from('distributors')
      .select('id, salesman_id').eq('org_id', orgId).in('id', ids.slice(i, i + 200));
    for (const d of ((data ?? []) as Array<{ id: string; salesman_id: string | null }>)) {
      reps.set(d.id, d.salesman_id ?? null);
    }
  }
  for (const k of wanted) {
    const id = byKey.get(k);
    // A party that resolves to a dealer the tenant scope does not contain is NOT a match:
    // `reps` only holds dealers this org actually owns.
    if (id && reps.has(id)) out.set(k, { distributor_id: id, salesman_id: reps.get(id) ?? null });
  }
  return out;
}

export interface PullSummary {
  received: number; stored: number; matched: number; unmatched: number;
  created: number; unmatched_parties: string[];
}

export const emptySummary = (): PullSummary =>
  ({ received: 0, stored: 0, matched: 0, unmatched: 0, created: 0, unmatched_parties: [] });

/** At most this many distinct unmatched party names are reported back, so the summary stays small. */
export const MAX_UNMATCHED_REPORTED = 50;

/**
 * Store one batch. Returns the summary plus the rows that are NEW to Kinematic, so the
 * caller can tell a rep about a bill once and not again on every re-pull of the window.
 */
export async function upsertPulledInvoices(
  integ: { id: string; org_id: string; client_id?: string | null },
  rows: PulledInvoice[],
): Promise<{ summary: PullSummary; created: Array<PulledInvoice & { distributor_id: string; salesman_id: string | null }> }> {
  const summary = emptySummary();
  summary.received = rows.length;
  if (rows.length === 0) return { summary, created: [] };

  const clientId = integ.client_id ?? null;
  const matches = await resolveParties(integ.id, integ.org_id, clientId, rows.map((r) => r.party_name));

  // Which master ids are already here? Upsert alone cannot say what it inserted.
  const seen = new Set<string>();
  const ids = rows.map((r) => r.tally_master_id);
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await supabaseAdmin.from('tally_invoices')
      .select('tally_master_id').eq('integration_id', integ.id).in('tally_master_id', ids.slice(i, i + 200));
    for (const r of ((data ?? []) as Array<{ tally_master_id: string }>)) seen.add(r.tally_master_id);
  }

  const now = new Date().toISOString();
  const unmatched = new Set<string>();
  const created: Array<PulledInvoice & { distributor_id: string; salesman_id: string | null }> = [];
  const payload = rows.map((r) => {
    const m = matches.get(partyKey(r.party_name)) ?? null;
    if (m) summary.matched++; else { summary.unmatched++; unmatched.add(r.party_name); }
    if (m && !seen.has(r.tally_master_id) && !r.is_cancelled) {
      created.push({ ...r, distributor_id: m.distributor_id, salesman_id: m.salesman_id });
    }
    return {
      org_id: integ.org_id,
      client_id: clientId,
      integration_id: integ.id,
      distributor_id: m?.distributor_id ?? null,
      salesman_id: m?.salesman_id ?? null,
      tally_master_id: r.tally_master_id,
      tally_guid: r.tally_guid,
      voucher_no: r.voucher_no,
      voucher_type: r.voucher_type,
      party_name: r.party_name,
      voucher_date: r.voucher_date,
      amount: r.amount,
      amount_signed: r.amount_signed,
      is_cancelled: r.is_cancelled,
      reference: r.reference,
      narration: r.narration,
      items: r.items,
      pulled_at: now,
      updated_at: now,
    };
  });

  const { error } = await supabaseAdmin.from('tally_invoices')
    .upsert(payload, { onConflict: 'integration_id,tally_master_id' });
  if (error) {
    // A tenant that has not run the migration has no table: say so once, loudly, rather
    // than failing the connector's post and making it retry the window forever.
    logger.error({ err: error.message, integration_id: integ.id }, 'tally invoice pull: upsert failed');
    throw new Error(`Could not store pulled invoices: ${error.message}`);
  }
  summary.stored = payload.length;
  summary.created = created.length;
  summary.unmatched_parties = [...unmatched].slice(0, MAX_UNMATCHED_REPORTED);
  return { summary, created };
}

/** Fold a batch's numbers into the running total for the whole pull. */
export function mergeSummary(a: PullSummary, b: PullSummary): PullSummary {
  const parties = [...new Set([...a.unmatched_parties, ...b.unmatched_parties])].slice(0, MAX_UNMATCHED_REPORTED);
  return {
    received: a.received + b.received, stored: a.stored + b.stored,
    matched: a.matched + b.matched, unmatched: a.unmatched + b.unmatched,
    created: a.created + b.created, unmatched_parties: parties,
  };
}

/** The line a rep is shown when a bill their dealer was sent arrives from Tally. */
export function invoiceNotification(inv: { voucher_no: string | null; party_name: string; amount: number }): { title: string; body: string } {
  const amount = `₹${Number(inv.amount || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
  return {
    title: `New invoice for ${inv.party_name}`,
    body: `${inv.voucher_no ? `Invoice ${inv.voucher_no}` : 'An invoice'} of ${amount} was raised for ${inv.party_name}.`,
  };
}
