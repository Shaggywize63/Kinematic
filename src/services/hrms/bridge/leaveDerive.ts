/**
 * HRMS phase 25 — the pure arithmetic of "what does field-force leave mean for an HRMS balance?".
 *
 * No database, no clock, no scope: given a year's field-force leave requests, the type map and the HRMS balances
 * that exist, work out what each HRMS entitlement's `taken` should be — and, just as importantly, what could NOT be
 * worked out.
 *
 * THE RULE THIS FILE EXISTS TO ENFORCE: leave that cannot be attributed is never dropped.
 *
 * Three things can go wrong when the two systems meet, and all three are silent if nobody looks for them:
 *
 *   1. AN UNMAPPED TYPE. A field-force leave type with no map row at all. Its days are counted into
 *      `unmapped`, never into any entitlement, and `canAccept` is false while any exist. Leaving them out quietly
 *      would understate somebody's leave in a way that only shows up as a wrong payslip.
 *   2. A DELIBERATELY EXCLUDED TYPE. A map row with no HRMS type and a recorded reason. Its days go to `excluded`,
 *      with the reason, so "this is not counted" is visible rather than inferred.
 *   3. A PAID/UNPAID DISAGREEMENT. The field-force type says paid and the HRMS type says unpaid (or the reverse).
 *      That decides whether a person is paid for those days, so it is surfaced as a warning on the line rather than
 *      resolved by preferring one system's answer.
 *
 * PENDING IS NEVER TAKEN. Only `approved` requests move a balance. A pending request is reported beside it so an
 * approver can see what is coming, but an unapproved absence has not happened yet.
 *
 * A REQUEST THAT STRADDLES NEW YEAR is attributed by its `from_date`, which is how the field-force service already
 * computes its own balances (`balances()` filters on `from_date` within the year). Splitting the days across two
 * years here would make the two systems disagree about the same request, which is worse than the rough edge.
 */

export type LeaveStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

/** A field-force leave request, as `leave_requests` holds it. */
export interface FfmLeaveRequest {
  id: string;
  leave_type_id: string;
  from_date: string;
  to_date: string;
  days: number;
  status: LeaveStatus;
}

/** A field-force leave type, as `leave_types` holds it. */
export interface FfmLeaveType {
  id: string;
  name: string;
  code: string | null;
  is_paid: boolean;
}

/** An HRMS leave type. */
export interface HrmsLeaveType {
  id: string;
  name: string;
  code: string;
  paid: boolean;
}

/** One row of hrms_leave_type_map. `hrmsLeaveTypeId === null` means "deliberately counts as nothing". */
export interface TypeMapRow {
  ffmLeaveTypeId: string;
  hrmsLeaveTypeId: string | null;
  excludedReason: string | null;
}

export interface BalanceRow {
  leaveTypeId: string;
  opening: number;
  accrued: number;
  taken: number;
  encashed: number;
  lapsed: number;
}

/** One HRMS entitlement, with what the field-force requests say about it. */
export interface DerivedLine {
  hrmsLeaveTypeId: string;
  code: string;
  name: string;
  paid: boolean;
  /** Approved days in the year, from the field-force requests mapped here. */
  takenDerived: number;
  /** Approved but not yet reflected: what the HRMS balance holds today. */
  takenOnFile: number | null;
  /** Not counted. Shown so an approver can see what is coming. */
  pendingDays: number;
  /** Which field-force types fed this line, so a surprising number can be traced. */
  sources: { ffmLeaveTypeId: string; ffmName: string; approvedDays: number; pendingDays: number }[];
  /** A balance row does not exist for this employee and type yet; accepting creates one. */
  balanceMissing: boolean;
  warnings: string[];
}

export interface UnattributedGroup {
  ffmLeaveTypeId: string;
  ffmName: string;
  approvedDays: number;
  pendingDays: number;
  /** Present only for a deliberately excluded type. */
  reason?: string;
}

export interface DerivedLeave {
  year: number;
  lines: DerivedLine[];
  /** Field-force types with NO map row. Blocks acceptance. */
  unmapped: UnattributedGroup[];
  /** Field-force types deliberately mapped to nothing, with the recorded reason. Does not block. */
  excluded: UnattributedGroup[];
  totals: { approvedDays: number; pendingDays: number; countedDays: number; unmappedDays: number; excludedDays: number };
  /** False while anything is unmapped — see the file header. */
  canAccept: boolean;
  /** Why not, in one sentence, when `canAccept` is false. */
  blockedReason: string | null;
  warnings: string[];
}

const r2 = (n: number): number => Math.round(n * 100) / 100;
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** Requests of the year, by `from_date` — see the file header on requests that straddle new year. */
export function requestsInYear(requests: FfmLeaveRequest[], year: number): FfmLeaveRequest[] {
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;
  return requests.filter((r) => r.from_date >= from && r.from_date <= to);
}

export function deriveLeave(input: {
  year: number;
  requests: FfmLeaveRequest[];
  ffmTypes: FfmLeaveType[];
  hrmsTypes: HrmsLeaveType[];
  map: TypeMapRow[];
  balances: BalanceRow[];
}): DerivedLeave {
  const { year } = input;
  const rows = requestsInYear(input.requests, year);
  const ffmById = new Map(input.ffmTypes.map((t) => [t.id, t]));
  const hrmsById = new Map(input.hrmsTypes.map((t) => [t.id, t]));
  const mapByFfm = new Map(input.map.map((m) => [m.ffmLeaveTypeId, m]));
  const balByType = new Map(input.balances.map((b) => [b.leaveTypeId, b]));

  // Days per field-force type, split by whether they have actually been approved.
  const perFfm = new Map<string, { approved: number; pending: number }>();
  for (const r of rows) {
    if (r.status !== 'approved' && r.status !== 'pending') continue;   // rejected / cancelled leave did not happen
    const cur = perFfm.get(r.leave_type_id) ?? { approved: 0, pending: 0 };
    const days = Number.isFinite(Number(r.days)) ? Number(r.days) : 0;
    if (r.status === 'approved') cur.approved += days; else cur.pending += days;
    perFfm.set(r.leave_type_id, cur);
  }

  const nameOf = (id: string): string => {
    const t = ffmById.get(id);
    if (!t) return 'A leave type that no longer exists';
    return t.code ? `${t.name} (${t.code})` : t.name;
  };

  const unmapped: UnattributedGroup[] = [];
  const excluded: UnattributedGroup[] = [];
  /** hrms type id → the field-force types feeding it */
  const grouped = new Map<string, DerivedLine['sources']>();

  for (const [ffmId, d] of perFfm) {
    const m = mapByFfm.get(ffmId);
    const group: UnattributedGroup = { ffmLeaveTypeId: ffmId, ffmName: nameOf(ffmId), approvedDays: r2(d.approved), pendingDays: r2(d.pending) };
    if (!m) { unmapped.push(group); continue; }
    if (!m.hrmsLeaveTypeId) { excluded.push({ ...group, reason: m.excludedReason ?? 'No reason recorded.' }); continue; }
    // A map row pointing at an HRMS type that has since gone is an unmapped type, not a silent zero.
    if (!hrmsById.has(m.hrmsLeaveTypeId)) { unmapped.push(group); continue; }
    const arr = grouped.get(m.hrmsLeaveTypeId) ?? [];
    arr.push({ ffmLeaveTypeId: ffmId, ffmName: group.ffmName, approvedDays: group.approvedDays, pendingDays: group.pendingDays });
    grouped.set(m.hrmsLeaveTypeId, arr);
  }

  const lines: DerivedLine[] = [];
  for (const [hrmsId, sources] of grouped) {
    const t = hrmsById.get(hrmsId)!;
    const takenDerived = r2(sources.reduce((s, x) => s + x.approvedDays, 0));
    const pendingDays = r2(sources.reduce((s, x) => s + x.pendingDays, 0));
    const bal = balByType.get(hrmsId);
    const warnings: string[] = [];

    // Paid/unpaid disagreement: this decides whether somebody is paid, so it is never resolved automatically.
    for (const src of sources) {
      const ffm = ffmById.get(src.ffmLeaveTypeId);
      if (ffm && ffm.is_paid !== t.paid) {
        warnings.push(
          `${src.ffmName} is ${ffm.is_paid ? 'paid' : 'unpaid'} in the field-force app but ${t.name} is ${t.paid ? 'paid' : 'unpaid'} in HRMS. `
          + 'Whoever maps these has to decide which is right — payroll will follow the HRMS type.',
        );
      }
    }
    if (sources.length > 1) {
      warnings.push(`${sources.length} field-force leave types count towards ${t.name}: ${sources.map((s) => s.ffmName).join(', ')}.`);
    }
    if (bal && r2(bal.taken) !== takenDerived) {
      warnings.push(`HRMS currently holds ${bal.taken} day(s) taken; the app's approved requests come to ${takenDerived}.`);
    }

    lines.push({
      hrmsLeaveTypeId: hrmsId,
      code: t.code,
      name: t.name,
      paid: t.paid,
      takenDerived,
      takenOnFile: bal ? r2(bal.taken) : null,
      pendingDays,
      sources,
      balanceMissing: !bal,
      warnings,
    });
  }
  lines.sort((a, b) => a.code.localeCompare(b.code));

  const approvedDays = r2([...perFfm.values()].reduce((s, d) => s + d.approved, 0));
  const pendingDays = r2([...perFfm.values()].reduce((s, d) => s + d.pending, 0));
  const unmappedDays = r2(unmapped.reduce((s, g) => s + g.approvedDays, 0));
  const excludedDays = r2(excluded.reduce((s, g) => s + g.approvedDays, 0));
  const countedDays = r2(lines.reduce((s, l) => s + l.takenDerived, 0));

  const warnings: string[] = [];
  if (excluded.length) {
    warnings.push(
      `${plural(excludedDays, 'approved day', 'approved days')} of leave counts towards no HRMS entitlement, by an earlier decision: `
      + `${excluded.map((g) => `${g.ffmName} — ${g.reason}`).join('; ')}.`,
    );
  }

  const canAccept = unmapped.length === 0;
  return {
    year,
    lines,
    unmapped,
    excluded,
    totals: { approvedDays, pendingDays, countedDays, unmappedDays, excludedDays },
    canAccept,
    blockedReason: canAccept
      ? null
      : `${plural(unmapped.length, 'leave type has', 'leave types have')} no HRMS entitlement set: `
        + `${unmapped.map((g) => g.ffmName).join(', ')}. `
        + `That is ${plural(unmappedDays, 'approved day', 'approved days')} nobody has decided the meaning of, so nothing is written yet. `
        + 'Map each one first — or record, with a reason, that it counts as nothing.',
    warnings,
  };
}

// ───────────────────────────── suggesting a map (never applying one) ─────────────────────────────
export interface MapSuggestion {
  ffmLeaveTypeId: string;
  ffmName: string;
  ffmCode: string | null;
  ffmPaid: boolean;
  /** Already mapped? Then this is what it maps to today. */
  mappedTo: string | null;
  mapped: boolean;
  excludedReason: string | null;
  /** The best guess, for a human to confirm. NEVER applied automatically. */
  suggestion: { hrmsLeaveTypeId: string; code: string; name: string; paid: boolean; basis: 'code' | 'name'; paidDiffers: boolean } | null;
}

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * Match by CODE first, then by NAME. A suggestion is a prompt for a person, not a decision: `paidDiffers` is set
 * when the two types disagree about pay, because that is exactly the case where an obvious-looking code match is
 * the wrong answer.
 */
export function suggestMap(ffmTypes: FfmLeaveType[], hrmsTypes: HrmsLeaveType[], map: TypeMapRow[]): MapSuggestion[] {
  const byCode = new Map(hrmsTypes.map((t) => [norm(t.code), t]));
  const byName = new Map(hrmsTypes.map((t) => [norm(t.name), t]));
  const mapByFfm = new Map(map.map((m) => [m.ffmLeaveTypeId, m]));

  return ffmTypes.map((f) => {
    const existing = mapByFfm.get(f.id);
    let hit: HrmsLeaveType | undefined;
    let basis: 'code' | 'name' = 'code';
    if (f.code && byCode.has(norm(f.code))) hit = byCode.get(norm(f.code));
    if (!hit && byName.has(norm(f.name))) { hit = byName.get(norm(f.name)); basis = 'name'; }

    return {
      ffmLeaveTypeId: f.id,
      ffmName: f.name,
      ffmCode: f.code,
      ffmPaid: f.is_paid,
      mappedTo: existing?.hrmsLeaveTypeId ?? null,
      mapped: !!existing,
      excludedReason: existing?.excludedReason ?? null,
      suggestion: hit
        ? { hrmsLeaveTypeId: hit.id, code: hit.code, name: hit.name, paid: hit.paid, basis, paidDiffers: hit.paid !== f.is_paid }
        : null,
    };
  });
}

/** The sentence recorded in the log when a year is accepted. */
export function acceptanceNote(d: DerivedLeave): string {
  const parts = d.lines.map((l) => `${l.code} ${l.takenOnFile ?? 0} → ${l.takenDerived}`);
  const tail = d.excluded.length ? ` Excluded by decision: ${d.excluded.map((g) => g.ffmName).join(', ')}.` : '';
  return `${d.year}: ${parts.join(', ') || 'nothing to write'}.${tail}`;
}
